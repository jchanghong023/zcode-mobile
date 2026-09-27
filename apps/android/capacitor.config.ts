import type { CapacitorConfig } from "@capacitor/cli";

// 自建中继公网入口固定为 https://8.137.101.112（frps 443 → frpc → 桌面 OmpCode 内嵌
// relay 127.0.0.1:8765），无鉴权开放接入：WebView 以该地址为同源运行本地打包的
// packages/web 产物，页面相对路径 /ws（手机远控中继 WebSocket）由此指向自建中继，
// 手机端 remote-v4 协议实现零改动（由 relay 兼容现有握手帧形状）。
// /api、OAuth（chat.z.ai、bigmodel.cn）仍走官方服务，不改造；/api、/ws 的本地拦截
// 豁免由 apps/android 原生层（ZCodeWebViewClient）按同源 host 放行。
// 中继 TLS 为桌面端自签证书：debug 构建通过 network_security_config 信任用户 CA
// （安装一次桌面导出的 CA 证书）接入，release 不信任。

// webDir 支持构建脚本覆盖：scripts/build.mjs 在 cap sync 前把剥离 *.map 后的产物暂存到
// node_modules/.cache/zcode-android-web-dist，并通过 ZCODE_ANDROID_WEB_DIR 指向它，
// 避免 80MB+ sourcemap 先拷进 Android assets 再删除；手工运行 cap sync 时没有该
// 环境变量，走默认的 packages/web/dist（原件始终保留，见 ANDROID.md）。
const webDir = process.env.ZCODE_ANDROID_WEB_DIR ?? "../../packages/web/dist";

const config: CapacitorConfig = {
  appId: "dev.jchanghong.zcode",
  appName: "ZCode",
  webDir,
  server: {
    // 同源 host 固定为自建中继公网入口 IP（见文件顶部注释）；不使用官方域名。
    hostname: "8.137.101.112",
    androidScheme: "https",
    // OAuth 授权页在应用内完成登录：chat.z.ai（ZAI）与 bigmodel.cn（BigModel）。
    allowNavigation: ["chat.z.ai", "bigmodel.cn", "*.bigmodel.cn"],
  },
  android: {
    // 与 packages/web 默认主题 zai-dark 的背景色一致，避免启动白闪。
    backgroundColor: "#161616",
  },
  plugins: {
    SystemBars: {
      // 关闭 Capacitor 内置的 insets 处理：它会在 DecorView 上直接垫原始
      // imeInsets.bottom，而微信输入法等以全屏透明窗口承载键盘导致该值虚高
      // （实测约 70% 屏高），与 MainActivity 的封顶逻辑叠加后把 WebView 压扁、
      // 输入框上方留出大片空白。统一收敛到 MainActivity 的单一封顶实现。
      insetsHandling: "disable",
    },
  },
};

export default config;
