package dev.jchanghong.zcode;

import android.Manifest;
import android.app.DownloadManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.activity.OnBackPressedCallback;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import org.json.JSONObject;

/**
 * 只做 UI 宿主与平台适配（返回键、下载、insets、深链），不承载业务状态；
 * 业务网络由 WebView 直连同源入口（自建中继 https://8.137.101.112），请求分流见 ZCodeWebViewClient。
 */
public class MainActivity extends BridgeActivity {

    private static final String TAG = "MainActivity";

    /** 记录最后一次远控链接：桌面图标冷启动时恢复，避免落在本地 SPA 的空壳根路径上。 */
    private static final String SHELL_PREFS = "zcode_shell";
    private static final String KEY_LAST_REMOTE_URL = "lastRemoteUrl";
    /** 渲染进程崩溃自动重建的最小间隔：短于该间隔视为崩溃循环，退出由用户手动重开。 */
    private static final long RENDER_CRASH_RECREATE_MIN_INTERVAL_MS = 10_000L;
    /** 同一次渲染进程死亡的回调可能被重复投递；该窗口内的重复回调视为同一事件。 */
    private static final long RENDER_CRASH_DUPLICATE_CALLBACK_MS = 1_000L;
    private NativeNavigation nativeNavigation;
    private final ArrayDeque<DownloadManager.Request> pendingDownloads = new ArrayDeque<>();
    private boolean requestingStoragePermission;
    /** 首启入口参数是否已注入 Capacitor 首次导航（true 时冷启动不再二次 loadUrl）。 */
    private boolean initialEntryApplied;
    /** 跨 Activity 实例的崩溃重建时间戳（static：recreate 后仍可判定崩溃循环）。 */
    private static long lastRenderCrashRecreateAt;
    /** 跨 Activity 实例的上次崩溃回调时间戳（static：用于识别同一次事件的重复投递）。 */
    private static long lastRenderCrashCallbackAt;
    private final ActivityResultLauncher<String> storagePermissionLauncher = registerForActivityResult(
        new ActivityResultContracts.RequestPermission(),
        granted -> {
            requestingStoragePermission = false;
            if (!granted) {
                pendingDownloads.clear();
                Toast.makeText(this, "未获得存储权限，无法下载文件", Toast.LENGTH_SHORT).show();
                return;
            }
            while (!pendingDownloads.isEmpty()) {
                enqueueDownload(pendingDownloads.removeFirst());
            }
        }
    );

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 冷启动最早时刻触发 WebView 进程/renderer/同源入口连接预热（失败静默降级）。
        WebViewWarmup.warmUp(this);
        registerPlugin(BlobSavePlugin.class);
        // 必须在 super.onCreate 之前：Capacitor 在 super 内创建 Bridge 并以 appUrl 发起首次
        // loadUrl。此处把深链/上次链接折算成 server.appStartPath 写入启动配置，使首次导航
        // 即带参，消除"同源根路径 → 带参入口"的冷启动双重导航（首次加载作废的问题）。
        // 任何失败都静默回退到 onCreate 末尾的二次 loadUrl 既有路径，不影响启动。
        injectInitialStartPath();
        super.onCreate(savedInstanceState);
        if (bridge == null) {
            return;
        }
        // 渲染进程崩溃兜底挂在 ZCodeWebViewClient 上（onRenderProcessGone 属于
        // WebViewClient 家族，WebChromeClient 无此方法）；默认返回 false 会让系统
        // 直接杀掉应用进程（表现为闪退），覆写后交由 handleRenderProcessCrash 重建。
        bridge.setWebViewClient(new ZCodeWebViewClient(bridge, this::onWebRouteChanged, this::handleRenderProcessCrash));
        WebView webView = bridge.getWebView();
        if (webView != null) {
            appendShellUserAgent(webView);
        }
        String savedLink = getSharedPreferences(SHELL_PREFS, MODE_PRIVATE)
            .getString(KEY_LAST_REMOTE_URL, null);
        nativeNavigation = new NativeNavigation(
            this,
            savedLink,
            this::saveAndConnectRemoteLink,
            this::navigateToWebTab
        );
        applyWindowInsets();
        registerBackHandling();
        registerDownloadHandling();
        loadDeepLinkIfPresent(getIntent());
        restoreLastRemoteUrlIfLauncherColdStart();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // Capacitor 会在 super.onCreate 内部的 load() 里回调 onNewIntent（singleTask 冷启动深链场景），
        // 此时 nativeNavigation 尚未初始化，直接处理会 NPE 崩溃（实测深链冷启动闪退）。
        // 冷启动深链统一由 onCreate 末尾的 loadDeepLinkIfPresent(getIntent()) 处理；
        // 这里仅在导航层就绪后才处理，覆盖应用存活期间的热启动深链。
        if (nativeNavigation != null) {
            loadDeepLinkIfPresent(intent);
        }
    }

    /**
     * Android 15+ 强制 edge-to-edge：显式声明不依赖 decor fits，并对 WebView 容器按
     * systemBars | displayCutout | ime insets 加 padding。
     *
     * ime 高度必须封顶：部分中文输入法（实测微信输入法 wetype）以近乎全屏的透明窗口承载
     * 键盘（窗口请求 2279/2670px），Type.ime() insets 随之虚高到约 70% 屏高，直接采用会把
     * WebView 压成一条、输入框被顶到屏幕顶部并留出大片空白。按容器高度 45% 封顶后，
     * 输入框停靠在可见键盘上方，与手机浏览器观感一致。
     */
    private void applyWindowInsets() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        WebView webView = bridge.getWebView();
        if (webView == null) {
            return;
        }
        View container = (View) webView.getParent();
        int imeHeightCap = (int) (getResources().getDisplayMetrics().heightPixels * 0.45f);
        ViewCompat.setOnApplyWindowInsetsListener(
            container,
            (v, insets) -> {
                Insets bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                );
                Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
                nativeNavigation.applyInsets(bars.top, bars.bottom, ime.bottom, imeHeightCap);
                int bottom = nativeNavigation.contentBottomInset(bars.bottom, ime.bottom, imeHeightCap);
                v.setPadding(bars.left, bars.top, bars.right, bottom);
                return WindowInsetsCompat.CONSUMED;
            }
        );
    }

    /** 有历史（如 OAuth 授权跳转链）则历史后退，否则回桌面保留进程与 WS 连接。 */
    private void registerBackHandling() {
        getOnBackPressedDispatcher()
            .addCallback(
                this,
                new OnBackPressedCallback(true) {
                    @Override
                    public void handleOnBackPressed() {
                        if (nativeNavigation.isSettingsVisible()) {
                            nativeNavigation.showSettings(false);
                            return;
                        }
                        WebView webView = bridge.getWebView();
                        if (webView != null && webView.canGoBack()) {
                            webView.goBack();
                        } else {
                            moveTaskToBack(true);
                        }
                    }
                }
            );
    }

    /** 文件下载交给系统 DownloadManager（公共 Downloads 目录，带进度通知）。 */
    private void registerDownloadHandling() {
        WebView webView = bridge.getWebView();
        if (webView == null) {
            return;
        }
        webView.setDownloadListener(
            (url, userAgent, contentDisposition, mimeType, contentLength) -> {
                try {
                    Uri source = Uri.parse(url);
                    if (!"https".equalsIgnoreCase(source.getScheme()) &&
                        !"http".equalsIgnoreCase(source.getScheme())) {
                        // blob 文件通过平台保存能力写入用户选择的位置；DownloadManager 只能处理网络 URI。
                        Toast.makeText(MainActivity.this, "无法下载此类型的链接", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    DownloadManager.Request request = new DownloadManager.Request(source);
                    String cookies = CookieManager.getInstance().getCookie(url);
                    if (cookies != null) {
                        request.addRequestHeader("Cookie", cookies);
                    }
                    request.addRequestHeader("User-Agent", userAgent);
                    request.setMimeType(mimeType);
                    String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
                    request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
                    request.setNotificationVisibility(
                        DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
                    );
                    if (
                        Build.VERSION.SDK_INT <= 28 &&
                        ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
                            PackageManager.PERMISSION_GRANTED
                    ) {
                        // API 24–28 的公共 Downloads 写入需要运行时授权；保留用户已发起的下载。
                        pendingDownloads.addLast(request);
                        if (!requestingStoragePermission) {
                            requestingStoragePermission = true;
                            storagePermissionLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE);
                        }
                        return;
                    }
                    enqueueDownload(request);
                } catch (Exception error) {
                    Toast.makeText(MainActivity.this, "下载失败：" + error.getMessage(), Toast.LENGTH_LONG).show();
                }
            }
        );
    }

    private void enqueueDownload(DownloadManager.Request request) {
        try {
            DownloadManager manager = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            manager.enqueue(request);
        } catch (Exception error) {
            Toast.makeText(this, "下载失败：" + error.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    /**
     * https://8.137.101.112（自建中继同源入口）深链：singleTask 下冷启动走 onCreate、
     * 热启动走 onNewIntent。v4 链接先转为本地 UI 的连接配置；分享等其他同源路由仍由本地资产处理。
     */
    private void loadDeepLinkIfPresent(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) {
            return;
        }
        Uri data = intent.getData();
        if (data == null || !"https".equals(data.getScheme())) {
            return;
        }
        String appHost = bridge != null ? bridge.getHost() : null;
        if (appHost == null || !appHost.equalsIgnoreCase(data.getHost())) {
            return;
        }
        WebView webView = bridge.getWebView();
        if (webView != null) {
            rememberLastRemoteUrl(data);
            if ("/remote/v4".equals(data.getPath())) {
                nativeNavigation.setLink(data.toString());
                nativeNavigation.selectWebTab("projects");
            }
            // 冷启动深链已通过 server.appStartPath 注入 Capacitor 首次导航时不再二次
            // loadUrl（intent == getIntent() 即本次启动 Intent）；热启动深链是新的
            // Intent，仍需显式导航。
            if (!initialEntryApplied || intent != getIntent()) {
                webView.loadUrl(toLocalEntryUrl(data));
            }
            nativeNavigation.showSettings(false);
        }
    }

    /** 设置页只接受本站的完整 v4 配对链接，避免把任意网页当作应用入口载入。 */
    private void saveAndConnectRemoteLink(String raw) {
        Uri link;
        try {
            link = Uri.parse(raw);
        } catch (RuntimeException error) {
            link = null;
        }
        if (link == null || !isCompleteRemoteV4Link(link, bridge.getHost())) {
            Toast.makeText(this, "请输入完整的 ZCode v4 远控链接", Toast.LENGTH_SHORT).show();
            return;
        }
        rememberLastRemoteUrl(link);
        nativeNavigation.setLink(link.toString());
        bridge.getWebView().loadUrl(toLocalEntryUrl(link));
        nativeNavigation.selectWebTab("projects");
        nativeNavigation.showSettings(false);
    }

    /** 原生底栏只改变本地 Web UI 的页签，不重新加载页面或断开远程会话。 */
    private void navigateToWebTab(String tab) {
        String fragment = "chat".equals(tab) ? "chat" : "projects";
        bridge.getWebView().evaluateJavascript("window.location.hash = '#" + fragment + "'", null);
    }

    private void onWebRouteChanged(String url) {
        if (nativeNavigation == null) return;
        String fragment = Uri.parse(url).getFragment();
        if ("chat".equals(fragment) || "projects".equals(fragment)) {
            nativeNavigation.selectWebTab(fragment);
        }
    }

    /**
     * 桌面图标冷启动时恢复最后一次 v4 连接配置，进入 APK 内置 UI。
     * 失效的配对由 Web 入口显示错误和重试操作，避免空白页。
     */
    private void restoreLastRemoteUrlIfLauncherColdStart() {
        Intent intent = getIntent();
        if (intent != null && Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            // 深链冷启动已由 loadDeepLinkIfPresent 处理，不覆盖。
            return;
        }
        if (initialEntryApplied) {
            // 已保存链接已作为 server.appStartPath 注入 Capacitor 首次导航，不再二次 loadUrl。
            return;
        }
        String last = getSharedPreferences(SHELL_PREFS, MODE_PRIVATE).getString(KEY_LAST_REMOTE_URL, null);
        WebView webView = bridge.getWebView();
        if (last != null && webView != null) {
            webView.loadUrl(toLocalEntryUrl(Uri.parse(last)));
        }
    }

    /**
     * 完整 v4 配对链接的唯一校验规则（设置页、深链记忆与冷启动恢复共用同一函数，
     * 修复此前"设置页严格校验、深链只按 path 判断"的不一致）：
     * https + 本应用同源 host + /remote/v4 路径 + 必需的 sid/hash/t（正数时间戳）。
     * 不满足任一条件即不合格：不落 SHELL_PREFS、不作为恢复入口。
     */
    private boolean isCompleteRemoteV4Link(Uri link, String appHost) {
        if (appHost == null) {
            return false;
        }
        try {
            String timestamp = link.getQueryParameter("t");
            return "https".equalsIgnoreCase(link.getScheme())
                && appHost.equalsIgnoreCase(link.getHost())
                && "/remote/v4".equals(link.getPath())
                && link.getQueryParameter("sid") != null
                && link.getQueryParameter("hash") != null
                && timestamp != null
                && Long.parseLong(timestamp) > 0;
        } catch (RuntimeException error) {
            // getQueryParameter 对畸形编码/opaque URI 会抛异常，时间戳非数字同理：一律按不合格处理。
            return false;
        }
    }

    /** 仅记住完整校验通过的 v4 配对链接；本地 SPA 的 / 与分享页不作为图标启动的恢复目标。 */
    private void rememberLastRemoteUrl(Uri url) {
        if (isCompleteRemoteV4Link(url, bridge.getHost())) {
            getSharedPreferences(SHELL_PREFS, MODE_PRIVATE)
                .edit()
                .putString(KEY_LAST_REMOTE_URL, url.toString())
                .apply();
        }
    }

    /**
     * 修复旧入口直接加载官网 /remote/v4 页面的问题：远控链接只提供配对参数，
     * 实际页面始终走 APK 内置的 packages/web 首页。
     */
    private String toLocalEntryUrl(Uri link) {
        return toLocalEntryUrl(link, bridge.getHost());
    }

    /**
     * 深链 query 参数不再白名单枚举（原仅转发 sid/hash/t/mid/name/app_version，桌面端
     * 新增配对参数会被壳层丢弃）：除本壳层的入口标记 zcode-remote-v4=1 外，其余参数以
     * 原始编码整串透传，保证前向兼容。安全边界由深链 host/path 校验保证，不靠参数过滤。
     */
    private String toLocalEntryUrl(Uri link, String appHost) {
        if (!"/remote/v4".equals(link.getPath())) {
            return link.toString();
        }
        String query = link.getEncodedQuery();
        String entryQuery = query == null || query.isEmpty()
            ? "zcode-remote-v4=1"
            : "zcode-remote-v4=1&" + query;
        return new Uri.Builder()
            .scheme("https")
            .authority(appHost)
            .encodedPath("/")
            .encodedQuery(entryQuery)
            .fragment("projects")
            .build()
            .toString();
    }

    /**
     * 渲染进程崩溃自愈（ZCodeWebViewClient.onRenderProcessGone 回调）。
     * 选型：重建 Activity（recreate）而不是在旧 Bridge 里换装新 WebView——Capacitor
     * Bridge 的 MessageHandler/JSInjector/插件实例都与 WebView 强耦合，进程外单独重建
     * WebView 需要侵入其私有状态，风险高；recreate() 走 Capacitor 自己的标准创建路径，
     * 旧 WebView 由 onDestroy → onDetachedFromWindow 统一销毁，且新实例 onCreate 的
     * injectInitialStartPath 会按深链 Intent 或 SHELL_PREFS 自动恢复带参入口（等效于
     * 复用 restoreLastRemoteUrlIfLauncherColdStart 的恢复语义）。
     */
    private void handleRenderProcessCrash() {
        long now = SystemClock.elapsedRealtime();
        // 修复：模拟器实测发现同一次渲染进程死亡会被重复投递回调（同毫秒两笔）。
        // 第二笔原本会撞上刚更新的重建时间戳，把"窗口外的正常重建"误判成崩溃循环
        // 而退出应用。1s 内的重复回调视为同一次事件，直接忽略。
        if (now - lastRenderCrashCallbackAt < RENDER_CRASH_DUPLICATE_CALLBACK_MS) {
            Log.w(TAG, "忽略同一次渲染进程崩溃的重复回调");
            return;
        }
        lastRenderCrashCallbackAt = now;
        if (now - lastRenderCrashRecreateAt < RENDER_CRASH_RECREATE_MIN_INTERVAL_MS) {
            // 短时间连续崩溃（如启动即崩）继续 recreate 只会死循环耗电，改为退出交由用户重开。
            Log.e(TAG, "渲染进程短时间内再次崩溃，停止自动重建");
            finish();
            return;
        }
        lastRenderCrashRecreateAt = now;
        Log.e(TAG, "渲染进程崩溃，重建 Activity 并恢复远控入口");
        recreate();
    }

    /**
     * 为 WebView UA 追加壳层标识 ZCodeAndroid/<versionName>，供官方服务端与桌面端识别
     * Android 客户端。versionName 运行时从 PackageManager 读取（本工程未开启 buildConfig
     * 生成，避免引入 BuildConfig 依赖）。在 super.onCreate 之后、消息循环让出之前调用，
     * 首次文档请求即携带新 UA。
     */
    private void appendShellUserAgent(WebView webView) {
        try {
            String versionName = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            WebSettings settings = webView.getSettings();
            String userAgent = settings.getUserAgentString();
            if (userAgent == null || userAgent.contains("ZCodeAndroid/")) {
                return;
            }
            settings.setUserAgentString(userAgent + " ZCodeAndroid/" + (versionName == null ? "unknown" : versionName));
        } catch (PackageManager.NameNotFoundException error) {
            // 自身包名不可能查不到；防御分支按不追加处理。
            Log.w(TAG, "读取 versionName 失败，跳过 UA 标识", error);
        }
    }

    /**
     * 把冷启动入口（深链优先，其次 SHELL_PREFS 最后链接）注入 Capacitor 启动配置。
     * Capacitor Bridge 只按 server.appStartPath 拼 appUrl，无其他动态初始 URL 入口；
     * 因此读取 assets/capacitor.config.json，追加 server.appStartPath 后写入私有缓存
     * 目录，经 CapConfig.loadFromFile 用与 assets 完全相同的解析语义重建配置（保留
     * hostname/allowNavigation/plugins 等全部字段），赋给 BridgeActivity.config 供
     * super.onCreate 内部的 Bridge 创建使用。任一步失败返回 null（调用方回退旧路径）。
     */
    private void injectInitialStartPath() {
        initialEntryApplied = false;
        try {
            JSONObject configJson = new JSONObject(readAssetConfigJson());
            JSONObject server = configJson.optJSONObject("server");
            String appHost = server == null ? null : server.optString("hostname", null);
            if (appHost == null || appHost.isEmpty()) {
                return;
            }
            Uri entry = resolveInitialEntryUri(appHost);
            if (entry == null) {
                return;
            }
            String startPath = startPathOf(entry, appHost);
            if (startPath == null || startPath.isEmpty()) {
                return;
            }
            if (server == null) {
                server = new JSONObject();
                configJson.put("server", server);
            }
            server.put("appStartPath", startPath);
            CapConfig staged = writeStagedStartPathConfig(configJson);
            if (staged != null) {
                config = staged;
                initialEntryApplied = true;
            }
        } catch (Exception error) {
            // 注入只是优化（省去一次作废导航）；失败不影响正确性，静默回退旧路径。
            Log.w(TAG, "首启 startPath 注入失败，回退二次 loadUrl 路径", error);
        }
    }

    /**
     * 冷启动首次导航目标：优先深链（判定与 loadDeepLinkIfPresent 一致：ACTION_VIEW +
     * https + 同源 host，v4 与分享页等路径均原样保留）；图标启动则恢复 SHELL_PREFS 中
     * 最后一次链接（仅完整校验通过的 v4 链接）。与旧恢复语义等价：ACTION_VIEW 携带
     * 数据时抑制恢复，深链处理失败最终落本地根路径。
     */
    private Uri resolveInitialEntryUri(String appHost) {
        Intent intent = getIntent();
        if (intent != null && Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            Uri data = intent.getData();
            if ("https".equals(data.getScheme()) && appHost.equalsIgnoreCase(data.getHost())) {
                return data;
            }
            return null;
        }
        String last = getSharedPreferences(SHELL_PREFS, MODE_PRIVATE).getString(KEY_LAST_REMOTE_URL, null);
        if (last != null) {
            Uri link = Uri.parse(last);
            if (isCompleteRemoteV4Link(link, appHost)) {
                return link;
            }
        }
        return null;
    }

    /** 把入口 Uri 折算成 Capacitor server.appStartPath（path + query + fragment，不含 origin）。 */
    private String startPathOf(Uri entry, String appHost) {
        Uri local = Uri.parse(toLocalEntryUrl(entry, appHost));
        String path = local.getPath();
        String query = local.getEncodedQuery();
        String fragment = local.getFragment();
        StringBuilder startPath = new StringBuilder(path == null ? "/" : path);
        if (query != null) {
            startPath.append('?').append(query);
        }
        if (fragment != null) {
            startPath.append('#').append(fragment);
        }
        return startPath.toString();
    }

    private String readAssetConfigJson() throws Exception {
        try (BufferedReader reader = new BufferedReader(
            new InputStreamReader(getAssets().open("capacitor.config.json"), StandardCharsets.UTF_8)
        )) {
            StringBuilder text = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                text.append(line).append('\n');
            }
            return text.toString();
        }
    }

    /** 写入带 appStartPath 的配置副本并按 Capacitor 标准解析返回；失败返回 null。 */
    private CapConfig writeStagedStartPathConfig(JSONObject configJson) {
        try {
            File dir = new File(getCacheDir(), "zcode-start-config");
            if (!dir.exists() && !dir.mkdirs()) {
                return null;
            }
            File file = new File(dir, "capacitor.config.json");
            try (FileOutputStream output = new FileOutputStream(file, false)) {
                output.write(configJson.toString().getBytes(StandardCharsets.UTF_8));
            }
            // loadFromFile 与 loadDefault 走同一 deserializeConfig，仅数据源不同，配置语义一致。
            return CapConfig.loadFromFile(this, dir.getAbsolutePath() + "/");
        } catch (Exception error) {
            return null;
        }
    }
}
