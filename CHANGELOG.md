# Changelog

所有重要版本变更都会记录在本文件中。

## [v0.33.0] - 2026-12-28

### 双向 AI 远控：反向手机 MCP 通道（Reverse Mobile MCP · 16 项 Android 操控工具 · 物理双端口隔离）
- **双端口物理隔离与 Host 侧本地 MCP 服务（`127.0.0.1:47831`）**：
  - 桌面端 Host 新增独立反向手机 MCP 服务（`airdesk-mobile`，默认 `127.0.0.1:47831`，与 Viewer 桌面 MCP `47830` 采用 `+2` 步进隔离并拥有独立 256-bit Bearer Token、DNS Rebinding Host/Origin 防护、并发 `start()` 单飞锁与 `tools/call` 严格 JSON Schema 校验）；
  - 复用现有加密 WebRTC `agent-rpc` DataChannel（支持 `16KB` UTF-8/JSON 安全分片重组与 `mobile_screenshot` 标准 MCP `image` 块回传），电脑端正向 AI 权限切换为 `off` 时不再提前拆除反向通道；
  - Host 控制台新增「反向手机 MCP」开关、Token 轮换、以及独立于远控操控权限的 `airdesk:copy-host-text` 配置复制（支持 HTTP 与 macOS `ELECTRON_RUN_AS_NODE=1` stdio 配置）。
- **Android 16 项 Tier 1 + Tier 2 工具矩阵**：
  - **Tier 1 App 沙盒（8 项，零无障碍依赖）**：`mobile_info`、`mobile_list_dir`、`mobile_read_file`（4MB 源文件上限 + 流式读取）、`mobile_write_file`（严格校验 `overwrite`/`create_only`）、`mobile_clipboard_get`、`mobile_clipboard_set`、`mobile_open_url`（仅 `http`/`https`）、`mobile_notify`；全部文件操作受 `Download/AirDesk` canonicalPath 沙盒约束并过滤逃逸软链；
  - **Tier 2 无障碍 UI 自动化与零弹窗截屏（8 项）**：`mobile_screenshot`（Android 11+ 优先 `AccessibilityService.takeScreenshot()` 零弹窗截屏 + `FLAG_SECURE` 拦截与 API 30–33 黑帧兜底，低版本回退可自适应旋转重建的 `MediaProjection`）、`mobile_ui_tree`（`<60KB` 语义控件树 + 密码字段脱敏 + 窗口/旋转代次绑定）、`mobile_tap`、`mobile_swipe`、`mobile_input_text`（指定 `nodeId` 严格 fail-closed 禁止回退）、`mobile_key`、`mobile_launch_app`、`mobile_list_apps`。
- **纵深安全边界与防失控体系**：
  - 手机端默认关闭（`off` / `readonly` / `confirm` / `full`），临时协助会话（`ephemeral`）硬锁 `off` 且禁止持久化提权，`full` 模式默认 30 分钟自动回落 `confirm`；
  - 写/交互工具实行**审批 + 原生执行全程串行互斥锁**并审批后二次复核实时模式与暂停态；全窗口（`getWindows()`）敏感应用/密码管理器/认证器/系统权限页/AirDesk 自身防读防操控隔离；
  - 串流舞台内提供左侧停靠极简 `[● MCP > | 熔断/开启]` 状态胶囊与快捷设置抽屉，后台自动切换为边界夹紧可拖拽悬浮急停胶囊与 25 秒倒计时居中审批浮卡（打开 modal 或退后台自动补发原生提示防静默超时）；前台服务（`connectedDevice|mediaProjection`）与逻辑会话生命周期解耦，引擎切换/重连不中断。
- **平板与 macOS 专项加固**：
  - 平板统一采用 API 30+ `maximumWindowMetrics` 屏幕尺寸、520dp+ 抽屉宽度平滑防溢出、外接鼠标 Pointer Capture 审批卡自动暂释 + `Alt/Meta + Esc` 本地逃生与失焦/获焦自动同步恢复；
  - 修复 macOS `app.on('activate')` 启动期竞态、托盘窗口重建与 `wasOpenedAtLogin` 登录静默启动检测。

> **升级提示**：桌面正向 MCP（`airdesk-remote`）回退端口序列已调整为 `[47830, 47832, 47834, 0]`，将 `47831` 专留给反向手机 MCP（`airdesk-mobile`）；若此前旧配置恰好落在 `47831`，请升级后重新复制配置。

## [v0.32.0] - 2026-12-25

### 架构减负、安全收口、AI 远程工作台与巡航低延迟综合演进（含 v0.28.1 / v0.28.2 / v0.30.0 / v0.31.0 / v0.32.0）
- **Batch 12C 单体渐进拆解与巡航轻内核评估（`v0.32.0`）**：
  - 按 Strangler Fig 模式从 `host.js` / `viewer.js` 抽离 `renderer/modules/clipboard-sync.mjs` 与 `renderer/modules/viewer-hud-controller.mjs`；
  - 收敛双套 ABR 控制器（`B2-10`），`CruiseEngine` 与 `host.js` 共享单一 ABR 实例；
  - 新增 `node:test` 模块化测试套件 `airdesk-desktop-host/test/suites/*.test.mjs` 并接入 `npm test`；
  - 完成基于 RTX 5080 双机实测数据的巡航轻内核架构评估文档 `docs/eval-v0.32.0-cruise-native-lite.md`。
- **纵深安全尾项收口与零云端轻量分发（`v0.31.0`）**：
  - 提权服务安装（`B6-5`）：`native-helper.cjs` 自动写入 `C:\ProgramData\AirDesk\owner.sid` 与 `host-dir.txt`，并在提权脚本内由 `RNGCryptoServiceProvider` 生成 `pipe.secret`（彻底消除命令行暴露）；`win-elevated-service.cs` 的 `IsAllowedHostBinary` 新增可信目录白名单校验并拒绝 Temp/Downloads/UNC 路径；
  - 网络与密码防护（`B6-9`）：Windows 防火墙规则默认收窄为 `profile=private,domain`；无人值守密码 5 次失败锁定升级为按源 IP 独立持久化冷却（防恶意 IP 锁死主人设备）；
  - 新增零云端免费更新检查模块 `electron/modules/release-updater.cjs`（GitHub Releases API + 严格 HTTPS URL 白名单）与本地配置加密迁移模块 `electron/modules/config-backup.cjs`（AES-256-GCM + scrypt 口令导出/导入）。
- **AI Agent / MCP 远程工作台深度进化（`v0.30.0`）**：
  - 高透明人工审批与 Diff 预览（`B6-6`）：彻底解除审批弹窗 320 字符截断，改为可滚动全文 `<pre>`，新增高风险命令标红提示与 `edit_file` / `write_file` 行级 Diff 预览；
  - `remote_screenshot` 新增按区域裁剪 `crop`（支持归一化比例与像素坐标），显著降低视觉 Token 消耗；
  - 新增 AI 任务实时进度浮窗与本地实体鼠标接管自动暂停/一键恢复联动（防 AI 抢权）；
  - 新增 4 档工作区安全预设模板及命令前缀白名单（严格拦截 `;` / `|` / `&&` / `$(` 等 Shell 串联绕过）。
- **巡航模式低延迟专项与实战 UX 修复（`v0.28.2`）**：
  - 解除 Host/Viewer 默认 30fps 隐形锁（硬编主机自动默认 60fps），桌面与 Android 同步收紧 `JitterBuffer` 阈值并统一 `soft_reclamp` 归零排空，新增四段延迟明账 HUD（网络/编码/缓冲/解码）与软编退化保护，SFB 唤醒轮询提速至 `200ms`（RTX 5080 双机实测 2560×1600 巡航 `57–61fps` / 端到端 `28–32ms`）；
  - 新增 `av ↔ data_only` 一键双向原地升降轨（含独立窗口待机遮罩与 Mach Native 二次升轨恢复）、升轨联动「独立窗口打开」（一次性临时协助自动回退主窗口防断线），以及嵌入式窄窗 HUD 左右隔离防重叠。
- **全量安全与稳定性审计闭环（`v0.28.1` Wave 1–3）**：
  - 闭环全部 12 项 P0 与 Wave 2/3 共 12 个 Batch：`:47820` CSWSH Origin + Secret 校验、中继跨房隔离与右端 XFF 限流、认证 ECDH E2EE、独占键盘钩子修饰键校准、500MB 大文件 4MB 信用窗口流控、C++20 Async MFT 150ms 非阻塞自愈 + HDR→SDR + LAN 120fps、Android 音爆乱序宽限与裁剪尺寸、macOS Swift 输入精修、语法与静态 DOM ID 全量门禁。

## [v0.28.0] - 2026-12-17

### 音爆模式二期（P13）：Windows 原生抓屏硬编 Sidecar + WebCodecs / Android MediaCodec 硬解插槽
- **协议、中继透传与 AMF1 帧分片契约（Batch 0）**：
  - `protocol/airdesk-protocol.v2.json` 登记可选字段 `hostMachNative`、`ctrl-reliable` 协商消息（`mach:hello` / `mach:config` / `mach:state` / `mach:fallback`）、非可靠无序视频通道 `mach-video` 与客户端能力 `machPhase2Native`；
  - `airdesk-relay-server/server.mjs` 与 `airdesk-desktop-host/electron/modules/lan-server.cjs` 新增 `normalizeHostMachNative` 归一化透传，旧主机与旧客户端 100% 透明兼容（Relay 冒烟测试增至 21/21 项）；
  - 新建 JS/Dart 对称 AMF1（24 字节帧头 + 动态 SCTP 安全分片上限 + 4 槽滑动重组 + PLI 节流与风暴熔断）模块 `mach-packet.mjs` / `mach_packet.dart` 与能力协商矩阵 `mach-negotiator.mjs`。
- **Windows 原生 C++20 Sidecar 与 Host 管线（Batch 1）**：
  - 新建 C++20/CMake 原生编码器 `native/mach-encoder/`（`/MT` 静态单文件，零内核驱动、零 FFmpeg DLL），支持 `--self-test`、`--probe`（DXGI / MF HW MFT 诚实探测）与 `--pipe --secret --parent-pid` 命名管道孤儿保护模式，实现 DXGI 1.2 Desktop Duplication → D3D11 `VideoProcessorBlt` BT.709 NV12（4:2:0）→ Media Foundation 硬件 MFT（同步/异步双模式 + `IMFDXGIDeviceManager`）真实出帧管线（4:4:4 协议与协商插槽已预留给后续直连 NVENC 阶段）；
  - 新建主进程 `electron/modules/mach-native-manager.cjs`（32 字节会话密钥握手、单帧长度硬限 `24B ~ 8MB`、通过 `MessagePortMain` + `webContents.postMessage` 零 JSON 转发至渲染进程、异常崩溃自动触发回退），`preload.cjs` 严格隔离原生 `MessagePort` 不直出至 `contextBridge`；
  - 新建 `renderer/engines/mach/mach-host-pipeline.mjs`（`512KB` 丢 delta / `1.5MB` 降码率 / `2MB` 丢 IDR 背压控制与 `video:pli` 桥接），并在 `ci.yml` / `release.yml` 的 `windows-latest` 任务中接入 `prebuild:mach-win` 自动实编与打包；缺失 Sidecar 时优雅回报 `sidecar_binary_missing` 并无感回退一期 WebRTC 音爆。
- **桌面端 WebCodecs 硬解渲染插槽（Batch 2）**：
  - 新建 `renderer/engines/mach/mach-capability-probe.mjs` 与 `mach-webcodecs-decoder.mjs`（Annex-B 关键帧内联参数集、`Canvas 2D desynchronized` 零拷贝绘制、`VideoFrame.close()` 显存防泄漏、慢解码 `>12ms` 持续 3 秒自动回退）；
  - `#viewerVideoWrap` 新增 `pointer-events: none` 覆盖层 `#viewerMachCanvas`，保留 `#viewerVideo` 作为指针锁定与归一化坐标载体，统一 `getActiveVideoDimensions()` / `hasActiveVideoFrame()` 与 3 秒首帧看门狗。
- **Android MediaCodec 硬解 + SurfaceProducer 纹理插槽（Batch 3）**：
  - 新建 `MachVideoDecoder.kt`（`TextureRegistry.SurfaceProducer` + 异步 `MediaCodec` + `BinaryCodec` 通道 `dev.airdesk.app/mach_video_frames`），支持 `onSurfaceCleanup` / `onSurfaceAvailable` 与生命周期安全释放；
  - `MainActivity.kt` 扩展硬件解码探测（HEVC/AV1 Main10、`FEATURE_LowLatency`、4:4:4 诚实探测避免花屏），`StageVideoLayer` 新增原生 `Texture(textureId)` 低耦合插槽并接入 `RemoteStagePage`。
- **HUD 管线徽章、诊断与版本号对齐（Batch 4）**：
  - 桌面端 `#vMachHudTelemetry` 新增 `#vMachHudPipelineBadge`（区分 `Mach Native (4:4:4)` / `Mach Native (4:2:0)` / `Mach WebRTC (4:2:0)` 与回退原因），`#vMachControlStrip` 新增音爆管线与色彩采样偏好下拉；Android `StageTelemetryHud` 同步展示当前音爆管线徽章；
  - `encoder-diagnostics.cjs` 扩展记录 `pipeline` / `chroma` / `bitDepth` / `captureApi` / `fallbackReason`；三端版本升级至 **`v0.28.0`**（Desktop `0.28.0` / `index.html` `v0.28.0` / Android `0.28.0+2800`）。

## [v0.27.0] - 2026-12-17

### 全平台拓展：Android 平板大屏深度适配 + macOS Apple Silicon 双模式闭环
- **协议与信令透传（Batch 0）**：
  - `protocol/airdesk-protocol.v2.json` 在 `host:create`、`host:update_config`、`host:approval_decision`、`host:token_verified`、`host:password_verified`、`client:approved`、`session:engine_ready` 登记可选字段 `hostPlatform`；
  - `airdesk-relay-server/server.mjs` 与 `airdesk-desktop-host/electron/modules/lan-server.cjs` 新增 `normalizeHostPlatform` 严格白名单归一化（`'win32' | 'darwin' | 'linux'`）并在房间级缓存透传，旧主机省略时 100% 透明兼容（Relay 冒烟测试增至 20/20 项）。
- **macOS Apple Silicon 双模式、输入、标题栏与 CI 闭环（Batch 1）**：
  - 修复 `native/mac-input-helper.swift` 左右修饰键码合并冲突，改为独立左右键码集合动态派生 `CGEventFlags`；补齐 `m:rel` 多屏 `CGDisplayBounds` 边界夹紧与 `mouseEventDeltaX/Y` 原始位移字段、`k:release_all` 清空 flags，以及 `sys:check_permission` 热检权限并自动拉活物理鼠标接管 `CGEventTap`；
  - `electron/main.cjs` 为 `darwin` 启用 `hiddenInset` 融合标题栏（`theme.css` 预留 `38px` 红绿灯顶距避让）、同步 `nativeTheme.themeSource`，新增屏幕录制/辅助功能权限自检、一键跳转系统设置与输入服务热重启 IPC 及首页 `#macPermissionCard` 引导卡；
  - 接入 macOS 14.2+ 实验性 `setDisplayMediaRequestHandler` 桌面音频回环，`media-capture.mjs` 强校验 `readyState === 'live'` 防静默死轨并优雅降级，同时对 `native` Retina 采集宽高做偶数对齐；`#imgModeChulan` 增补 `image-rendering="pixelated"` 守护 Retina 2x 像素清晰度；
  - 新建桌面端 `renderer/modules/key-remap.mjs` 与 HUD `#vHudKeyRemapSelect`（`auto / off / swap_cmd_ctrl`），引擎 1s 热切与切换映射前均主动 `k:release_all` 防粘键；
  - `package.json` 补齐 `hardenedRuntime: false`、`arm64` `.dmg` 与 `NSAudioCaptureUsageDescription`；`.github/workflows/ci.yml` 新增 `desktop-mac-check`（`macos-latest` 自动实编 `airdesk-mac-helper`）。
- **Android 平板大屏、分屏与外设深化（Batch 2）**：
  - 新建 `lib/services/tablet_layout.dart`（统一 `compact / medium / expanded` 动态断点，50/50 窄分屏自动平滑回退单栏）与 `lib/services/keyboard_remap.dart`（跨平台 `Cmd ↔ Ctrl` 映射）；
  - `HomeConnectPage` 与 `HomeSettingsPage` 宽屏切换响应式双栏布局（首页右侧 `248dp` 放大版斜线大圆中枢台，设置页左侧 `208dp` 导航栏 + 右侧详情区），手机窄屏 100% 保持原单栏零回归；
  - `RemoteStagePage` 宽屏抽屉升级为右侧固定 `388dp` 浮层卡；平板音爆默认上限提升至 `60 Mbps`（仅在未保存过自定义配置时生效，严禁覆写老配置）；
  - `MainActivity.kt` 与 `AndroidManifest.xml` 加固：显式 `resizeableActivity="true"` 与 `isInMultiWindowMode` 方向保护、外接磁吸键盘 `KEYCODE_BACK → Escape` 防误退、失焦自动发 `k:release_all` 防粘键、Pointer Capture 补齐 `AXIS_HSCROLL` / `AXIS_RELATIVE_X/Y` 与 `BUTTON_FORWARD → x2`（含失焦释放）、物理鼠标跳过 430ms 长按计时与大屏触控板比例自适应。
- **版本号对齐（Batch 3）**：三端升级至 **`v0.27.0`**（Desktop `0.27.0` / `index.html` `v0.27.0` / Android `0.27.0+2700` + 关于页 `v0.27.0`）。

## [v0.26.1] - 2026-12-17

### 巡航模式全档位甜点调优（温和放宽码率 + 延迟与自愈全面提速）
- **桌面端 6 档巡航预设升级**（`viewer-protocol.mjs`、`index.html`；保留 `smooth` 16M 与 `lan_ultra` 35M 既有契约）：
  - `lan_2k`：`20M → 24M`；`wan_game`（跨网甜点）：`8M / 15ms → 12M / 10ms`；`office`（异地办公）：`30fps / 6M / 30ms → 60fps / 8M / 20ms`；`wan_eco`（蜂窝省流）：`2.5M / 30ms → 4M / 20ms`；
  - `#vHudBitrateSelect` 补齐 `12000` / `24000` 选项，`#vHudLatencySelect` 文案同步 `10ms / 20ms / 35ms`。
- **Android 端 5 档巡航预设升级**（`airdesk_models.dart`，全员统一 `contentHint: 'detail'`）：
  - 默认档 `officeClear` 升级为 `1080p@60 · 10Mbps`；`nativeUltra` 升 `native@60 · 28Mbps`；`wanHighFps` 升 `12Mbps`；`wanEco` 升 `4Mbps`；`lanHighFps` 升 `18Mbps`。
- **跨档位零成本延迟与回血提速**（零侵入 `engines/mach/`）：
  - `sdp-codec.mjs` 中继策略上限放宽至 `12000 kbps`（仍严格服从服务端 `RELAY_MAX_BITRATE_KBPS` 硬顶），起跳码率与 Tailscale/LAN 档位包络同步抬升；
  - 双端巡航 `JitterBufferGuard` 软/硬排空阈值整体收紧约 30%、冷却缩至 `6000ms`（`mach` 档 `90/190/50ms` 保持不变）；
  - WAN ABR 地板由 `800 → 1200 kbps`，恢复节奏收紧至 `4 ticks / 8s`（退避 `16s`），静帧清晰度增强微调为 `12fps` + `3500 kbps` 保底预算（按 `baseMaxKbps` 封顶）。
- **版本号对齐**：双端升级至 **`v0.26.1`**（Desktop `0.26.1` / `index.html` `v0.26.1` / Android `0.26.1+2601`）。

## [v0.26.0] - 2026-12-17

### 巡航模式画质拔高（轻量化 GPU CAS 锐化 + 静帧清晰度增强 + 双端真硬编/硬解智能 HEVC）
- **协议与信令底座（Batch 0）**：
  - `protocol/airdesk-protocol.v2.json` 在 `host:create`、`host:update_config`、`host:approval_decision`、`host:token_verified`、`host:password_verified`、`client:approved`、`session:engine_ready` 登记可选字段 `hostVideoEncoders`，并在 `clientCapabilities` 登记 `cruiseQualityV26`；
  - `airdesk-relay-server/server.mjs` 与 `airdesk-desktop-host/electron/modules/lan-server.cjs` 新增 `normalizeVideoEncoders` 归一化并透传主机硬件编码能力，100% 兼容省略该字段的旧主机与旧客户端（Relay 冒烟测试增至 19/19 项）。
- **桌面端巡航引擎三板斧（Batch 1，音爆引擎零侵入）**：
  - **轻量 WebGL2 5-tap AMD CAS 锐化**（`renderer/engines/cruise/cas-render-pipeline.mjs`）：通过 `pointer-events: none` 覆盖层 `#viewerCasCanvas` 与 `#viewerVideo.is-cas-backing`（`opacity: 0.001`）实现零指针偏移与零解码节流，`requestVideoFrameCallback` 按帧驱动，内置 `webglcontextlost` 瞬时回退与完整显存释放；音爆模式彻底旁路直通原生 `<video>`；
  - **主机静帧清晰度增强**（`renderer/engines/cruise/static-frame-boost.mjs`）：静止阅读 ≥ 2s 且低运动特征时收敛至 `10fps`、保持码率预算、锁定 `contentHint = 'detail'` 并优先将 `scaleResolutionDownBy` 拉回 `1.0`，收到键鼠事件同步路径 `<50ms` 唤醒，且与旧 12s 节能和 `abr-controller.mjs` 彻底解耦防死锁；
  - **双端真硬编 + 真硬解智能 HEVC**（`renderer/engines/cruise/codec-capability-probe.mjs` + `electron/main.cjs`）：解锁 Electron 33（Chromium 130）`PlatformHEVCDecoderSupport,PlatformHEVCEncoderSupport,WebRtcAllowH265Send,WebRtcAllowH265Receive` 与 `WebRTC-Video-H26xPacketBuffer/Enabled/`，双端硬件与门（AND Gate）默认优先 HEVC、缺硬件透明走 H.264，辅以 6s 软编/过载自动熔断原地重协商回退 H.264。
- **Android 原生端 Impeller CAS 与巡航智能 HEVC（Batch 2）**：
  - 新增 `shaders/cas_sharpen.frag`（遵循 Impeller `uSize` 首位 uniform、无 `layout(location=...)`、含 `IMPELLER_TARGET_OPENGLES` Y 轴保护）与 `lib/services/engines/cruise_cas_shader.dart`，在 `StageVideoLayer` 实现 Impeller `ImageFilter.shader` + Skia `FilterQuality.high` 双轨降级（默认关闭、显式开启、异常自动熔断），音爆模式 100% 直通原生 `Texture`；
  - `CruiseStreamEngine.resolveSmartCodec` 与 `WebRtcSessionService` 接入双端硬编/硬解与门及运行期过载原地回退 H.264；升级设置页与遥控抽屉巡航画质控件，新增 `test/cruise_quality_test.dart`。
- **版本号对齐（Batch 3）**：双端版本号统一升级至 **`v0.26.0`**（Desktop `0.26.0` / `index.html` `v0.26.0` / Android `0.26.0+2600`）。

## [v0.25.0] - 2026-12-17

### 双模式立绘联动美化、56° 整圆无缝斜线重构与资产版权边界
- **双端 56° 无缝整圆 + 方案 A 双主题背光氛围**：
  - 桌面端（`renderer/index.html`、`theme.css`、`modules/mode-switcher-ui.mjs`）与 Android 端（`lib/widgets/home/engine_mode_slash_circle.dart`）同步取消选中半区外推错位与中缝留白，重构为完整正圆内 `56°` 利落斜线 50/50 平分（点击热区与 6px/6dp 斜线死区同步对齐 `56°`）；
  - 移除圆内重复的「省流·稳连 / 满码·原画」副标，改用高对比度半透明胶囊标（`巡航 Cruise` / `音爆 Mach`），并落地适配深色（Neutral Obsidian）与浅色（Clean Paper）双主题的方案 A 径向背光渐变与选中半弧高亮。
- **双角色双表情立绘联动与版权边界**：
  - 双端 `assets/modes/` 落盘 4 张正式透明底立绘：**巡航 · Cruise** 接入 **初澜（像素立绘）**（`chulan_normal.png` / `chulan_smile.png`，桌面端锁 `image-rendering: pixelated`、Android 端锁 `FilterQuality.none` 防糊），**音爆 · Mach** 接入 **哈基米（高清立绘）**（`hakimi_normal.webp` / `hakimi_smile.webp`，512×512 ≤ 60 KB 等比对齐）；
  - 选中侧自动瞬切笑脸并全彩高亮，未选中侧柔和降饱和切回普通表情；同步新增 `assets/modes/NOTICE.md` 并在 `README.md` / `README.zh-CN.md` 明确“代码 MIT、立绘资产版权保留”声明。
- **版本号对齐**：双端版本号升级至 **`v0.25.0`**（Desktop `0.25.0` / Android `0.25.0+2500`；统一 Android 正式 Keystore 签名待发布打包前在 `desk-ts` 与 GitHub Secrets 同步配置）。

## [v0.24.0] - 2026-12-16

### 巡航（Cruise）/ 音爆（Mach）双引擎独立架构与斜线分割大圆交互
- **协议 v2 扩展与双端底座（Batch 0）**：
  - `protocol/airdesk-protocol.v2.json` 新增 `session:engine_switch` / `session:engine_ready` 双向信令与 `engineMode`、`clientCapabilities`、`relayMaxBitrateKbps`、`hostDisplayFrequency`、`refreshRateHz` 字段；
  - `airdesk-relay-server` 与桌面端内置 `lan-server.cjs` / `managed-relay.cjs` 实现音爆模式协商、中继码率上限透传（`RELAY_MAX_BITRATE_KBPS`）及 `busyMcp` 保护（Relay 冒烟测试增至 18/18 项）；
  - `input-router.cjs` 与 `main.cjs` 透传显示器原生物理刷新率 `refreshRateHz`（默认兜底 `60Hz`）。
- **Windows / Electron 桌面端双引擎、斜线大圆与双视图 HUD（Batch 1）**：
  - 新建物理隔离引擎 `renderer/engines/{engine-contract.mjs, cruise/cruise-engine.mjs, mach/mach-engine.mjs}` 与斜线大圆组件 `renderer/modules/mode-switcher-ui.mjs`；
  - 音爆引擎锁定 1:1 原生分辨率（不降采样、`degradationPreference: 'maintain-resolution'`），支持按显示器物理刷新率动态提升采集帧率至 60 / 90 / 120fps、桌面端 20–100 Mbps 满码率与 `x-google-start/min/max-bitrate` SDP fmtp 注入、独立 90/190/50ms JitterBuffer 门限与多编码器（`auto` / `hevc` / `h264` / `av1`）显式回退提示；
  - 设置页顶部落地 `/` 斜线分割大圆（巡航 `#2F6FEB` / `#1F60D6` vs 音爆 `#F97316` / `#C2410C`），全局主题强调色、主界面面板、Viewer HUD 遥测与 TURN 流量保护护栏按模式联动隔离，且零污染既有巡航配置。
- **Android 原生端 Flutter + Kotlin 双引擎、斜线大圆与双视图舞台（Batch 2）**：
  - `MainActivity.kt` 新增 `MediaCodecList` 硬件解码探测（严格排除 `c2.android.*` / `OMX.google.*` 与软件解码器）及纯蜂窝网络识别；
  - 新建 `lib/services/engines/{stream_engine.dart, cruise_engine.dart, mach_engine.dart}` 与 `JitterBufferProfile.mach`，完整接入 `WebRtcSessionService` 会话保活 1 秒切引擎（含 `busyMcp` 二次确认与真实 TURN/蜂窝三选一流量警卫）；
  - 新建 `EngineModeSlashCircle`（`CustomClipper<Path>` 5dp 缝隙 + 6dp 斜线死区 + 3dp 外扩动效），升级设置页、首页「音爆发射台」状态条、远控舞台音爆满码抽屉与编码过载/限速 HUD 徽章，新增 `test/dual_mode_engine_test.dart`（82/82 全绿）。
- **版本与门禁收口（Batch 3）**：
  - 双端版本号统一升级至 **`v0.24.0`**（Desktop `0.24.0` / Android `0.24.0+2400`），5/5 跨端自动化门禁全绿通过。

## [v0.23.0] - 2026-12-15

### 双端 UI 全面去 AI 味重构（Neutral Obsidian / Clean Paper 双主题 + 跨端静态门禁）
- **Android 端 UI 重构（Batch 1）**：
  - 新建 `lib/theme/airdesk_theme.dart`，引入中性深黑（Neutral Obsidian `#0D0E10`）与纯白浅色（Clean Paper `#F5F5F7`）双主题及跟随系统切换，支持持久化（`StorageService.getAppThemeMode` / `setAppThemeMode`）；
  - 拆分重构首页为 `DeviceBookSection`、`ConnectNewHostSheet` 与 `HomeSettingsSheet`，首屏聚焦已保存电脑卡片列表，移除旧冷蓝灰渐变与冗余说明；
  - 统一远控舞台浮层（`StageTelemetryHud`、`StageDisplayConfirmBanner`、`StageHostDisplayPanel`、`StageSecureDesktopBanner`、`StageOverlays`）为中性炭黑磨砂材质，补全 `test/android_ui_redesign_test.dart`（70/70 单测全绿，Flutter 3.50 `flutter analyze` 零告警）。
- **Windows / Electron 桌面端 UI 重构（Batch 2）**：
  - `main.cjs` 与 `theme.css` 同步升级至 Neutral Obsidian（`#0D0E10`）与 Clean Paper（`#F5F5F7`）融合标题栏色盘，去 Ghost Card、静默化顶部能力状态带、空闲态弱化遥测 KPI、新增 `.setting-row` 与 `@media (prefers-reduced-motion: reduce)`；
  - 精简四大页面文案与布局，本地 MCP 卡片降权为默认折叠抽屉，独立远程弹窗隐藏全部非画布抽屉；
  - Viewer 悬浮 HUD 清除全部 Emoji/Unicode 字符图标改用统一线性 `<svg>`，横向按钮精简为 6 组并新增 `#vHudMoreBtn` / `#vHudMorePopover`（4 路弹层互斥 + `Escape` 关闭 + 激活/黑屏警示态高亮）。
- **跨端静态品质门禁与发版链路加固**：
  - 新建零依赖 `protocol/lint-ui.mjs` 并接入 `.github/workflows/ci.yml`，永久守卫桌面端线性 SVG/色盘/版本号、Android 端无旧 Slate 蓝灰回潮与 Flutter 3.50 `material.dart` import 护栏；
  - 修复 `.github/workflows/release.yml` 在桌面端 `npm test` 前自动安装 `airdesk-relay-server` 依赖；
  - 双端版本号统一升级至 **`v0.23.0`**（Desktop `0.23.0` / Android `0.23.0+2300`）。

## [v0.22.0] - 2026-12-15

### Android 无驱动动态分辨率匹配与多屏加固
- **Android 远控屏幕与物理分辨率面板**：新增 `display_mode_selector.dart`、`StageHostDisplayPanel` 与 `StageDisplayConfirmBanner`，支持手机端一键枚举并无驱动切换被控端物理分辨率、15 秒倒计时自动回滚与比例匹配提示；
- **Host 多屏与弱网码率加固**：修复 ABR / `degradationPreference` 240p 模糊死锁与 Android `rxFps` 微秒时间戳换算问题。

## [v0.21.0] - 2026-12-15

### 电脑控电脑专版（全屏系统键、无驱动动态分辨率、多屏热键/侧键与远程电源闭环）
- **CI 依赖修复与协议 v2 扩展（Phase D0）**：
  - 修复 `.github/workflows/ci.yml` 的 `desktop-check`，在 `npm test` 前安装 `airdesk-relay-server` 依赖；
  - `protocol/airdesk-protocol.v2.json` 登记 `display:*`（6 条）与 `sys:power*`（2 条）消息，`clientCapabilities.desktopViewer.relayProbe` 升级为 `supported`；收口 `saved-host-item` UI 修复。
- **跨机办公与核心操控（Phase D1）**：
  - **全屏系统键锁定 + HUD 快捷组合键**：全屏接入 `navigator.keyboard.lock()`（支持 `Ctrl+Alt+Shift+F` 逃生键、失焦、退全屏、只读与断连立即解锁，零低级钩子），新增 HUD「按键」弹层（`Alt+Tab`、`Win+D`、`Win+L`、`Ctrl+Shift+Esc`、`Ctrl+Alt+Del` 与捕获开关）。
  - **无驱动动态分辨率匹配（四层防黑屏安全网）**：`win-input-helper.cs` 新增 Win32 `EnumDisplaySettingsEx`/`ChangeDisplaySettingsEx(..., 0)` 临时切换与 `Main()` `finally` 崩溃自动还原；`native-helper.cjs` 新增直达用户态 Helper 的 `sendToUserHelperOnly`；新建 `display-mode-manager.cjs` 实现权限门控、`<=2%` 比例匹配与诚实降级、15 秒确认倒计时自动回滚及急停/断连/退出自动还原。
  - **多屏热键秒切与鼠标侧键全链路**：双路径拦截 `Ctrl+Alt+Shift+1~9 / 0` 切屏；全链路补齐鼠标侧键 `x1`/`x2`（屏蔽 Electron `app-command` 前进/后退，Win/Mac 原生 Helper 显式分支与释放兜底）。
- **远程电源闭环、中继探活与办公细节（Phase D2）**：
  - **远程电源控制与真睡眠**：`win-input-helper.cs` 新增 `--power-sleep` 直接调用 `SetSuspendState(false, false, false)` 避免误触休眠导致主板无法 WoL；新建 `remote-power.cjs` 纯模块（`allowRemoteLock` 默认开、`allowRemotePower` 默认关、`ephemeral` 硬禁止、全量写入 `agentAudit`、睡眠/重启前优雅发送 `session:close`），Viewer HUD 提供锁屏与带 MAC/WoL 提示的二次确认弹窗。
  - **中继批量在线探活 + WoL 上线轮询**：`signaling-client.mjs` 新增 `probeRelayHosts`，常用主机列表实时显示 `中继在线` / `在线·忙碌` / `离线` 状态徽标，WoL 唤醒后自动 30 秒轮询探活并提示一键秒连。
  - **本地监听音量滑块 & 焦点自动同步剪贴板**：HUD「声音」按钮升级为紧凑音量滑块弹层（`0%–100%` 持久化至 `viewerPrefs.audioVolume`）；新增默认关闭的「切回窗口自动推送文字剪贴板」（非 `ephemeral` 会话生效，拉取同步去重防乒乓回推）。
  - **版本号升级**：`airdesk-desktop-host` 版本号由 `0.18.1` 升级至 **`0.21.0`**。

## [v0.20.0] - 2026-12-15

### 手机连电脑专版（Android `v0.20.0` 拉齐 + 小屏触控专精与竖屏应急）
- **协议 v2 `macAddress` 透传与临时会话安全剥离（Milestone 0）**：`airdesk-protocol.v2.json`、`main.cjs`、`host.js` 与 `airdesk-relay-server/server.mjs` 在受信任 Relay 认证路径（批准/Token/密码）下安全透传主物理网卡 MAC（过滤全 0/广播与非法格式），`ephemeral` 临时会话强制剥离不泄露。
- **Android P0 硬编保活、弱网自愈与全链路能力拉齐（Phase A1）**：
  - 重构 `ScenePreset` 为 5 档无 `motion` / 无 `900p` 预设并平滑迁移旧配置，避免 Windows 端退化为 OpenH264 软编；
  - 对齐 `v0.19.1` VPN/Tailscale ICE 过滤与 `JitterBufferGuard` 两阶段膨胀自愈，`diag:rx` 上报 `jbBloated` 与路由传输类型；
  - 新增 `airdesk-relay://v1/` 分享口令同构解析与 Deep Link Intent Filter、Wi-Fi 绑定双广播（精准子网广播 + `255.255.255.255`）WoL 与 MAC 自动学习/手动编辑、远端隐私幕布开关；
  - 新增双向 PNG 剪贴板（`≤ 8MB`、8 字节 PNG 魔数校验、大图自动降采样、`FileProvider` 单文件缓存自动清理与系统分享 `ACTION_SEND` 一等入口）。
- **Android P1 小屏触控手感专精与竖屏应急模式（Phase A2）**：
  - **分体触控板模式**：新增 `touchpadSplitLayout` / `touchpadLeftHanded` 持久化配置，升级底角分体按键区（左键 + 拖拽锁 Drag Lock + 右键 + 中键）与另一侧 28dp 独立垂直滚轮条（独立指针 ID 拦截与轻触觉反馈）；
  - **可自定义单行快捷组合键悬浮条**：新建 `StageShortcutBar`（支持一键收放为边缘小胶囊，默认 9 枚高频快捷键，支持显隐、排序与 2–3 键自定义组合持久化）；
  - **竖屏应急模式 + 软键盘光标跟随避让**：解除 `MainActivity.kt` 强制横屏锁死，抽屉支持横竖屏切换；竖屏下强制等比 `contain` 防纵向拉伸并支持捏合缩放；方向切换瞬间复位双指/缩放/双击锚点；竖屏弹出软键盘时自动抬升被遮挡光标至可视区中央，且支持手动拖拽覆盖直至键盘收起复位。
  - **版本号对齐**：Android 客户端版本号由 `0.12.1+1201` 升至 `0.20.0+2000`。

## [v0.18.1] - 2026-12-14

### 弱网与中转低延迟优化（动态分辨率降采样 + JitterBuffer 防膨胀自愈）
- **ABR 联动分辨率动态降采样与滞回恢复（`20b75af`）**：当 ABR 进入弱网限速状态且源分辨率较高（如 2.5K/4K）时，自动按分辨率与码率联动调整 `scaleResolutionDownBy` 并带滞回恢复机制，避免高分辨率大关键帧在中转队列堆积拖垮编码与传输延迟。
- **Viewer 端 JitterBuffer 膨胀守卫与两阶段自愈（`5e6df39`）**：新增 `renderer/modules/jitter-buffer-guard.mjs`，在 `jitterBufferTargetDelay` 异常膨胀且不回落时触发两阶段自愈并向 Host ABR 回传反馈，防止弱网抖动后长期滞留高延迟缓冲。

## [v0.18.0] - 2026-12-14

### Operate Shell 精密工作台、深/浅双主题与实时能力状态带
- **桌面工作台壳层与 Windows 融合标题栏（Phase 1）**：新建 `renderer/theme.css` 统一管理暖黑曜石深色（默认）与日光纸感浅色两套 Design Tokens；左侧升级为固定 SVG 导航轨（窄窗 `<= 940px` 自动收窄为 `64px` 图标轨）并内置快捷「脱敏诊断包」与「深/浅主题切换」；顶部升级为吸顶命令栏 + 3 枚可点击直达的**实时能力状态带**（串流链路 / 本机中继 & TURN / AI 代理档位）；Windows 主窗口默认升级至 `1120×760` 并启用原生 `titleBarStyle: 'hidden'` + `titleBarOverlay` 融合标题栏（随主题切换自动同步颜色，不影响独立远程弹窗）。
- **4 格实时 KPI 遥测条与双主题零硬编码收口（Phase 2）**：首页 6 位配对码升级至 `42px` `tabular-nums`，遥测卡片上方新增 4 格实时 KPI 指标条（帧率 FPS / 编码器 / 网络 RTT / 实时码率）；全量清理 `host.js` 与 `viewer.js` 中所有硬编码暗色 hex 值并锁定 `.viewer-hud` 为恒定深色磨砂胶囊，通过三套自动化门禁与实机 Electron 深/浅/窄窗/独立弹窗全场景视觉验收。

## [v0.17.0] - 2026-12-14

### 托管中继 TURN 图形化配置、AI 交互审批档与脱敏诊断套件
- **托管中继 Cloudflare TURN 图形化配置与加密持久化（Phase A）**：本机托管中继设置面板新增 Cloudflare Realtime Calls TURN `Key ID` 与 `API Token` 输入与清空按钮，凭据经 `secret-codec.cjs`（Electron `safeStorage`）加密落盘，绝不在状态接口与日志回显明文；运行中变更凭据支持 `turnPendingRestart` 提示重启生效。
- **AI 代理通道 `confirm` 交互审批档（Phase B）**：全链路 7 处权限白名单与主进程等级映射（`off < readonly < confirm < full`）同步支持 `confirm` 模式（`ephemeral` 临时会话仍强制锁死 `off`）；只读工具自动放行，`write_file` / `edit_file` / `exec` / `start_job` 强制先做敏感路径与白名单前置校验再弹出非阻塞内嵌审批卡（25s 超时默认拒绝、串行排队上限 4 条、急停/断线联动取消、审批后 `postPolicy` 二次复核与全量脱敏审计）；Viewer 与本地 MCP 同步展示 `confirm` 状态并放宽单次 RPC 超时至 `165s / 175s`。
- **一键导出脱敏诊断包与运维加固（Phase C）**：新增纯模块 `diag-bundle.cjs` 与「设备与快捷键」页「导出脱敏诊断包」按钮，自动剥离托管中继 `accessKey`、各类 Token / 密钥 / `enc:v1:` / `airdesk-relay://` 及公网 IPv6 后缀，保留配置白名单、网卡类型摘要、Tailscale Funnel 端口状态、最近 20 条 AI 审计与最近 100 行主进程日志；同步根治 `CHILD_READY` 单测管道偶发抖动，补齐 `ROADMAP.md` 与 `docs/troubleshooting.md` 实战排障条目。

## [v0.16.0] - 2026-12-14

### 公网穿透与零门槛协作套件（v0.14.1–v0.16.0）
- **Cloudflare Realtime TURN 原生集成与可达性实测（Phase A）**：`airdesk-relay-server` 新增 `CLOUDFLARE_TURN_KEY_ID` / `CLOUDFLARE_TURN_API_TOKEN` 动态短期 TURN 凭证签发（启动预热、提前 5 分钟缓存刷新、单飞并发去重、3 秒超时回退，国内 STUN 优先）；桌面端新增 `/api/ice` 与 `RTCPeerConnection` `typ relay` 实测可达性探针。
- **NAT/ICE 诊断与 E2EE WSS AI 降级通道（v0.15.0–v0.15.1）**：新增跨运营商对称 NAT / ICE 诊断浮层与 E2EE WSS（X25519 + HKDF-SHA256 + AES-256-GCM）加密代理降级通道，在 WebRTC UDP 不可达时仍可安全执行 MCP 远程工具调用；同步修复免密/密码重连 `capabilities` 下发、独立弹窗诊断条可见性与急停硬切断。
- **E2EE WSS 单帧截屏救场 + 双端 `airdesk-relay://` 分享口令（Phase B）**：在无视频流时复用 `remote_screenshot` 并以符合 Electron CSP 的 `data:` URI 展示单帧预览（支持 2 秒串行慢刷、后台标签页自动暂停、视频恢复自动让位）；支持控制端（无密钥）与被控端（含密钥）两档口令导出与双端剪贴板一键导入。
- **被控端实时 AI 操作流水与一键熔断（Phase C）**：`agent-audit.cjs` 新增最近 20 条脱敏内存环形缓冲与实时订阅推送，在「AI 远程代理通道」折叠面板实时展示操作流水并提供「立即切断 AI 通道」熔断按钮。
- **主进程直载本机中继托管 + Tailscale Funnel 端口隔离（Phase D）**：`managed-relay.cjs` 在 Electron 主进程内直载随包打入的 `relay/server.mjs` 与 `relay/node_modules/ws`（零外部 Node 依赖，默认 `127.0.0.1:47821`，硬禁 `47820`，密钥经 `secret-codec` 加密持久化复用）；`tailscale-funnel.cjs` 仅用 `execFile` 数组传参，硬禁 `reset` 与 `443` 端口，关闭前强制二次校验目标端口归属。

## [v0.12.1] - 2026-12-12

### 硬编优化与桌面端稳定性
- **Windows NVENC 硬件编码 Profile 优先协商**：修复 Electron 33 / Windows MediaFoundation 下优先协商 H.264 Constrained Baseline（`42e01f`）导致回退 OpenH264 软编的问题，桌面端 `sdp-codec.mjs` 与 Android 端 `sdp_helper.dart` 统一将 `42001f` / `4d001f` / `6400` 排在 `42e01f` 之前，稳定命中 `MediaFoundationVideoEncodeAccelerator` 硬编。
- **桌面端单实例锁**：在 `electron/main.cjs` 初始化后台模块与退出清理钩子之前接入 `app.requestSingleInstanceLock()`，重复启动直接唤起已有主窗口并静默退出，消除双开 `47820` 端口 `EADDRINUSE` 冲突与误触清理钩子风险。
- **过滤虚拟代理 TUN 地址**：`lan-server.cjs` 的 `getLocalNetworkInterfaces()` 过滤 Clash/Meta 假 IP 段（`198.18.0.0/15`）及 Mihomo/sing-box 默认 TUN 地址（`172.19.0.1` / `172.19.0.2`），保持 `/api/discover` 与局域网界面地址干净。

## [v0.12.0] - 2026-12-11

### 桌面控桌面（Electron Viewer）与双模式会话
- **桌面端内置控制端（Viewer）**：新增独立远程桌面弹窗窗口、局域网主机自动发现、光标形状同步、鼠标 rAF 合并节流、静态桌面 ABR 防误降、连接表单与历史主机持久化（含 BOM / 损坏文件防静默覆盖保护）。
- **一次性临时协助模式（Ephemeral Mode）**：支持不落盘免密凭证、不写入历史列表、默认禁用剪贴板同步与文件传输（主进程权威拦截 WebRTC 与 LAN HTTP `/api/lan-files/*`），断开后自动轮换配对码。
- **硬编保活与 60fps 默认体验**：移除强制 `contentHint: 'motion'` 导致的 OpenH264 软编回退，自动迁移旧配置为 `auto`；默认 Viewer 预设提升至 60fps；编解码排序改为只排序不裁剪以保留回退能力。

### 纵深安全加固与协议契约门禁
- **IPC 角色隔离与凭据加密落盘**：为 Viewer 弹窗拆分独立 `preload-viewer.cjs` 最小权限白名单，主进程 54 个 IPC 入口全部按角色校验 sender；`trust-store.cjs` 与 `viewer-store.cjs` 接入 Electron `safeStorage` 加密落盘并保留解密失败保护；急停（`Ctrl+Alt+Esc`）同步复位主进程能力门控并强制备份后不可逆清盘。
- **局域网 Token 端点绑定防钓鱼**：Android `StorageService` 与桌面 Viewer `viewer-store` 在直连模式默认要求 `ip:port` 端点已绑定才发送 `host:<hostId>` 免密 Token，阻断局域网伪造 `/api/discover` 窃取 7 天凭证。
- **协议 v2 真值表与 CI 门禁**：新增 `protocol/airdesk-protocol.v2.json` 与 `protocol/verify-contracts.mjs` 并接入 GitHub CI；对齐 LAN 与 Relay 握手 `protoVersion: 2`、补齐两端防爆破与限流语义、修复 Relay `docker-compose.yml` 读取 `.env`、加固 Android `_startRtc` 异常恢复、IPv6 中继地址方括号解析与 `allowBackup="false"`。

## [v0.11.0] - 2026-12-10

### 直连无人值守与主进程稳定性
- **局域网 / Tailscale 无人值守密码登录**：支持在局域网与异地组网直连下使用 `scrypt` + `HMAC-SHA256` 挑战应答密码登录，Android 端密码不做 trim 与桌面端保持一致。
- **直连静默重连与冷启动唤醒**：有效信任 Token 跨主机重启保留并支持挂起等待主机就绪后自动附着；提权输入服务支持断线重连；修复主进程同步子进程阻塞事件循环问题。
- **实时编码器诊断**：`/api/health` 暴露实时编码器状态，便于排查硬编/软编回退。

## [v0.10.2] - 2026-12-09

### 直触模式双击坐标吸附（Android）
- **修复直触模式下双击变重命名**：Windows 只把落点相距在 `SM_CXDOUBLECLK` / `SM_CYDOUBLECLK`（默认 4×4 像素）以内、且在 `GetDoubleClickTime()`（默认 500 ms）之内的一对点击识别为双击。直触模式每次点按都会按手指落点重发 `m:abs` 绝对坐标，在 2560 宽的桌面上，手指不到 1 dp 的抖动换算过去就是 6 个以上物理像素，两次点击因此被判成两次独立单击——第二下落在已选中的桌面图标文字上，直接进入重命名。
- **新增 `DoubleTapSnapper`**（`lib/services/double_tap_snap.dart`）：间隔 ≤ 360 ms 且落点距离在吸附半径内的第二次点按，吸附到第一次点按的精确坐标后再发送；命中后消费掉锚点，三连击不会连环吸附。吸附半径取桌面视频宽的 2%，夹在 `24–64` 像素之间（2560 宽时约 51 像素，远小于相邻桌面图标的间距），两次有意的单击不会被并成双击。
- **宿主尺寸无效时不做吸附**：视频宽高尚未回调（首帧）时，宽或高可能是 `0`、负数或非有限值。把无效宽度当作 0 像素比例参与计算，会让任意两点的距离都算成 0，从而把屏幕两端的两次点按吸附到同一点。现改为：宽度不可用时直接跳过吸附、照常记录新锚点并原样返回；宽度有效而高度不可用时，高度回退到宽度。
- **只作用于「抬起即点击」这一条路径**：拖拽、长按右键、多指手势、切后台、切输入模式都会显式重置锚点；触控板模式与拖拽逻辑未作任何改动。
- 新增 `test/double_tap_snap_test.dart`，覆盖吸附正例、超时/超距反例、三连击不连环、重置后不吸附、宿主尺寸无效时（0／负数／NaN／无穷）不误吸附、以及高度回退。

### 构建流水线
- **修复 `workflow_dispatch` 在分支上构建时的产物命名失败**：分支名含 `/`（如 `fix/xxx`）会被 `cp` 当成子目录，导致 APK 已编译签名成功却挂在重命名步骤；现先把 `/` 转义为 `-`。tag 触发因名称不含 `/` 从未暴露此问题。

## [v0.10.1] - 2026-12-08

### 输入链路诊断计数器
- 新增 `/api/health` 的 `input` 段，暴露 `rxTotal`、`okSent`、`droppedInvalid`、`droppedViewOnly`、`droppedNoSession`、`droppedPhysicalOverride`、`lastAt`、`lastType`、`lastDropReason`。排障时一条健康检查即可区分「根本没收到」「被只读模式拦下」「已下发但未执行」，不必再靠注入与截图逐层猜。计数仅存于内存，重启归零。

## [v0.10.0] - 2026-11-28

### 无人值守高熵 hostId 与 scrypt 密码鉴权（PR #1–#3）
- **持久化高熵 `hostId` 与 Host 端信任设备库**：桌面端生成并持久化高熵 `hostId`，由 Host 端自主维护信任设备列表（Trust Store），配合开机自启与中继指数退避重连，支持无人值守远程接入；多主机场景下按主机端点与 `hostId` 隔离存储 Relay 免密 Token。
- **无人值守密码鉴权与 `scrypt` 安全参数上限校验**：新增无人值守访问密码校验流程，Android 端对中继下发的 `scrypt` KDF 参数（`N`、`r`、`p`）实施合法性校验与工作因子上限拦截，防止异常参数导致客户端资源耗尽。
- **会话关闭槽位清理**：修复中继服务端在宿主机发送 `session:close` 时未及时清理房间客户端槽位并断开对端连接的问题。

### 桌面端空载低功耗与长时串流治理（PR #4、#5）
- **空载低功耗门控**：无远程会话期间自动门控休眠原生输入钩子、看门狗定时器与状态节流逻辑，修复屏幕采集泄漏并在 `handleOffer` 失败时清理主进程会话状态，显著降低待机 CPU/GPU 占用。
- **连接保活与长时串流防卡顿**：新增 WebSocket `ping/pong` 心跳看门狗与 ICE 参数调优；引入 WakeLock 定时刷新、WebRTC 丢帧保护、编解码参数去重与 ABR 迟滞窗口，缓解多小时连续串流后的渐进式卡顿。

### 音频无黑屏热切换与 WS/WebRTC 解耦（PR #5、#6）
- **音频无黑屏热切换**：支持在串流过程中实时开启或关闭桌面音频而无需销毁重建视频轨与 PeerConnection，彻底消除切换音频时的画面黑屏闪烁。
- **WS 信令与 WebRTC 媒体解耦 + 切网 `iceRestart`**：重构中继、桌面端与 Android 端的信令/媒体状态机，WebSocket 信令重连不再打断正在进行的 WebRTC 媒体流；网络切换时自动触发 `iceRestart` 无缝恢复连接，并修复 `HOST_OFFLINE` 重试计数在调度周期内丢失的问题。

### LAN/Relay 双模常驻、中继批量探活与 Android 设备簿（PR #7）
- **桌面端 LAN/Relay 双模常驻**：桌面主机同时保持局域网内置服务与公网中继信令在线，无需手动切换模式即可同时响应局域网直连与公网穿透请求；同步修复 `lan-server` 在 `session:close` 时清理活跃与待处理客户端槽位。
- **中继批量探活与 Android 多主机设备簿**：中继服务端新增批量主机在线探活接口；Android 端新增多主机设备簿管理多台电脑及免密状态，并引入 `500ms` Smart Route 智能路由择优，优先秒连低延迟局域网通道并在不可达时自动回落至公网中继。

## [v0.9.0] - 2026-11-24

### 音频通道、虚拟声卡与 UAC 安全桌面增强
- **Android 强制媒体音频通道 & 静音修复**：在 `MainActivity.kt` 锁定 `STREAM_MUSIC` 并新增 `ensureMediaAudioMode`（重置 `MODE_NORMAL` 与 `isSpeakerphoneOn = false`），在 `webrtc_session_service.dart` 追踪独立 `_remoteAudioTrack`，修复小米 HyperOS/MIUI 语音通话通道降质及静音按钮失效问题；SDP 注入 Opus 立体声与 `128kbps` 码率参数。
- **Windows CoreAudio 虚拟声卡路由与 UAC 检测恢复**：新增 `win-input-helper.cs` 枚举/切换系统默认音频设备与安全桌面检测，串流桌面音频期间可选自动切换至虚拟声卡静音本机并异常退出自动兜底恢复；UAC/锁屏期间自动通知控制端显示快捷响应横幅并在退出安全桌面后自动恢复采集。

### 性能、画质、显存与输入跟手度优化
- **待机按需懒采集与显存自动释放**：启动共享仅开启信令与二维码，收到 Offer 再按单飞锁按需拉起屏幕采集；断连保留 20 秒热重连窗口，超时自动释放全部音视频轨并停用 `powerSaveBlocker`；副屏热缓存缩短至 15 秒且最多缓存 1 块。
- **画质与编码优先级升级**：三端统一支持 H.264 Constrained High（`640c`）优先与网络场景分级码率策略，PC/Android 端同步展示实时码率（`<1000 kbps / Mbps`）、编码 Profile；Android 端视频纹理启用 `FilterQuality.medium`。
- **8ms 指针合并与紧凑输入协议**：Android 端合并 `m:abs` / `m:rel` / `m:whl` 高频指针事件并在点击前先冲刷缓冲；Windows 输入助手与提权服务协商 `compactProto`（`R`/`A`/`W` 单行文本指令）进一步降低高频输入开销。
- **收发双端遥测 AIMD 动态码率自愈**：结合发送端 `qualityLimitationReason`/编码耗时/RTT 与接收端掉帧/冻结/JitterBuffer，拥塞时 4 秒冷却快降至保底码率（CPU 瓶颈自动 60→30fps 降档），链路健康恢复后稳步回升，HUD 与诊断面板实时标记 `ABR`。

### 架构模块化整理与自动化测试
- **三端超长核心文件低风险拆分**：
  - Desktop 主进程：`electron/main.cjs` 拆出 `native-helper.cjs`、`virtual-audio.cjs`、`lan-server.cjs`、`web-client-template.cjs`、`input-router.cjs`；
  - Desktop 渲染进程：采用浏览器原生 ES Module，从 `renderer/host.js` 拆出 `sdp-codec.mjs`、`abr-controller.mjs`、`media-capture.mjs`、`file-transfer.mjs`；
  - Android 远程舞台：`remote_stage_page.dart` 拆出 `stage_video_layer.dart`、`stage_telemetry_hud.dart`、`stage_secure_desktop_banner.dart`、`stage_overlays.dart`，保持 `RepaintBoundary` 与局部刷新隔离。
- **打包与常驻测试体系**：`package.json` 显式纳入 `electron/modules/**/*` 与 `renderer/modules/**/*`，新增 Windows 便携版 `.zip` 打包目标；新增 `test/run-tests.mjs` 覆盖全仓 `.cjs`/`.mjs`/`host.js` 语法检查及 `sdp-codec` / `abr-controller` 单元测试。

## [v0.8.3] - 2026-11-22

### 稳定性修复
- **Electron 退出 `write EPIPE` 崩溃修复**：为 `process.stdout`、`process.stderr` 与原生输入 Helper 的 `stdin`/`stdout`/`stderr` 流统一注册 `error` 事件防线，`sendToHelper()` 补充流可写/未销毁检查与异步错误回调，并在 `will-quit` 时先优雅 `stdin.end()` 后延时兜底结束子进程，彻底消除退出时的 `Uncaught Exception: Error: write EPIPE` 弹窗。

## [v0.8.2] - 2026-11-22

### 安全与稳定性加固
- **Windows 提权服务 Fail-Closed（P0）**：`win-elevated-service.cs` 与 Electron 连接侧在 `pipe.secret` 缺失或长度不足时一律拒绝接入；管道首行认证新增 3 秒超时断连防占坑 DoS；校验接入进程镜像路径；`SupervisorLoop` 新增限频文件日志与错误退避。
- **Windows 输入助手性能与兼容升级（P1）**：`WH_MOUSE_LL` 回调移除同步 stdout 阻塞，改为无锁信号与独立后台线程异步派发，退出时显式卸载钩子；升级 `Per-Monitor DPI Aware v2` 与虚拟桌面 bounds 缓存；通过 `MapVirtualKey` 填充硬件扫描码并校验 `SendInput` 返回值。
- **Android 局域网文件流控与生命周期优化（P1）**：`LanFileService` 改为 `addStream` 背压流式上传/下载，新增 `25s` 空闲超时、`LanFileCancelToken` 取消令牌与显式 `deleteSourceOnFinish` 控制；`RemoteStagePage` 后台释放硬件锁、前台切回主动探活并在超时时自动重连，视频/准星/HUD 包裹 `RepaintBoundary` 隔离重绘。
- **中继服务端生产默认加固（P2）**：`docker-compose.yml` 默认绑定 `127.0.0.1:47820:47820`、启用 `read_only` / `cap_drop: [ALL]` / `no-new-privileges` 与日志轮转；`server.mjs` 在未配置 `RELAY_ACCESS_KEY` 启动时输出安全警告，并自动清理超 75 秒失活的僵尸 WebSocket 连接。

## [v0.8.1] - 2026-11-22

### 安全与稳定性修复
- **内置信令房间注册防伪造**：桌面端 `/ws/signaling` 处理 `host:create` 时校验本机回环地址或主进程随机内部凭证（`localHostToken`），拦截局域网外部客户端伪造房间。
- **局域网文件上传流背压加固**：`/api/lan-files/upload` 增加 `drainPending` 保护的 `req.pause()` / `wsOut.once('drain')` 背压流控。
- **WebRTC 文件接收与断连状态加固**：`incomingFileWriteChain` 补齐异常 `.catch(...)` 恢复兜底；`pc.onconnectionstatechange` 增加 `currentPc` 实例比对及 `disconnected` `2.5s` 宽限自动恢复窗口。
- **macOS 原生 Helper 与打包修复**：`mac-input-helper.swift` 启动关闭 stdout 块缓冲（`setbuf(stdout, nil)`）；Electron Helper `spawn` 绑定 `error` 监听；`package.json` 补充 macOS `extendInfo` 权限声明与 `--publish never`，`release.yml` 补充 `fail-fast: false` 与 `CSC_IDENTITY_AUTO_DISCOVERY: false`。
- **Android 临时媒体流回收**：`webrtc_session_service.dart` 在 `onTrack` 降级创建本地 `MediaStream` 时追踪并在 `_cleanupRtc()` 中显式 `dispose()`。

## [v0.8.0-beta.1] - 2026-11-22

首个面向 GitHub 开源社区的公测基线版本（桌面端 `v0.5.15` · Android 端 `v0.7.5` · 公网中继 `v1.0.0`）。

### 核心功能
- **三链路接入**：内置局域网/手机热点/USB（`47820`）发现与信令服务、Tailscale/ZeroTier 异地组网直连、以及独立零数据库 Docker 公网中继服务（`airdesk-relay-server`）。
- **低延迟视频与渲染**：H.264（`42e01f`）与可选 H.265/HEVC 协商、自适应 `contentHint` 软编探测回退、强制 `playout-delay` RTP 扩展（`min=0, max=0`）、Android 真无边框沉浸横屏与 0%–100% 自适应无裁切填充、串流期间自动抑制 Windows 窗口缩放过渡动画减少残影。
- **操控与文件互传**：直接触控 / 笔记本触控板（含本地即时准星）双模式、外接键鼠 `Pointer Capture` 透传、急停释放全按键、7 天免密设备管理、按需桌面音频同步、双向 WebRTC `file-transfer` 通道（最高 500MB）与局域网 HTTP 快传。

### 安全性与工程化加固
- 补全并审计三端安全边界：中继 `/api/ice` 鉴权、`TRUST_PROXY` 开关、防跨房 PIN 轮换 DoS、本地与公网重连竞态隔离、Electron IPC 严格源校验、局域网文件快传并发/路径/CORS 限制、Windows SYSTEM 服务 `pipe.secret` 与 Console Session 校验。
- 添加 MIT `LICENSE`、`SECURITY.md`、`CONTRIBUTING.md`、结构化 Bug/Feature Issue 模板以及 GitHub Actions CI/Release 流水线。
