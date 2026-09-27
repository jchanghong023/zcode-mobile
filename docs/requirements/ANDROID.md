# Android 宿主与平台需求

本文件从原 apps/android/SPEC.md 与 FORK.md 迁移，维护 Android 平台行为；全局范围见 [FORK.md](FORK.md)，远控业务行为见 [REMOTE.md](REMOTE.md)。

## 本地页面与网络

- WebView 以自建中继固定地址 https://8.137.101.112 为同源运行 APK 内置 Web UI：公网入口经 frp 隧道（frps 443 → frpc → 桌面 OmpCode 内嵌 relay 127.0.0.1:8765）转发，不再是官方域名。同源 /api*、/ws* 请求放行到 WebView 网络栈，WebSocket 直接联网；同源其他路径由本地资产响应，无扩展名 SPA 路径回退 index.html，包括根路径、/cn/share/callback 与分享页。
- 不下载官网 /remote/v4/latest/ 页面资产。API 失败保持 Web 客户端原有失败语义（例如 server-info 失败时缺省工作区信息）；壳层不新增响应兜底、改写或 API 缓存，不注入业务 JS。
- OAuth 授权页在应用内完成并回到同源 callback。同源及配置允许的 chat.z.ai、bigmodel.cn、\*.bigmodel.cn 导航留在 WebView，其他主机的链接交给系统浏览器；其他主机资源按正常网络访问。
- 壳层不持有任务、会话等业务状态，也不另建业务凭据管理；仅保留恢复连接所需的私有配置，敏感数据约束见 REMOTE.md。

## 启动、配对链接与导航

- 接收 https://8.137.101.112 的 HTTPS 深链，复用现有 Activity。完整 /remote/v4?... 链接转换为本地 UI 的连接参数，转换时透传全部 query 参数（不做白名单），保证桌面端新增配对参数对旧 APK 前向兼容；分享页与 ?remote= 路由保留原行为。
- 深链与设置页粘贴链接采用同一完整性校验（https + 同源 host + /remote/v4 + sid/hash/t）；不完整的 v4 深链不写入恢复偏好，避免下次冷启动恢复成必失败的配对。
- 冷启动或深链恢复只加载一次带参入口：把首启路径注入 Capacitor 初始加载，消除“先加载官方根路径再二次导航”；注入失败自动回退旧的二次导航路径，行为不劣化。
- 图标冷启动恢复最后一次远控链接。未配对的新安装进入本地 SPA 根路径，需要桌面端扫码/发链接；官方服务不为未配对客户端提供独立会话。
- WebView 渲染进程崩溃不终止应用：记录错误后自动重建并恢复远控入口（深链优先，其次恢复偏好）；短时间（10 秒）内二次崩溃则退出应用防循环。API<26 设备无该回调，保持平台默认行为。
- WebView UA 追加 `ZCodeAndroid/<versionName>` 标识，便于服务端区分 Android 壳流量；版本号运行时读取，不手工维护。
- 原生底部导航包含“项目 / 聊天 / 设置”。项目和聊天的 Web 行为由 REMOTE.md 定义；设置可粘贴完整链接并连接，仍进入本地 UI。
- 键盘出现时隐藏底部导航，WebView 可用高度扣除导航栏。返回键有历史时后退，否则将任务移入后台；OAuth 跳转链也应可回退。

## 输入与文件

- 文件选择沿用 Capacitor 内置能力。
- HTTP/HTTPS 下载使用系统 DownloadManager，保存到公共 Downloads。API≤28 时在用户发起下载时申请 WRITE_EXTERNAL_STORAGE 权限。
- WebView 生成的文件通过 Android 保存文件对话框写入用户选择的位置；blob: 不交给仅支持 HTTP/HTTPS 的 DownloadManager，取消保存不写文件。保存走分块流式写入（对话框确认后逐块传输），单文件超过 512MB 拒绝，不再整文件 base64 过桥。图片与表格导出的保存路径已有实现，属于此要求的适用场景。
- edge-to-edge 布局避让系统栏、屏幕缺口和键盘；IME 占用按容器高 45% 封顶，避免微信输入法等透明全屏键盘报告过高 insets 导致输入区压缩。只保留一处有效 insets 处理，API<30 也需要收到键盘变化。
- 状态栏透明、图标默认浅色，与默认 zai-dark 主题一致；浅色主题下图标深浅差异保留为已知限制，未在本次扩展为新功能。

## 性能、构建与调试边界

- 使用 WebView 异步启动预热、renderer 预热和同源入口（自建中继固定地址）preconnect/QUIC hint；保留缓存。实现采用 androidx.webkit 1.17.1，性能收益仅能由真机对照记录确认。
- 首屏外的重型界面（设置页、SSH 向导、目录浏览、office/pdf 预览等）懒加载分包，pdfjs/office/xterm/mermaid 等重型依赖独立 chunk，不进首屏主包；首开对应界面有轻量加载占位。
- Web 产物以 production 环境构建，避免本地测试端点进入包；修改 React UI 后重新构建 APK 即随包更新。
- APK 内剥离 sourcemap：构建脚本在同步 assets 前先把 dist 剥离 .map 后暂存再同步，assets 不经历“拷入再删除”；packages/web/dist 原件保留供符号排错，不能为减小 APK 删除该原件。构建脚本支持 --skip-web-build 与输入指纹短路，gradle 开启并行与构建缓存。
- debug 构建可信任仓库测试 CA 与用户 CA，用于模拟器 mock 中继测试；用户 CA 同时用于接入自建中继——中继 TLS 为桌面端自签证书，手机安装一次桌面导出的 CA 证书即可信任。release 构建不信任这些额外锚点（自签中继在 release 下不可连）。模拟链路不能代替官方服务的真实验收。

## 验收条件与状态

1. 构建生成 APK，深链及设置页粘贴链接均打开内置页面；网络记录中没有官网 /remote/v4 HTML、JS、CSS 下载。请求分流、OAuth 应用内登录/回跳及失败行为符合上述边界，手机无本地 server/runtime 进程。
2. 在 384 CSS px 手机视口上聊天与输入框完整可见；实际键盘弹出/收起、底部导航、返回键和冷启动恢复均符合要求。项目与消息链路按 REMOTE.md 验收。
3. 文件选择可用；HTTP/HTTPS 下载与生成文件保存都得到正确文件，取消不写入；低版本权限与 debug/release 信任范围分别验证。
4. 比较改动前后页面资源传输量与连接耗时，以真机记录报告性能，不设置没有依据的指标。

已有实现。本轮壳层改动已在 Android 16（API 36）模拟器实测：安装冷启动无崩溃、SPA 与底部导航正常渲染、深链与图标冷启动恢复均为单次带参导航（无二次 loadUrl）、深链全参数透传、不完整深链不写入恢复偏好（prefs 未创建）、保存链接经深链校验后持久化。渲染进程崩溃自愈经 root 杀死 WebView 渲染进程专项触发验证：窗口外崩溃自动重建并恢复入口、窗口内二次崩溃退出防循环、同一次死亡事件的重复回调（实测一次事件投递多笔）被 1s 去重窗口吸收，均符合预期。分块保存未经专项触发验证（需 Web UI 交互驱动），仅代码与编译级验证。构建链改动经 `pnpm build:android` 实跑通过，Gradle 构建缓存与配置缓存生效。设备测试缺口与自动化要求见 [AGENTS.md](../../AGENTS.md)。
