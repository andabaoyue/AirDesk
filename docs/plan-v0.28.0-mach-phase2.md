# AirDesk `v0.28.0`（P13：音爆二期底层升级 — 原生抓屏硬编 Sidecar + WebCodecs / Android MediaCodec 插槽）详细执行方案

> **前置基线**：`main` 分支最新提交 `5744b39`（已完成 `v0.27.0` 全平台拓展：Android 平板大屏/分屏/外接键鼠 + macOS Apple Silicon 双模式闭环，5/5 CI 全绿）。  
> **对照总路线图**：[docs/roadmap-v0.25-to-v0.29-plan.md](file:///d:/GAME/desktop/docs/roadmap-v0.25-to-v0.29-plan.md#L105-L120)。  
> **版本定位**：依托 `v0.24.0` 预留的 `engines/mach/` 物理隔离插槽，**在不推倒重写 UI、信令、配对、输入、MCP 与巡航引擎的前提下**，为音爆（Mach）模式引入「Windows 零内核驱动原生抓屏硬编 Sidecar → 既有已鉴权 WebRTC Unordered DataChannel（`mach-video`）→ 桌面 WebCodecs / Android `MediaCodec + SurfaceProducer`」底层媒体管线，冲击 **桌面端真 YUV 4:4:4（零红蓝字彩边）** 与 **`< 10–15ms` 极限玻璃到玻璃延迟**；同时永久保留一期 WebRTC 音爆作为自动无感兜底。

---

## 0. 架构红线与不变量（必须死守的 8 条红线）

1. **巡航引擎（`engines/cruise/`）与既有功能绝对零侵入、零回归**：
   - 严禁修改 [airdesk-desktop-host/renderer/engines/cruise/](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/engines/cruise/cruise-engine.mjs) 与 [airdesk-android/lib/services/engines/cruise_engine.dart](file:///d:/GAME/desktop/airdesk-android/lib/services/engines/cruise_engine.dart) / [cruise_cas_shader.dart](file:///d:/GAME/desktop/airdesk-android/lib/services/engines/cruise_cas_shader.dart) 任何一行代码；
   - 严禁在现有 WebRTC 视频轨引入 `contentHint = 'motion'`（维持 [host.js:1301](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L1301) 与 [mach-engine.mjs:128](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/engines/mach/mach-engine.mjs#L128) 的 Electron 33 MF NVENC 硬编护栏）；
   - 巡航 ↔ 音爆 1 秒热切、动态分辨率匹配（`display:set_mode`）、隐私幕布（`privacy-curtain.cjs`）、MCP `data_only → av` 原地升轨、`k:release_all` 防粘键必须 100% 零回归。
2. **一期 WebRTC 音爆永久保留为自动兜底**：
   - 非 Windows 宿主（macOS / Linux）、Sidecar 二进制缺失、硬件探测无可用硬编、客户端无硬件解码、3 秒首帧超时、运行时 Sidecar 崩溃、解码器异常或持续 PLI 丢包风暴，均必须在 **`< 1s`** 内自动透明回退至一期 WebRTC 音爆管线，绝不黑屏卡死；
   - 双端 HUD 必须显式区分展示 `Mach Native (4:4:4)` / `Mach Native (4:4:4 · 10-bit)` / `Mach Native (4:2:0)` / `Mach WebRTC (4:2:0)` 及具体回退原因。
3. **零内核驱动、零明文裸端口、零外部运行时依赖**：
   - Windows 抓屏严格限定于用户态官方 API（DXGI Desktop Duplication 主路径 + WGC 回退），绝不引入虚拟显卡驱动或内核模块；
   - 视频帧传输复用既有已鉴权、DTLS 加密的 `RTCPeerConnection`（独立 `mach-video` Unordered DataChannel），不另开裸 UDP/TCP 端口，严格保持 `ephemeral` 一次性会话、信任令牌、`RELAY_MAX_BITRATE_KBPS` 与蜂窝/TURN 流量警卫完整生效；
   - Sidecar 采用静态 CRT（`/MT`）单文件可执行体，零 FFmpeg DLL 体积膨胀、零 VC++ Redistributable 依赖。
4. **协议契约与 `verify-contracts.mjs` 静态扫描红线**：
   - 所有新增信令可选字段与 DataChannel 类型必须先登记到 [protocol/airdesk-protocol.v2.json](file:///d:/GAME/desktop/protocol/airdesk-protocol.v2.json) 并通过 [protocol/verify-contracts.mjs](file:///d:/GAME/desktop/protocol/verify-contracts.mjs)；
   - **规避 JS `type: '...'` 扫描陷阱**：[verify-contracts.mjs:89-97](file:///d:/GAME/desktop/protocol/verify-contracts.mjs#L89-L97) 会扫描 `host.js`、`viewer.js`、`viewer-protocol.mjs`、`signaling-client.mjs`、`lan-server.cjs`、`server.mjs` 中的一切 `type: '...'` 字面量。WebCodecs `EncodedVideoChunk` 的 `{ type: 'key' | 'delta' }` **必须隔离在 `renderer/engines/mach/mach-webcodecs-decoder.mjs` 内**（参照 [codec-capability-probe.mjs:4-5](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/engines/cruise/codec-capability-probe.mjs#L4-L5) 先例），严禁写入 `viewer.js` / `host.js`；
   - **规避 Android 冒号字面量扫描陷阱**：[verify-contracts.mjs:178-188](file:///d:/GAME/desktop/protocol/verify-contracts.mjs#L178-L188) 会扫描 [webrtc_session_service.dart](file:///d:/GAME/desktop/airdesk-android/lib/services/webrtc_session_service.dart) 中一切 `'xxx:yyy'` 字符串。该文件内非协议内部状态一律使用下划线（如 `'mach_native'`、`'yuv444'`），严禁出现未登记的冒号字面量；
   - **保持 `client:approved` 的 `protoVersion: 2` 邻近校验**：[verify-contracts.mjs:203-216](file:///d:/GAME/desktop/protocol/verify-contracts.mjs#L203-L216) 要求 `lan-server.cjs` 与 `server.mjs` 中每个 `type: 'client:approved'` 块 400 字符内存在 `protoVersion: 2`。
5. **跨端 UI 门禁红线（[protocol/lint-ui.mjs](file:///d:/GAME/desktop/protocol/lint-ui.mjs)）**：
   - 每个导入 `package:flutter/material.dart` 的 `.dart` 文件（含新建源码与测试文件）上一行**必须**紧贴 `// ignore: deprecated_member_use`（[lint-ui.mjs:110-130](file:///d:/GAME/desktop/protocol/lint-ui.mjs#L110-L130)）；
   - Android UI 文件严禁出现旧冷蓝 Slate 十六进制色值（[lint-ui.mjs:76-84](file:///d:/GAME/desktop/protocol/lint-ui.mjs#L76-L84)），统一使用 `context.adColors`；
   - 桌面端 `index.html` 按钮、卡片标题、Tab 与 Peek Handle 严禁出现 Emoji/Unicode 图标字符（[lint-ui.mjs:39-57](file:///d:/GAME/desktop/protocol/lint-ui.mjs#L39-L57)），统一使用内联 SVG。
6. **最小权限安全边界**：
   - Sidecar 启停与二进制视频管道（Windows Named Pipe + Electron `MessagePortMain`）仅暴露给 Host 主窗口（`validateIpcSender(event, 'host')`，[main.cjs:232-237](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L232-L237)），严禁写入 [preload-viewer.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/preload-viewer.cjs) 独立弹窗桥；
   - Windows Named Pipe 命名携带随机 Token 并限制仅当前登录用户 SID 访问（DACL），防止本机其他低权/跨会话进程窃听桌面帧流。
7. **防孤儿进程与 UAC / 安全桌面护栏**：
   - Sidecar 启动时绑定 Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）并监听父进程句柄，即使 Electron 异常崩溃也能被操作系统瞬时回收；
   - 切入 UAC / 安全桌面时（[native-helper.cjs:284-308](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/native-helper.cjs#L284-L308)），DXGI DD 的 `E_ACCESSDENIED` 视为**预期暂挂**而非致命崩溃，退出安全桌面后自动重建 Duplication 并立刻发 IDR 恢复画面。
8. **诚实能力探测与验证边界（拒绝虚标 4:4:4）**：
   - 绝大多数 Android 手机/平板 SoC 的硬件 `MediaCodec` 解码器仅支持 HEVC/AV1 **4:2:0（8-bit / Main10 10-bit）** 而不支持硬件 HEVC 4:4:4；Android 端默认按真实 `MediaCodecList` 探测结果诚实协商 `Mach Native (4:2:0)`（享受无 GCC 压制 + `KEY_LOW_LATENCY` 低延迟红利），严禁硬发 4:4:4 码流导致花屏或软解掉帧；
   - 所有依赖真机 GPU（NVENC/AMF/QSV）、红蓝小字 4:4:4 肉眼/抓拍验证与 `<10–15ms` 玻璃到玻璃实测的项目，明确列入真机验收矩阵，绝不用 CI 模拟冒充通过。

---

## 1. 源码实查基线与关键约束 / 坑位清单

| 领域 | 真实源码锚点 | 实查现状与关键约束 / 坑位 | `v0.28.0` 精准解法 |
| :--- | :--- | :--- | :--- |
| **双模式插槽与隔离边界** | [engine-contract.mjs:36-42](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/engines/engine-contract.mjs#L36-L42)、[mach-engine.mjs:46-162](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/engines/mach/mach-engine.mjs#L46-L162)、[stream_engine.dart:43-71](file:///d:/GAME/desktop/airdesk-android/lib/services/engines/stream_engine.dart#L43-L71)、[mach_engine.dart:6-129](file:///d:/GAME/desktop/airdesk-android/lib/services/engines/mach_engine.dart#L6-L129) | `engines/mach/` 已独立于 `engines/cruise/`，预留了 `hooks.renderPipeline`（[mach-engine.mjs:78-81](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/engines/mach/mach-engine.mjs#L78-L81)），但当前 Mach 仍完全走 WebRTC `RTCRtpSender`（I420 4:2:0 + GCC）。 | 二期所有新增桌面模块严格收口至 `renderer/engines/mach/`，Android 收口至 `lib/services/engines/mach_*` 与 `MachVideoDecoder.kt`，`engines/cruise/` 零改动。 |
| **桌面 Viewer `<video>` 强绑定坑位** | [viewer.js:1262-1273](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L1262-L1273)、[viewer.js:2353](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L2353)、[viewer.js:3625-3730](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L3625-L3730)、[cas-render-pipeline.mjs:6-7](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/engines/cruise/cas-render-pipeline.mjs#L6-L7) | `#viewerVideo` 同时承担了 Pointer 事件监听、`requestPointerLock`、`getBoundingClientRect()`、缩放模式（`native`/`contain`/`cover`）和 ICE 诊断判活（`viewerVideo.videoWidth === 0`）。若 Mach Native 不走 WebRTC 视频轨，`viewerVideo.videoWidth` 将为 `0`，会导致指针归一化坐标失效且误弹 ICE 故障横幅！ | 复用 CAS 覆盖层模式：新增 `#viewerMachCanvas`（`pointer-events: none`），`#viewerVideo` 保留事件与 Pointer Lock 载体；抽象 `getActiveVideoDimensions()` 与 `hasActiveVideoFrame()` 统一供缩放、坐标映射、ICE 诊断使用。 |
| **桌面 Electron 打包与本机工具链实查** | [package.json:20-23, 45-48](file:///d:/GAME/desktop/airdesk-desktop-host/package.json#L20-L23)、[native-helper.cjs:44-49](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/native-helper.cjs#L44-L49)、[ci.yml:37-56](file:///d:/GAME/desktop/.github/workflows/ci.yml#L37-L56) | `asarUnpack` 已含 `"native/**/*"`，开箱支持解包 `native/airdesk-mach-encoder.exe`；但实查当前本机开发环境变量缺少 `cl`/`cmake`/`msbuild`/`cargo`（仅有 `dotnet`），而 GitHub Actions `windows-latest` 预装完整 VS 2022 MSVC + CMake + Windows SDK。 | C++20/CMake 独立脚本 `scripts/build-mach-encoder.mjs` 由 CI `windows-latest`（及装有 VS Build Tools 的构建机如 `desk-ts`）自动编译；开发态若本地无该 `.exe`，运行时平滑回报 `sidecar_binary_missing` 并自动回退一期 WebRTC，不阻塞本地 `npm test` 与启动。 |
| **隐私幕布与抓屏 API 交互** | [privacy-curtain.cjs:3, 110-112](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/privacy-curtain.cjs#L110-L112) | 隐私幕布通过 `win.setContentProtection(true)`（Win10 2004+ `WDA_EXCLUDEFROMCAPTURE`）实现本机黑屏但远端可见。此外 WGC 在 Win10 2004–21H2 无法隐藏黄色采集边框（`IsBorderRequired=false` 需 Win10 2104+/Win11）。 | 主路径采用 **DXGI Desktop Duplication**（全 Win10/11 零黄框 + 零拷贝 GPU 纹理 + 支持 `WDA_EXCLUDEFROMCAPTURE`），Hybrid/Optimus 双显卡或虚拟屏自动回退 **WGC**（动态检测 `IsBorderRequired`），真机矩阵专项验证隐私幕布可见性。 |
| **主机 PLI 空实现与遥测结构** | [host.js:3466-3468](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L3466-L3468)、[host.js:1620-1690](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L1620-L1690)、[encoder-diagnostics.cjs:9-27](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/encoder-diagnostics.cjs#L9-L27) | `host.js:3466` 收到 `video:pli` 当前仅记录时间戳 `lastPliHandledAt = Date.now()`（因为 Chromium WebRTC 内部自行走 RTCP PLI）。二期正好可直接把既有 `video:pli` 桥接到 Sidecar `request_idr` 命令！ | 零新增协议即可打通 `video:pli → IPC → Sidecar ForceIDR`（带 200ms 节流）；扩展 `diag:tx` 与 `encoder-diagnostics.cjs` 上报 `pipeline` / `chroma` / `bitDepth` / `captureApi` / `fallbackReason`。 |
| **协议静态门禁与中继转发** | [airdesk-protocol.v2.json:6-242](file:///d:/GAME/desktop/protocol/airdesk-protocol.v2.json#L6-L242)、[verify-contracts.mjs:74-216](file:///d:/GAME/desktop/protocol/verify-contracts.mjs#L74-L216)、[server.mjs:82-94](file:///d:/GAME/desktop/airdesk-relay-server/server.mjs#L82-L94)、[lan-server.cjs:391-403](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/lan-server.cjs#L391-L403) | `verify-contracts.mjs` 对 `viewer.js`/`host.js` 严格扫描 `type: '...'`、对 `webrtc_session_service.dart` 严格扫描 `'a:b'`；中继与 LAN 服务器均使用白名单归一化函数（如 `normalizeVideoEncoders` / `normalizeHostPlatform`）。 | 新增 `normalizeHostMachNative` 白名单转发 `hostMachNative`；WebCodecs 隔离进 `engines/mach/` 规避 `type: 'key'` 误报；Android 内部状态用下划线规避冒号误报；所有新增控制消息登记到 `ctrl-reliable`。 |
| **Android 渲染与 `MediaCodec` 探测** | [stage_video_layer.dart:164-205](file:///d:/GAME/desktop/airdesk-android/lib/widgets/stage/stage_video_layer.dart#L164-L205)、[MainActivity.kt:222-264](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt#L222-L264)、[remote_stage_page.dart:233-268](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart#L233-L268)、[build.gradle.kts:24](file:///d:/GAME/desktop/airdesk-android/android/app/build.gradle.kts#L24) | `StageVideoLayer` 已直接渲染 Flutter `Texture(textureId: texId)`，天然契合 Flutter `TextureRegistry.SurfaceProducer`！`minSdk = 24`（Android 7.0+），需按 API 30+ 保护 `MediaFormat.KEY_LOW_LATENCY` / `FEATURE_LowLatency`；`MainActivity.kt` 已有 `MediaCodecList` 扫描但尚未探测 `Main10` / `LowLatency`。 | 新增 `MachVideoDecoder.kt` 使用 `SurfaceProducer` + 异步 `MediaCodec` + `BasicMessageChannel(BinaryCodec)` 零 Map 装箱喂帧；在 `onSurfaceCleanup` / `onPause` / `onDestroy` 严密释放 Surface 并在恢复时触发 PLI。 |

---

## 2. 六大核心架构决策结论

### 决策 1｜Windows 原生抓屏硬编 Sidecar 选型、架构与 CI 闭环

#### 1.1 语言与工具链对比决策
| 维度 | **C++20 + CMake + MSVC（选定）** | Rust (`windows` crate) | 打包 FFmpeg (`ffmpeg.exe`/DLL) | C# `.NET 4.x csc.exe` |
| :--- | :---: | :---: | :---: | :---: |
| D3D11 / DXGI DD / WGC / HLSL / NVENC 原生零拷贝 | **最优**（直调 COM/C++ WinRT/C ABI） | 良好（NVENC 仍需手写 C FFI） | 管道多一次封装、延迟略高 | 极差（大量脆弱 P/Invoke + GC 抖动） |
| 产物体积（`/MT` 静态链接） | **`~0.4 – 0.9 MB` 单文件** | `~2.5 – 5 MB` | `30 – 80 MB`（严重膨胀安装包） | `< 0.2 MB` |
| `windows-latest` CI 冷构建时间 | **`~15 – 30 秒`**（VS 2022 预装，零外网 crate 拉取） | `2 – 4 分钟`（依赖 crates.io） | 需拉预编译包 + LGPL/GPL 合规负担 | `~3 秒` |
| 运行时外部依赖 | **零**（仅调用系统 DLL + 动态 `LoadLibrary` 显卡驱动） | 零 | 多个 DLL | 依赖系统 .NET |

> **选型结论**：采用 **C++20 + CMake + MSVC（静态 `/MT`）** 构建轻量独立进程 `airdesk-desktop-host/native/airdesk-mach-encoder.exe`，放置在 `native/` 目录下直接复用 [package.json:45-48](file:///d:/GAME/desktop/airdesk-desktop-host/package.json#L45-L48) 的 `asarUnpack: ["bin/**/*", "native/**/*"]` 与 [native-helper.cjs:44-49](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/native-helper.cjs#L44-L49) 的 `resolveNativeAssetPath` 解包机制。

#### 1.2 抓屏与硬件编码分层管线（零内核驱动、全 GPU 零拷贝）
```mermaid
flowchart LR
    A["Windows 显示器输出"] --> B{"抓屏层"}
    B -->|主路径: 全Win10/11零黄框| C["DXGI Desktop Duplication<br/>ID3D11Texture2D BGRA"]
    B -->|回退: Hybrid双卡/虚拟屏| D["Windows.Graphics.Capture<br/>WGC + IsBorderRequired=false"]
    C --> E["D3D11 HLSL Compute Shader<br/>精准 BT.709 CSC"]
    D --> E
    E -->|YUV444P8 / YUV444P10| F["Tier 1: NVENC 动态加载<br/>nvEncodeAPI64.dll<br/>HEVC / AV1 4:4:4 & 10-bit"]
    E -->|NV12 / P010| G["Tier 2: Windows MF HW MFT<br/>NVENC / AMD AMF / Intel QSV<br/>HEVC / H.264 / AV1 4:2:0 LowDelay"]
    F --> H["Annex-B / OBU 帧流<br/>+ 帧头元数据"]
    G --> H
    H -->|Windows Named Pipe 鉴权| I["Electron Main<br/>mach-native-manager.cjs"]
    I -->|MessagePortMain 零JSON| J["Host Renderer<br/>mach-video DataChannel"]
```

* **抓屏选型细节**：
  1. **主路径 DXGI Desktop Duplication（`IDXGIOutput1::DuplicateOutput`）**：按 Electron 传入的显示器坐标/名称遍历 `IDXGIFactory1::EnumAdapters1 → EnumOutputs` 绑定到拥有该显示器的真实 GPU Adapter；全版本 Win10/11 无黄色边框、支持 `WDA_EXCLUDEFROMCAPTURE` 隐私幕布、支持 `DirtyRects` 静帧感知；
  2. **自动回退 WGC（`IGraphicsCaptureItemInterop::CreateForMonitor`）**：当双显卡笔记本（Optimus/Hybrid）或虚拟显示器导致 `DuplicateOutput` 返回 `DXGI_ERROR_UNSUPPORTED` 时自动切 WGC，仅在系统支持 `IsBorderRequired` 属性时静默关闭黄框；若无法去黄框或初始化失败，回退一期 WebRTC。
* **色彩空间转换（GPU Compute Shader）**：
  * 抓屏输出为 `DXGI_FORMAT_B8G8R8A8_UNORM`（或 HDR `R16G16B16A16_FLOAT` / `R10G10B10A2_UNORM`），由内嵌 HLSL Compute Shader 在 GPU 上单次零拷贝转换为：
    * `YUV444P8` / `YUV444P10`（BT.709 Full/Limited，零色度下采样，保证 9pt 红底蓝字/蓝底红字锐利无彩边）；
    * `NV12` / `P010`（4:2:0 8-bit/10-bit，面向 AMD/Intel MF MFT 与不支持 4:4:4 的 Android 设备）。
* **硬件编码分层探测（`--probe` 模式）**：
  * **Tier 1（NVENC）**：动态 `LoadLibraryW(L"nvEncodeAPI64.dll")`，内嵌官方 MIT 授权的精简 `nvEncodeAPI` ABI 头文件，零 CUDA SDK 依赖；启动 `--probe` 时调用 `NvEncGetEncodeCaps` 显式探测 `NV_ENC_CAPS_SUPPORT_YUV444_ENCODE`、`NV_ENC_CAPS_SUPPORT_10BIT_ENCODE` 与 `HEVC` / `AV1` / `H.264` GUID；配置 `NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY`、`frameIntervalP = 1`（零 B 帧）、`enableIntraRefresh` 或按需 `NV_ENC_PIC_FLAG_FORCEIDR` + `repeatSPSPPS = 1`。
  * **Tier 2（Media Foundation Hardware MFT — 覆盖 AMD AMF / Intel QSV / 老卡兜底）**：使用 `MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER)` + `IMFDXGIDeviceManager` 直传 D3D11 纹理，强制设置 `CODECAPI_AVLowLatencyMode = TRUE`、`CODECAPI_AVEncMPVDefaultBPictureCount = 0`、`CODECAPI_AVEncCommonRateControlMode = LowDelayVBR`、`CODECAPI_AVEncVideoForceKeyFrame`。
  * 若两者均未发现可用硬件编码器（例如纯软件环境 / 无 GPU CI Runner），`--probe` 诚实返回 `supported: false`，Host 永不启动软编，直接走一期 WebRTC。
* **进程通信与生命周期自愈（`electron/modules/mach-native-manager.cjs`）**：
  * **控制面（`stdin`/`stdout` NDJSON）**：沿用 [native-helper.cjs:372-385](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/native-helper.cjs#L372-L385) 成熟模式，支持 `start` / `stop` / `reconfigure`（动态调码率、帧率） / `request_idr` / `switch_display` 与 `ready` / `stats` / `paused_secure_desktop` / `error` 事件；
  * **数据面（Windows Named Pipe + `MessagePortMain`）**：主进程创建每会话一次性 Named Pipe `\\.\pipe\AirDeskMachVideo-<pid>-<16hex>`（首包校验 32 字节随机 `pipeSecret`），接收 Sidecar 写入的 `[uint32 frameLen][24B AMF1-meta][Annex-B NAL]` 二进制帧，直接经 `MessageChannelMain` 的 `MessagePortMain` 投递到 Host 渲染进程（绕过 `ipcMain` 字符串/事件派发与 JSON 序列化，120fps / 80Mbps 下主进程转发开销 `< 0.5ms`）；
  * **防孤儿与自愈**：Sidecar 内置 Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）+ 父进程句柄监听；主进程在 `will-quit`（[main.cjs:1097](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L1097)）、`set-session-active(false | data_only)`（[main.cjs:1487](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L1487)）、`triggerEmergencyStop`（[main.cjs:591](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L591)）均强制停止 Sidecar；运行时若 Sidecar 非预期退出（且非安全桌面/分辨率切换瞬态），熔断器立刻向渲染进程发 `sidecar_crashed` 触发自动回退一期 WebRTC。

---

### 决策 2｜传输通道与安全鉴权复用（不另起明文裸端口）

#### 2.1 通道选型：复用已鉴权 `RTCPeerConnection` 的 `mach-video` Unordered DataChannel
* **核心方案**：在现有已通过配对码 / 信任令牌 / 无人值守 scrypt 密码 / `ephemeral` 鉴权的 `RTCPeerConnection` 上，由控制端在音爆模式（且 `mediaMode !== 'data_only'`）时额外创建一条二进制 DataChannel：
  * Label：`mach-video`
  * 参数：`{ ordered: false, maxRetransmits: 0 }`（PR-SCTP 非可靠无序模式，彻底消除队头阻塞）
  * `binaryType = 'arraybuffer'`
* **为什么优先于“另起加密直连 UDP/QUIC 端口”**：
  1. **零新增安全面与零端口暴露**：直接继承 DTLS 1.2/1.3 端到端加密、ICE 穿透、Tailscale/Fake-IP 候选过滤（`shouldDropIceCandidate`）、USB `adb reverse` 与 TURN 中继回退；
  2. **既有业务护栏 100% 自动生效**：`ephemeral` 会话策略、信任令牌吊销、[airdesk-relay-server/server.mjs:351](file:///d:/GAME/desktop/airdesk-relay-server/server.mjs#L351) 的 `RELAY_MAX_BITRATE_KBPS` 硬封顶、以及 [viewer.js:524](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L524) / [webrtc_session_service.dart:299](file:///d:/GAME/desktop/airdesk-android/lib/services/webrtc_session_service.dart#L299) 的蜂窝/TURN 流量警卫无需重写；
  3. **音画天然解耦**：桌面音频继续走既有 `audioTransceiver`（Opus），与 `mach-video` 完全解耦，零音频回归；
  4. **面向未来可扩展**：发送/接收端封装为统一 `MachTransport` 接口（`engines/mach/mach-transport.mjs`），若未来真机压测在 100Mbps+ 发现 dcSCTP 拥塞窗口瓶颈，可在不改动抓屏、编码、分片与解码的前提下热插拔 Phase 2b 加密直连通道。

#### 2.2 AMF1 二进制分片协议（24 字节定长小端头 + ≤ 16,000B 载荷）
遵循 Chromium / `libwebrtc` 跨端 SCTP 16 KB 安全互操作上限（对齐 [file-transfer.mjs:1](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/file-transfer.mjs#L1) `FILE_CHUNK_BYTES = 16384`）：

| 偏移 | 长度 | 类型 | 字段说明 |
| :---: | :---: | :---: | :--- |
| `0` | `2` | `uint8[2]` | 魔数 `0x41, 0x4D` (`"AM"`) |
| `2` | `1` | `uint8` | 协议版本 `0x01`（AMF1） |
| `3` | `1` | `uint8` | `flags` 位掩码：`bit0=KEYFRAME`、`bit1=HAS_CONFIG(VPS/SPS/PPS)`、`bit2=CHROMA_444`、`bit3=BITDEPTH_10`、`bit4=FULL_RANGE`、`bit5..7=codecId (0:H264, 1:HEVC, 2:AV1)` |
| `4` | `4` | `uint32` | `frameId`（单调递增帧号） |
| `8` | `2` | `uint16` | `fragIndex`（`0 .. fragCount - 1`） |
| `10` | `2` | `uint16` | `fragCount`（`1 .. 512`，单帧上限 ~8MB） |
| `12` | `8` | `uint64` | `ptsUs`（单调递增微秒时间戳） |
| `20` | `2` | `uint16` | `width`（编码物理宽度，偶数对齐） |
| `22` | `2` | `uint16` | `height`（编码物理高度，偶数对齐） |
| `24` | `N` | `bytes` | 载荷分片（`1 <= N <= 16000`，Annex-B NAL / AV1 OBU） |

#### 2.3 背压控制、丢帧策略与 PLI 快速恢复
* **发送端背压（Host `engines/mach/mach-host-pipeline.mjs`）**：
  * 发帧前检查 `machVideoDc.bufferedAmount`：
    * `> 512 KB` 且当前为 **P 帧（delta）**：整帧静默丢弃（绝不发残帧）并置 `needIdrAfterDrain = true`；
    * `> 1.5 MB`：触发 Sidecar 动态降码率（`-20%`，不低于 `minBitrateKbps`），待 `bufferedAmount < 256 KB` 后立即向 Sidecar 发送 `request_idr` 恢复完整参考链；
    * **IDR 关键帧** 享有更高缓冲宽限（`2.0 MB`），避免恢复帧被自身背压误杀。
* **接收端重组与 PLI（Desktop `mach-reassembler.mjs` & Android `mach_packet.dart`）**：
  * 固定 4 槽位滑动重组表，单帧超 **60ms** 未凑齐即淘汰；
  * 一旦检测 `frameId` 跳跃、分片超时、或较新帧已凑齐而旧帧残缺：立刻丢弃不完整帧、置 `awaitingKeyframe = true`（跳过后续所有 P 帧避免花屏马赛克），并通过 `ctrl-reliable` 发送既有 `{ t: 'video:pli', reason: 'mach_loss', lastFrameId }`（250ms 节流）；
  * **丢包熔断回退**：若 10 秒内触发 `>= 6` 次 PLI 或连续 3 秒无完整可解帧，自动下发 `mach:fallback` 切回一期 WebRTC 音爆（借助 `libwebrtc` NACK/FEC 在恶劣 Wi-Fi/TURN 下保底流畅）。

---

### 决策 3｜双端低延迟硬件解码渲染管线

#### 3.1 桌面 Viewer（Electron 33 / Chromium 130 WebCodecs + `<canvas>`）
* **独立隔离模块**（位于 `airdesk-desktop-host/renderer/engines/mach/`，彻底避开 `verify-contracts.mjs` 对 `viewer.js` 的 `type:` 扫描）：
  1. `mach-capability-probe.mjs`：通过 `VideoDecoder.isConfigSupported({ codec, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true })` 按优先级探测：
     * HEVC 4:4:4 10-bit（`hev1.4.10.L150.90`） / HEVC 4:4:4 8-bit（`hev1.4.10.L150.B0`）
     * HEVC 4:2:0 10-bit（`hvc1.2.4.L150.B0`） / HEVC 4:2:0 8-bit（`hvc1.1.6.L150.B0`）
     * AV1 4:4:4（`av01.2.08M.08`） / AV1 4:2:0（`av01.0.08M.08`）
     * H.264 High 4:4:4（`avc1.F40033`） / H.264 High 4:2:0（`avc1.640033`）
  2. `mach-webcodecs-decoder.mjs`：
     * 解码配置：`hardwareAcceleration: 'prefer-hardware'`、`optimizeForLatency: true`，支持运行时 `width/height/codec/chroma` 变更自动 `reset() + configure()`；
     * 渲染输出：挂载到 `#viewerMachCanvas`（位于 [index.html:1260-1265](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L1260-L1265) `#viewerVideoWrap` 内，`pointer-events: none`），优先使用 `canvas.getContext('2d', { alpha: false, desynchronized: true })` 执行 GPU 纹理直拷 `ctx.drawImage(frame, 0, 0)`，并在 `finally` 中立刻 `frame.close()` 杜绝显存泄漏；
     * 零堆积策略：若 `decoder.decodeQueueSize > 2`，跳过未投喂的过期 P 帧并触发 PLI；若回调速率快于显示刷新，仅保留最新 `VideoFrame` 绘制并立即关闭被覆盖的旧帧；
     * 运行时硬解自检：若连续 3 秒平均 `decodeMs > 12ms`（疑似 4:4:4 落入软解），先自动降档请求 Host 切换 `4:2:0`，若仍异常或触发 `VideoDecoder.error`，立即无缝回退一期 WebRTC 音爆。
* **`viewer.js` 布局与指针事件无缝复用（解决实查坑位）**：
  * 新增 `getActiveVideoDimensions()`（Mach Native 活跃时返回当前解码帧宽高，否则返回 `viewerVideo.videoWidth/videoHeight`）和 `hasActiveVideoFrame()`；
  * `applyViewerScaleMode()`（[viewer.js:1262-1273](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L1262-L1273)）同步计算 `#viewerMachCanvas` 的 CSS 位置与像素 Backing Size（`contain` / `cover` / `native` 1:1 物理像素零缩放模糊），同时 `#viewerVideo` 保持透明事件捕获层与 `pointerLockElement`，100% 保留绝对/相对鼠标、滚轮、光标样式与 Pointer Lock 逻辑。

#### 3.2 Android 端（Kotlin `MediaCodec` + Flutter `SurfaceProducer`）
* **真实硬件能力探测升级（[MainActivity.kt:222-264](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt#L222-L264)）**：
  * 在保留原有 5 个字段（`hevcHw`、`av1Hw`、`h264Hw`、`maxFps`、`maxBitrateKbps`）完全兼容的基础上，新增：
    * `hevcMain10Hw`（检查 `CodecProfileLevel.HEVCProfileMain10`）
    * `av1Main10Hw`（API 29+ 检查 `AV1ProfileMain10`）
    * `lowLatencyHw`（API 30+ 检查 `CodecCapabilities.FEATURE_LowLatency`）
    * `hevc444Hw`（默认 `false`，仅当硬件解码器明确宣告 4:4:4 Profile 时才为 `true`，诚实防止移动端花屏）
* **零拷贝硬件解码器（新建 `MachVideoDecoder.kt`）**：
  * 通过 `flutterEngine.renderer.createSurfaceProducer()` 获取零拷贝 GPU `Surface` 与 `textureId`，直接渲染至现有 [stage_video_layer.dart:191-194](file:///d:/GAME/desktop/airdesk-android/lib/widgets/stage/stage_video_layer.dart#L191-L194) 的 `Texture(textureId: ...)`（兼容 Impeller Vulkan / OpenGLES，同时自动继承缩放、竖屏软键盘避让与触控板虚拟光标叠加）；
  * 在专用高优先级 `HandlerThread("AirDeskMachDecoder")` 上以**异步回调模式**运行硬件 `MediaCodec`：
    * 配置低延迟参数：`KEY_LOW_LATENCY = 1`（API 30+）、`KEY_PRIORITY = 0`、尝试厂商扩展键（`vendor.qti-ext-dec-low-latency.enable = 1`、`vendor.rtc-ext-dec-low-latency.enable = 1`、`vendor.low-latency.enable = 1`，安全 `try/catch`）；
    * 输出队列只保留最新一帧：`releaseOutputBuffer(index, render = true)` 即时上屏，若存在积压直接丢弃旧帧（`render = false`）；
  * **高吞吐低拷贝喂帧通道**：Dart 侧 `MachFrameReassembler` 在完成 16KB 分片重组后（仅 60–120 帧/秒，而非 600+ 碎包/秒），通过专用 `BasicMessageChannel("dev.airdesk.app/mach_video_frames", BinaryCodec.INSTANCE)` 将 `[16B 帧头 + Annex-B 裸流]` 的 `ByteBuffer` 直接送入 Kotlin `MediaCodec`（零 JSON/Map 装箱，单帧跨 JNI 耗时 `< 0.4ms`）；
  * **严格生命周期防崩溃策略**：
    * 注册 `SurfaceProducer.Callback`：`onSurfaceCleanup()` 触发时立即 `stop/release` `MediaCodec`（绝不向已销毁 Surface 提交输出缓冲）；`onSurfaceAvailable()` 恢复时重建解码器并通知 Dart 发送 `video:pli` 秒出新画面；
    * [remote_stage_page.dart:233-268](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart#L233-L268) 在 `paused`/`hidden` 时暂停/清空缓冲，在 `resumed` 时恢复并发 PLI；分屏尺寸变化或横竖屏旋转时自动同步 `surfaceProducer.setSize(w, h)`；[MainActivity.kt:1253](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt#L1253) `onDestroy` 彻底释放解码器与 `SurfaceProducer`。

---

### 决策 4｜一期 WebRTC 音爆与巡航零回归 + 双轨无感切换机制

1. **零双采双编的按需兜底切换**：
   * 协商结果 `machNativeEligible == true` 时：Client 创建 `RTCPeerConnection`（保留 `audio` 收轨、`ctrl-reliable`、`input-unreliable`、`file-transfer`、`agent-rpc` 与 `mach-video` DataChannel，并将 `video` Transceiver 保持 `recvonly` 但 Host **不启动** Chromium `desktopCapturer` 抓屏，零双重 GPU 消耗）；
   * 一旦触发任意回退条件（Sidecar 启动/运行故障、3s 无首帧、解码器异常、PLI 风暴或用户手切兼容模式）：
     1. Host 立即停掉 Sidecar，发送 `{ t: 'mach:fallback', reason }`；
     2. Host 走既有 [media-capture.mjs:372](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/media-capture.mjs#L372) `ensureLocalCaptureReady()` 启动一期抓屏，并在同一 `RTCPeerConnection` 上复用既有 [host.js:2815](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L2815) `handleMediaUpgradeOffer` 原地挂接视频轨（`renegotiate: true`）；
     3. 控制端隐藏 `#viewerMachCanvas` / 释放 Android `machTextureId`，切回 `#viewerVideo` / `RTCVideoRenderer`，输入、音频、认证会话全程不断线！
2. **动态分辨率切换与热切联动**：
   * `session:engine_switch`（[host.js:2615-2656](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L2615-L2656)）保持切换前先执行 `k:release_all` 防粘键，切向 Cruise 时先彻底停止 Sidecar 再拉起 Cruise 采集，切向 Mach 时先 `mediaCapture.releaseLocalCaptureMedia()` 释放显存再启动 Sidecar；
   * `display:set_mode` 变更分辨率/刷新率时，Sidecar 捕获 `DXGI_ERROR_ACCESS_LOST` 后自动按新分辨率重建 Duplication 与编码器并吐出带新 `width/height` 的 IDR 帧，双端解码器无断流自动重构；
   * MCP `data_only` 会话永不启动 Sidecar，`data_only → av` 升轨保持既有 `handleMediaUpgradeOffer` 稳定链路，绝不中断 `agent-rpc`。
3. **HUD 清晰标识**：
   * 桌面 Viewer（[index.html:951-957](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L951-L957)）与 Android（[stage_telemetry_hud.dart:63-222](file:///d:/GAME/desktop/airdesk-android/lib/widgets/stage/stage_telemetry_hud.dart#L63-L222)）新增管线徽章：
     * `Mach Native (4:4:4 · 10-bit)` / `Mach Native (4:4:4)`
     * `Mach Native (4:2:0 · 10-bit)` / `Mach Native (4:2:0)`
     * `Mach WebRTC (4:2:0)` + 简短回退原因标签（如 `兼容模式` / `无 4:4:4 硬解` / `Sidecar 未就绪` / `弱网保护回退`）。

---

### 决策 5｜协议与门禁精确变更契约

#### 5.1 [protocol/airdesk-protocol.v2.json](file:///d:/GAME/desktop/protocol/airdesk-protocol.v2.json) 扩展清单
1. **Signaling `optionalFields` 新增 `"hostMachNative"`**（用于 `host:create`、`host:update_config`、`host:approval_decision`、`client:approved`、`session:engine_ready`、`host:token_verified`、`host:password_verified`）：
   ```json
   "hostMachNative": {
     "supported": true,
     "vendor": "nvidia",
     "captureApis": ["dxgi_dd", "wgc"],
     "hevc444": true,
     "hevc10": true,
     "hevc420": true,
     "av1444": false,
     "av1420": false,
     "h264444": false,
     "h264420": true,
     "maxFps": 120
   }
   ```
   > `airdesk-relay-server/server.mjs` 与 `lan-server.cjs` 均新增严格白名单函数 `normalizeHostMachNative(raw)`，旧主机省略时完全透明兼容。
2. **DataChannel `ctrl-reliable` 新增 4 个控制消息类型**（连同既有 `video:pli`、`diag:tx`、`diag:rx`）：
   * `"mach:hello"`（Client → Host）：上报客户端原生解码能力（`webcodecs` / `android_mediacodec`、`hevc444`、`hevc10`、`hevc420`、`av1444`、`av1420`、`h264420`、`lowLatency`）及偏好（`pipelinePref: 'auto' | 'webrtc_only'`、`chromaPref: 'auto' | '444' | '420'`）；
   * `"mach:config"`（Host → Client）：主机协商裁决结果（`accepted: boolean`、`pipeline: 'mach_native' | 'mach_webrtc'`、`codec: 'hevc' | 'av1' | 'h264'`、`chroma: '444' | '420'`、`bitDepth: 8 | 10`、`captureApi: 'dxgi_dd' | 'wgc'`、`width`、`height`、`fps`、`bitrateKbps`、`fallbackReason`）；
   * `"mach:state"`（Host → Client）：运行态变更通知（`active`、`pausedReason: 'secure_desktop' | 'display_mode_change' | ''`、`reconfigured`）；
   * `"mach:fallback"`（双向）：显式触发/确认回退一期 WebRTC 音爆（`reason`、`fromPipeline`、`toPipeline: 'mach_webrtc'`）。
3. **DataChannel 登记 `"mach-video"`**（二进制 AMF1 通道，在 `protocol/airdesk-protocol.v2.json` 记录契约并在 `clientCapabilities` 为 `desktopHost`/`desktopViewer`/`android` 新增 `"machPhase2Native": "supported"`，`webPwa` 为 `"na"`）。

---

## 3. 分批实施蓝图（Batch 0 → Batch 4）

> 每批均可**独立编译、独立跑全量自动化门禁、独立回滚**，严禁跨批耦合半成品。

### Batch 0｜协议契约、能力协商算法、AMF1 分片重组与中继/LAN 透传

#### 目标
打通全栈协议契约与纯函数核心算法（零媒体路径侵入），让后续 Windows Sidecar、桌面 Viewer、Android 三端共享同一套精确的二进制封包与协商决策模型。

#### 精确新建 / 改动文件清单（10 个）
1. [protocol/airdesk-protocol.v2.json](file:///d:/GAME/desktop/protocol/airdesk-protocol.v2.json)：登记 `hostMachNative` 可选字段、`ctrl-reliable` 的 `mach:hello` / `mach:config` / `mach:state` / `mach:fallback`、`mach-video` 通道与 `machPhase2Native` 能力矩阵。
2. [airdesk-relay-server/server.mjs](file:///d:/GAME/desktop/airdesk-relay-server/server.mjs)：新增 `normalizeHostMachNative(raw)`，在 `host:create`、`host:update_config`、`host:approval_decision`、`host:token_verified`、`host:password_verified`、`session:engine_ready` 及全部 `client:approved` 块透传 `hostMachNative`（确保不破坏 `protoVersion: 2` 邻近校验）。
3. [airdesk-desktop-host/electron/modules/lan-server.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/lan-server.cjs)：同步 `normalizeHostMachNative(raw)` 并在房间创建、配置更新、审批、令牌重连与 `session:engine_ready` 透传。
4. **新建** `airdesk-desktop-host/renderer/engines/mach/mach-packet.mjs`：AMF1 24 字节头编解码、16,000B 分片器、4 槽滑动重组器（丢包/乱序/超时淘汰 + `awaitingKeyframe` + PLI 节流 + 10s/6次 PLI 熔断检测）。
5. **新建** `airdesk-desktop-host/renderer/engines/mach/mach-negotiator.mjs`：双端能力交集裁决纯函数 `negotiateMachPipeline({ hostCaps, clientCaps, machPrefs, routeIsRelay, relayMaxBitrateKbps })`，按 `HEVC 4:4:4 10-bit → HEVC 4:4:4 8-bit → AV1 4:4:4 → HEVC 4:2:0 10-bit → HEVC 4:2:0 8-bit → H.264 4:2:0 → mach_webrtc` 严格降级并产出精确 `fallbackReason`。
6. **新建** `airdesk-android/lib/services/engines/mach_packet.dart`：AMF1 协议 Dart 端对称实现（解包、4 槽滑动重组、丢包 PLI 节流、产出给 Kotlin `BinaryCodec` 的 16B 帧头+Annex-B 载荷）。
7. [airdesk-desktop-host/renderer/modules/viewer-protocol.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/viewer-protocol.mjs)：`VIEWER_DC_LABELS` 新增 `machVideo: 'mach-video'`（[viewer-protocol.mjs:291-296](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/viewer-protocol.mjs#L291-L296)）。
8. [airdesk-relay-server/test/smoke.mjs](file:///d:/GAME/desktop/airdesk-relay-server/test/smoke.mjs)：新增 **Check 21**（验证 `hostMachNative` 合法透传、恶意字段清洗、旧主机省略零回归）。
9. [airdesk-desktop-host/test/run-tests.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/test/run-tests.mjs)：新增 `runV028MachPacketAndNegotiatorTests()`（覆盖 AMF1 大帧分片/乱序重组/丢片触发 PLI/PLI 风暴熔断、能力协商全矩阵、LAN Server `hostMachNative` 透传）。
10. **新建** `airdesk-android/test/v028_mach_packet_test.dart`：验证 Dart 端 AMF1 跨端字节级一致性（与 JS 端相同测试向量）、丢包 PLI 节流与异常包防御。

#### Batch 0 自动化门禁
```powershell
node protocol/verify-contracts.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node protocol/lint-ui.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node airdesk-relay-server/test/smoke.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node airdesk-desktop-host/test/run-tests.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```
（及 Android `flutter analyze && flutter test`）

---

### Batch 1｜Windows 原生抓屏硬编 Sidecar（C++20）与主进程/Host 管线接入

#### 目标
实现零内核驱动 Windows 原生采集硬编 Sidecar 与 Electron 主进程托管模块，完成 CI 自动编译验证与 Host 侧 `mach-video` 发送/背压/PLI/自动回退闭环。

#### 精确新建 / 改动文件清单（14 个）
1. **新建** `airdesk-desktop-host/native/mach-encoder/CMakeLists.txt`：C++20、MSVC `/MT` 静态运行时、链接 `d3d11.lib`、`dxgi.lib`、`d3dcompiler.lib`、`mfplat.lib`、`mfuuid.lib`、`windowsapp.lib`、输出 `airdesk-mach-encoder.exe`。
2. **新建** `airdesk-desktop-host/native/mach-encoder/third_party/nvEncodeAPI_min.h`：精简 MIT 官方 NVENC v12.x C ABI 头文件（含 LICENSE 声明，零二进制/SDK 依赖）。
3. **新建** `airdesk-desktop-host/native/mach-encoder/src/` 核心源码：
   * `main.cpp`：命令行参数（`--probe`、`--self-test`、`--pipe <name> --parent-pid <pid>`）、Job Object 防孤儿、NDJSON 控制循环；
   * `capture_dxgi.cpp`：DXGI 1.2 `IDXGIOutputDuplication` 按显示器匹配、热插拔/分辨率变更 `DXGI_ERROR_ACCESS_LOST` 自动重建、安全桌面 `E_ACCESSDENIED` 优雅暂挂；
   * `capture_wgc.cpp`：WinRT `Windows.Graphics.Capture` 回退采集与 `IsBorderRequired(false)` 动态检测；
   * `csc_d3d11.cpp`：内嵌 HLSL Compute Shader（`BGRA → YUV444P8 / YUV444P10 / NV12 / P010` BT.709 精准转换）；
   * `encoder_nvenc.cpp`：动态 `LoadLibraryW("nvEncodeAPI64.dll")` 能力探测、HEVC/AV1/H.264 4:4:4 & 10-bit 超低延迟编码、动态调码率与 `ForceIDR`；
   * `encoder_mf.cpp`：Media Foundation Hardware MFT（AMD AMF / Intel QSV / 通用 4:2:0 兜底）D3D11 零拷贝低延迟编码与 `ForceKeyFrame`；
   * `pipe_transport.cpp`：Windows Named Pipe 客户端首包 Token 鉴权与二进制帧写入。
4. **新建** `airdesk-desktop-host/scripts/build-mach-encoder.mjs`：定位 VS2022/CMake（支持 `vswhere.exe`），编译 Release 版 `airdesk-mach-encoder.exe` 并拷贝到 `native/airdesk-mach-encoder.exe`（本地无 MSVC 时提供清晰安装提示与非破坏退出选项，CI 强制严格模式 `--strict` 失败即报错）。
5. **新建** `airdesk-desktop-host/electron/modules/mach-native-manager.cjs`：管理 Sidecar 启动/停止/探针缓存、鉴权 Named Pipe 服务器、`MessagePortMain` 桥接、背压统计、崩溃熔断与安全桌面暂挂事件。
6. **新建** `airdesk-desktop-host/renderer/engines/mach/mach-host-pipeline.mjs`：Host 渲染侧协调器——接收 `MessagePort` 二进制帧、执行 `mach-video` DataChannel 发送前背压判定（512KB 丢 P 帧 / 1.5MB 降码率 + IDR）、响应 `video:pli → request_idr`、管理降级回退到一期 WebRTC。
7. [airdesk-desktop-host/electron/main.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs)：实例化 `machNativeManager`；新增 5 个 Host 专属 IPC（`airdesk:mach-native-probe`、`airdesk:mach-native-start`、`airdesk:mach-native-stop`、`airdesk:mach-native-reconfigure`、`airdesk:mach-native-idr` + `MessagePortMain` 下发，全部经 `validateIpcSender(event, 'host')` 校验）；在 `will-quit`（[main.cjs:1097](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L1097)）、`set-session-active`（[main.cjs:1487](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L1487)）、`triggerEmergencyStop`（[main.cjs:591](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L591)）与 `onSecureDesktop`（[main.cjs:255](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L255)）接入生命周期钩子。
8. [airdesk-desktop-host/electron/preload.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/preload.cjs)：向 Host 渲染进程暴露上述 5 个只读/控制接口及 `onMachVideoFrame`（基于 `MessagePort`）；**严禁改动** [preload-viewer.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/preload-viewer.cjs)。
9. [airdesk-desktop-host/renderer/host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js)：启动时异步缓存 `cachedHostMachNative` 并在 `host:create` / `host:approval_decision` / `session:engine_ready` 附带；`pc.ondatachannel` 接管 `mach-video`；处理 `mach:hello` / `mach:fallback` / `video:pli`；Mach Native 启动前跳过 Chromium `desktopCapturer` 避免双采双编，回退时无缝拉起一期 WebRTC 音爆。
10. [airdesk-desktop-host/package.json](file:///d:/GAME/desktop/airdesk-desktop-host/package.json)：新增 `"prebuild:mach-win": "node scripts/build-mach-encoder.mjs --strict"` 并在 `build:win` 前自动执行。
11. [.github/workflows/ci.yml](file:///d:/GAME/desktop/.github/workflows/ci.yml) & [.github/workflows/release.yml](file:///d:/GAME/desktop/.github/workflows/release.yml)：在 `windows-latest` 步骤新增 `npm run prebuild:mach-win` + `native\airdesk-mach-encoder.exe --self-test` + `native\airdesk-mach-encoder.exe --probe`（CI 无硬卡时 `--probe` 必须正常退出码 `0` 并输出 `supported: false` JSON）。
12. [airdesk-desktop-host/test/run-tests.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/test/run-tests.mjs)：新增 `runV028MachNativeManagerTests()`（用 mock Sidecar 进程测试 Named Pipe 鉴权拒绝非法 Token、正常帧转发、背压丢 P 帧、异常退出触发 `sidecar_crashed` 自动回退、无二进制时平滑降级）。

---

### Batch 2｜桌面 Viewer WebCodecs 硬件解码与 `<canvas>` 零拷贝渲染管线

#### 目标
在桌面控制端（Windows / macOS Electron Viewer）通过 `engines/mach/` 插槽接入原生 WebCodecs `VideoDecoder` + `<canvas>` 渲染，打通桌面端真 4:4:4 端到端闭环与无感回退。

#### 精确新建 / 改动文件清单（6 个）
1. **新建** `airdesk-desktop-host/renderer/engines/mach/mach-capability-probe.mjs`：封装 `VideoDecoder.isConfigSupported` 异步探测，输出 `clientMachNativeCaps`（隔离在 `engines/mach/`）。
2. **新建** `airdesk-desktop-host/renderer/engines/mach/mach-webcodecs-decoder.mjs`：封装 `VideoDecoder` + `EncodedVideoChunk`（`type: 'key' | 'delta'` 严格隔离于此文件）+ `Canvas 2D (alpha: false, desynchronized: true)` 零拷贝绘制 + `VideoFrame.close()` 泄漏防护 + 队列深度限流（`<= 2`）+ 连续慢解码（`> 12ms` 持续 3s）降级信号。
3. [airdesk-desktop-host/renderer/index.html](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html)：在 `#viewerVideoWrap`（[index.html:1260-1265](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L1260-L1265)）内新增 `<canvas id="viewerMachCanvas" class="viewer-mach-canvas" aria-hidden="true"></canvas>`。
4. [airdesk-desktop-host/renderer/theme.css](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/theme.css)：新增 `.viewer-mach-canvas` 定位样式（`position: absolute; pointer-events: none; z-index: 2; display: none;`）及 `#viewerVideo.is-mach-backing { opacity: 0.001; }`。
5. [airdesk-desktop-host/renderer/viewer.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js)：
   * 解析 `client:approved` / `session:engine_ready` 的 `hostMachNative`；
   * 在 `startRtc()` 中当 `activeEngineMode === 'mach' && activeMediaMode !== 'data_only'` 且双方支持时创建 `mach-video` DataChannel（`{ ordered: false, maxRetransmits: 0 }`）并在 `ctrl-reliable` 打开后发送 `mach:hello`；
   * 处理 `mach:config` / `mach:state` / `mach:fallback`：成功启动后切换至 `#viewerMachCanvas` 并设 3 秒首帧看门狗；任何失败立即隐藏画布并触发原地 WebRTC 视频重协商回退一期；
   * 抽离 `getActiveVideoDimensions()` 与 `hasActiveVideoFrame()`，确保 `applyViewerScaleMode()`、`computeNormalizedPoint()`、Pointer Lock 与 `iceDiagTimer` 在 WebCodecs 模式下 100% 精准。
6. [airdesk-desktop-host/test/run-tests.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/test/run-tests.mjs)：新增 `runV028ViewerWebCodecsTests()`（Mock `VideoDecoder` / `CanvasRenderingContext2D` 测试关键帧首帧门控、丢帧跳过 P 帧 + 发 PLI、`VideoFrame.close()` 100% 调用率、慢解码触发回退、`viewer.js` 源码静态检查无非法 `type:` 泄漏）。

---

### Batch 3｜Android 原生 `MediaCodec` + Flutter `SurfaceProducer` 硬件解码管线

#### 目标
在 Android 手机与平板端接入原生 Kotlin `MediaCodec` + `SurfaceProducer` 低延迟硬件解码渲染，补齐后台/锁屏/旋转/分屏生命周期安全释放与无感回退。

#### 精确新建 / 改动文件清单（9 个）
1. **新建** `airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MachVideoDecoder.kt`：
   * 管理 `TextureRegistry.SurfaceProducer`（含 `onSurfaceCleanup` / `onSurfaceAvailable` 回调）与异步 `MediaCodec`（`HandlerThread` 独立线程、`KEY_LOW_LATENCY`、`KEY_PRIORITY=0`、厂商低延迟键、旧帧丢弃最新帧即时上屏）；
   * 注册 `BasicMessageChannel("dev.airdesk.app/mach_video_frames", BinaryCodec.INSTANCE)` 接收重组后的完整 Annex-B 帧；
   * 暴露实时解码统计（`rxFps`、`decodeMs`、`decoderName`、`hw`、`droppedFrames`）与错误回调。
2. [airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt)：
   * 扩展 `queryVideoDecoderCapabilities()`（[MainActivity.kt:222-264](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt#L222-L264)）增加 `hevcMain10Hw`、`av1Main10Hw`、`lowLatencyHw`、`hevc444Hw`（诚实探测）；
   * 在 `configureFlutterEngine` 注册 `MachVideoDecoder` 的 MethodChannel 命令（`machDecoderStart` / `machDecoderStop` / `machDecoderFlush` / `machDecoderGetStats`）及事件通知（`mach_surface_recreated` / `mach_decoder_error`）；
   * 在 `onDestroy`（[MainActivity.kt:1253](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt#L1253)）彻底释放 `MachVideoDecoder`。
3. [airdesk-android/lib/models/airdesk_models.dart](file:///d:/GAME/desktop/airdesk-android/lib/models/airdesk_models.dart)：
   * `VideoDecoderCapabilities` 扩展 `hevcMain10Hw`、`av1Main10Hw`、`lowLatencyHw`、`hevc444Hw`（保留旧构造函数默认值 100% 兼容）；
   * `MachConfig` 扩展 `pipelinePreference`（`'auto' | 'webrtc_only'`，默认 `'auto'`）与 `chromaPreference`（`'auto' | '444' | '420'`，默认 `'auto'`）；
   * `HostMachNativeCaps` 与 `StreamTelemetry` 扩展 `machPipeline`（`'mach_native' | 'mach_webrtc' | 'cruise_webrtc'`）、`chromaSubsampling`（`'444' | '420'`）、`bitDepth`（`8 | 10`）、`machFallbackReason`。
4. [airdesk-android/lib/services/native_bridge.dart](file:///d:/GAME/desktop/airdesk-android/lib/services/native_bridge.dart)：封装 `machDecoderStart` / `machDecoderStop` / `machDecoderFlush` / `machDecoderGetStats` 与 `sendMachVideoFrame(Uint8List)`（`BasicMessageChannel(BinaryCodec)`）。
5. [airdesk-android/lib/services/engines/mach_engine.dart](file:///d:/GAME/desktop/airdesk-android/lib/services/engines/mach_engine.dart)：新增 `buildMachHelloPayload()` 与原生管线状态机（严格隔离，零影响 `cruise_engine.dart`）。
6. [airdesk-android/lib/services/webrtc_session_service.dart](file:///d:/GAME/desktop/airdesk-android/lib/services/webrtc_session_service.dart)：
   * 解析 `hostMachNative`；在 Mach 模式下创建 `mach-video` DataChannel（`ordered: false, maxRetransmits: 0`）；
   * 绑定 `MachFrameReassembler`（[mach_packet.dart]）→ `NativeBridge.sendMachVideoFrame`；
   * 暴露 `machNativeTextureId`、`machNativeWidth`、`machNativeHeight` 及状态变更通知；处理 `mach:config` / `mach:state` / `mach:fallback` 与 3s 首帧超时自动回退一期 WebRTC；
   * **严守红线**：本文件内严禁出现未登记的 `'xxx:yyy'` 字符串！
7. [airdesk-android/lib/widgets/stage/stage_video_layer.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/stage/stage_video_layer.dart)：新增可选 `int? nativeTextureId`、`int? nativeVideoWidth`、`int? nativeVideoHeight`；当 `engineMode == EngineMode.mach && nativeTextureId != null` 时渲染 `Texture(textureId: nativeTextureId!)` 并复用 `computeStageVideoRectPure` 与触控板光标叠加。
8. [airdesk-android/lib/pages/remote_stage_page.dart](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart)：将 `machNativeTextureId` / 尺寸透传至 `StageVideoLayer` 与 `computeStageVideoRect`；在 `didChangeAppLifecycleState`（[remote_stage_page.dart:233-268](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart#L233-L268)）补充后台暂停/前台恢复发 PLI。
9. **新建** `airdesk-android/test/v028_mach_phase2_test.dart`（严格添加 `// ignore: deprecated_member_use`）：覆盖 `VideoDecoderCapabilities` 扩展向后兼容、`MachConfig` 新字段持久化、`StageVideoLayer` 在 `nativeTextureId != null` 时的渲染与几何计算、`MachStreamEngine` 协商与自动回退逻辑。

---

### Batch 4｜双端 HUD 管线标识、诊断落盘、版本号 `v0.28.0` 与全量文档/CI 收口

#### 目标
完成可观测性闭环（HUD 清晰区分原生 4:4:4 / 原生 4:2:0 / WebRTC 4:2:0 与回退原因）、`/api/health` 诊断字段对齐、四端版本号升级至 `v0.28.0` 及文档/CI 收口。

#### 精确改动文件清单（11 个）
1. [airdesk-desktop-host/electron/modules/encoder-diagnostics.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/encoder-diagnostics.cjs)：扩展快照与 `stream-telemetry.jsonl` 字段（`pipeline`、`chroma`、`bitDepth`、`captureApi`、`fallbackReason`）。
2. [airdesk-desktop-host/renderer/index.html](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html)：
   * [index.html:74](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L74) 版本徽章更新为 `v0.28.0`；
   * `#vMachHudTelemetry`（[index.html:951-957](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L951-L957)）新增 `#vMachHudPipelineBadge`（显示 `Mach Native (4:4:4)` / `Mach Native (4:2:0)` / `Mach WebRTC (4:2:0)`）；
   * `#vMachControlStrip`（[index.html:981-1015](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L981-L1015)）新增「底层管线（自动原生优先 / WebRTC 兼容）」与「色彩精度（自动优先 4:4:4 / 4:2:0）」下拉项（零 Emoji，纯 SVG/文字）。
3. [airdesk-desktop-host/renderer/viewer.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js) & [theme.css](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/theme.css)：渲染 `#vMachHudPipelineBadge` 与回退原因提示，同步持久化 `machPrefs.pipelinePreference` / `chromaPreference`。
4. [airdesk-android/lib/widgets/stage/stage_telemetry_hud.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/stage/stage_telemetry_hud.dart)：在折叠态与展开态明确显示 `Mach Native (4:4:4)` / `Mach Native (4:2:0)` / `Mach WebRTC (4:2:0)` 及回退原因徽章（严格使用 `context.adColors` token）。
5. [airdesk-android/lib/widgets/stage/stage_overlays.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/stage/stage_overlays.dart)：音爆抽屉新增「底层管线（原生硬解优先 / WebRTC 兼容）」一键切换开关。
6. [airdesk-desktop-host/package.json](file:///d:/GAME/desktop/airdesk-desktop-host/package.json#L3)：`"version": "0.28.0"`。
7. [airdesk-android/pubspec.yaml](file:///d:/GAME/desktop/airdesk-android/pubspec.yaml#L7)：`version: 0.28.0+2800`。
8. [airdesk-android/lib/widgets/home/home_settings_sheet.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/home/home_settings_sheet.dart#L789)：关于版本号更新为 `'v0.28.0'`。
9. [CHANGELOG.md](file:///d:/GAME/desktop/CHANGELOG.md)：新增 `## [v0.28.0]` 完整变更记录。
10. [README.md](file:///d:/GAME/desktop/README.md) & [README.zh-CN.md](file:///d:/GAME/desktop/README.zh-CN.md)：补充音爆二期原生管线架构、4:4:4 硬件要求、Android `MediaCodec` 能力边界与自动回退说明。

---

## 4. 诚实的验收边界矩阵（CI 自动可验 vs 必须真机实测）

| 分类 | # | 验收项 | 验证载体 | 明确通过标准 |
| :---: | :---: | :--- | :---: | :--- |
| **CI 自动可验** | 1 | 协议契约 & UI 门禁 | `ubuntu-latest` (`protocol-contract`) | `node protocol/verify-contracts.mjs` 与 `node protocol/lint-ui.mjs` 退出码 `0`；零未登记字段/冒号字面量/Emoji/旧色值/缺 ignore 注释 |
| **CI 自动可验** | 2 | 公网中继烟测 | `ubuntu-latest` (`relay-test`) | 21/21 全绿（含 Check 21 `hostMachNative` 透传与恶意字段过滤） |
| **CI 自动可验** | 3 | Windows Sidecar C++20 实编 + 自检 + 桌面单测 | `windows-latest` (`desktop-check`) | `npm run prebuild:mach-win` 0 error 生成单文件 `native/airdesk-mach-encoder.exe`（体积 `< 1.5 MB`）；`--self-test` 全绿；`--probe` 退出码 `0` 输出合法 JSON；`npm test` 覆盖 AMF1 分片重组、背压丢帧、Named Pipe 鉴权、WebCodecs mock 与回退状态机 |
| **CI 自动可验** | 4 | macOS 零回归与 Swift Helper 编译 | `macos-latest` (`desktop-mac-check`) | `npm test` + `npm run prebuild:mac` 全绿；macOS Host 明确走一期 WebRTC 音爆（`host_non_windows`），零副作用 |
| **CI 自动可验** | 5 | Android 静态分析与 Widget/单测 | `ubuntu-latest` (`android-check`) | `flutter analyze` 0 error/0 warning；`flutter test` 全绿（含 `v028_mach_packet_test.dart`、`v028_mach_phase2_test.dart` 与全部既有手机/平板测试零回归） |
| **真机必测** | 6 | **真 YUV 4:4:4 无彩边文字实测** | Windows NVIDIA GPU Host + Windows/macOS Desktop Viewer | HUD 显示 `Mach Native (4:4:4)`；纯红底 9pt 纯蓝字 / IDE 语法高亮 1:1 截图放大无色度模糊、无红蓝彩边，肉眼与原机一致 |
| **真机必测** | 7 | **NVENC / AMF / QSV 多厂商硬件编码与玻璃到玻璃延迟** | 实体 NVIDIA / AMD / Intel 显卡 Windows Host + 局域网/USB | 同屏毫秒计时器双拍：局域网 1080p/2K 60–120fps 端到端玻璃到玻璃延迟 `< 10–15ms`（单帧硬件编码 `< 3ms`）；AMD/Intel 自动走 MF HW MFT `Mach Native (4:2:0)` 无软编回退 |
| **真机必测** | 8 | **Android 实机 `MediaCodec + SurfaceProducer` 压力与生命周期测试** | 实体 Android 手机 + 平板（Snapdragon / Dimensity） | HUD 诚实显示 `Mach Native (4:2:0)`；连续 30 分钟 60/120fps 串流无内存/Surface 泄漏；锁屏、切后台、分屏拖拽、横竖屏旋转均无 `CodecException` 崩溃且 `< 1s` PLI 秒出图 |
| **真机必测** | 9 | **隐私幕布、UAC、动态分辨率、热切与强杀自愈** | 实体 Windows 10/11 Host + 双端控制端 | ① 开启隐私幕布后本机黑屏但远端可见真实桌面；② 触发 UAC 弹窗暂挂、退出后自动恢复；③ `display:set_mode` 切换分辨率/Hz 不断流自动重配；④ 巡航 ↔ 音爆 1s 热切零粘键；⑤ 弱网丢包或 `taskkill /F /IM airdesk-mach-encoder.exe` 后 `< 1s` 自动无缝回退至 `Mach WebRTC (4:2:0)` 且 HUD 准确标注回退原因 |

---

## 5. 风险清单与对冲预案

1. **风险：dcSCTP 在 80–100 Mbps 高码率突发下出现发送缓冲堆积或 CPU 拷贝上升**
   * **对冲**：Batch 1 发送端严格实现 `512KB` 丢 delta 帧 + `1.5MB` 动态降码率机制，杜绝缓冲雪崩；将 `MachTransport` 保持为独立接口，实测若 dcSCTP 存在吞吐天花板，后续可无缝插拔加密 UDP 直连而不改动编解码层。
2. **风险：Chromium 130 `VideoDecoder.isConfigSupported` 对 HEVC 4:4:4 误报软件解码为支持**
   * **对冲**：客户端强制叠加运行时 `decodeMs > 12ms` 持续 3 秒熔断器——检测到软解过载立即自动降档至 `4:2:0` 或回退一期 WebRTC 音爆，绝不以 5fps 软解卡死用户。
3. **风险：Windows Hybrid/Optimus 双显卡笔记本 `IDXGIOutputDuplication` 绑定适配器错误导致 `DXGI_ERROR_UNSUPPORTED`**
   * **对冲**：Sidecar 优先按目标显示器匹配所属 Adapter 创建 D3D11 设备，若目标 Adapter 与 NVENC dGPU 不一致或 `DuplicateOutput` 报错，自动切 WGC 采集（跨适配器安全），仍失败则回报 `capture_init_failed` 回退一期 WebRTC。
4. **风险：本机开发环境未安装 Visual Studio C++ 工具链**
   * **对冲**：Sidecar 编译由 CI `windows-latest` 与装有 VS Build Tools 的构建机（如 `desk-ts`）自动完成；无 `.exe` 时主进程 `mach-native-manager.cjs` 优雅降级并允许本地正常开发与运行除 C++ 编译外的全部单测。
