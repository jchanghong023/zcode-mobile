package dev.jchanghong.zcode;

import android.net.Uri;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.util.function.Consumer;

/**
 * 同源请求分流的唯一所有者：页面与静态资源从 APK 本地资产读取，
 * /api 与 /ws 交给 WebView 网络栈直连同源入口（自建中继 https://8.137.101.112），
 * host 跟随 capacitor server.hostname。WebSocket 不经过此拦截器。
 */
public class ZCodeWebViewClient extends BridgeWebViewClient {

    // BridgeWebViewClient 的 bridge 字段为 private，子类需要自持引用以读取应用同源 host。
    private final Bridge bridgeRef;
    private final Consumer<String> routeChanged;
    private final Runnable onRenderCrash;

    public ZCodeWebViewClient(
        Bridge bridge,
        Consumer<String> routeChanged,
        Runnable onRenderCrash
    ) {
        super(bridge);
        this.bridgeRef = bridge;
        this.routeChanged = routeChanged;
        this.onRenderCrash = onRenderCrash;
    }

    @Override
    public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
        super.doUpdateVisitedHistory(view, url, isReload);
        routeChanged.accept(url);
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri url = request.getUrl();
        String path = url.getPath();
        if (path != null && (path.startsWith("/api") || path.startsWith("/ws"))) {
            String appHost = bridgeRef.getHost();
            if (appHost != null && appHost.equalsIgnoreCase(url.getHost())) {
                return null;
            }
        }
        return super.shouldInterceptRequest(view, request);
    }

    /**
     * 渲染进程崩溃兜底。修复原因：BridgeWebViewClient 的默认实现返回 false，
     * 系统会连带杀掉应用进程，用户看到的是无提示闪退（WebView 渲染进程 OOM 或
     * 内部崩溃时触发）。注意该回调属于 WebViewClient 家族（API 26+），
     * WebChromeClient 上并没有同名方法（API 36 平台 stubs 可证实），因此覆写
     * 必须放在本类而不是 WebChromeClient。
     *
     * 处理方式：记录错误日志、回调宿主自愈（MainActivity 重建并恢复远控入口），
     * 返回 true 表示宿主已接管，系统不再杀应用进程。API 24/25 设备平台不派发
     * 该回调（渲染进程崩溃直接杀进程，属系统固有行为），无需版本分支。
     *
     * 崩溃后的 WebView 实例不可复用，这里不触碰该实例，销毁由 Activity 重建的
     * 标准生命周期（onDetachedFromWindow → WebView.destroy）完成。
     */
    @Override
    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        // 不调用 super：其默认路径返回 false 会导致应用进程被杀。
        android.util.Log.e(
            "ZCodeWebViewClient",
            "WebView 渲染进程崩溃：didCrash=" + detail.didCrash() + "，交由宿主重建"
        );
        if (onRenderCrash != null) {
            onRenderCrash.run();
        }
        return true;
    }
}
