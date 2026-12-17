# AirDesk `v0.26.0`（P11：巡航模式画质拔高）详细执行方案

> **前置基线**：`main` 分支 `fe54cd0`（`v0.25.0`），已完成双模式立绘美化与 56° 无缝整圆重构，5/5 自动化门禁全绿。  
> **目标读者**：本方案为可直接按 Batch 逐文件落地的工程实施蓝图（供 Coding Agent 执行）。  
> **核心价值**：兑现 `v0.24.0` 双引擎物理隔离的架构红利——**在不显著增加流量、且零改动/零影响音爆引擎（`engines/mach/`）的前提下**，通过「客户端轻量 GPU 锐化（CAS）+ 主机静帧清晰度增强 + 双端真硬编/真硬解 HEVC 省流优先」三板斧，把巡航模式（`engines/cruise/`）在 2.5–6 Mbps 弱网/公网下的文字与代码可读性拔高一个档次。  
> **本期平台范围**：Windows Electron 33 桌面端（`airdesk-desktop-host`）+ Android Flutter 3.50 / Kotlin 原生端（`airdesk-android`）+ 协议真值表（`protocol/`）+ 中继/局域网信令透传（`airdesk-relay-server` & `lan-server.cjs`）。Web PWA 保持向后兼容（忽略新增可选字段）。

---

## 0. 架构红线与不变量（动手前必读，8 条不可逾越）

1. **音爆引擎绝对零侵入与零回归红线**：
   - `airdesk-desktop-host/renderer/engines/mach/mach-engine.mjs` 与 `airdesk-android/lib/services/engines/mach_engine.dart` **严禁修改任何业务逻辑**；
   - `machEngine.hooks.renderPipeline` 与 `machEngine.hooks.staticFrameBoost` 必须恒为 `null`；
   - 音爆模式下，桌面 Viewer 必须**直通原生 `<video id="viewerVideo">`**（CAS `<canvas>` 卸载/停帧且不占用 GPU 上下文），Android 端必须**直通原生 `Texture(textureId: ...)`**（不包 `ImageFiltered` 着色器层），确保音爆延迟、帧率与 1:1 原画锁 0 回归。
2. **协议契约真值表与 `verify-contracts.mjs` 扫描红线**：
   - 所有新增信令可选字段（如 `hostVideoEncoders`）必须先登记至 `protocol/airdesk-protocol.v2.json`；
   - **关键扫描陷阱**：`protocol/verify-contracts.mjs:90` 会正则提取 `host.js`、`viewer.js`、`viewer-protocol.mjs`、`signaling-client.mjs`、`lan-server.cjs`、`server.mjs` 中所有对象字面量的 `type: '...'` 字符串。**严禁在上述文件中直接编写 `navigator.mediaCapabilities.encodingInfo({ type: 'webrtc', ... })` 或在任何配置/事件对象中使用 `type:` 键名**！MediaCapabilities 探测必须封装在独立模块 `renderer/engines/cruise/codec-capability-probe.mjs` 中，其余状态/配置对象统一用 `kind:` / `level:` / `state:`；
   - 严禁从子工程运行时 `import` / `require` 仓库根目录 `../protocol/`。
3. **Electron 33 NVENC 硬编保护与启动参数合并红线**：
   - 静帧清晰度增强与巡航编码策略在任何场景下**严禁将 `videoTrack.contentHint` 设为 `'motion'`**（实测 Electron 33 / Chromium 130 下会关闭 MediaFoundation NVENC 并回退 OpenH264 软编）；静帧增强态锁定 `contentHint = 'detail'`；
   - `main.cjs` 启用 WebRTC HEVC 所需的 `WebRTC-Video-H26xPacketBuffer/Enabled/` **必须合并拼接**到现有唯一的 `app.commandLine.appendSwitch('force-fieldtrials', ...)` 字符串末尾，严禁新增第二条 `force-fieldtrials` 覆盖 `WebRTC-ForceSendPlayoutDelay` 或破坏 `run-tests.mjs:3481-3491` 偶数对与尾斜杠断言。
4. **WebGL2 / Flutter Shader 显存与上下文安全红线**：
   - 桌面端 WebGL2 CAS 必须使用 `video.requestVideoFrameCallback` 按帧驱动（静止帧 8–12fps 时近零 GPU 唤醒），禁止空转 60Hz `requestAnimationFrame`；
   - 模式切到 `mach`、CAS 切 `off`、断连 `cleanupRtc()` 或窗口关闭时，必须完整执行 `dispose()`（取消回调、`ResizeObserver.disconnect()`、`gl.deleteTexture/Program/Shader`、`WEBGL_lose_context?.loseContext()`）；
   - 必须监听 `webglcontextlost`（`preventDefault()` 后即时隐藏画布并恢复原生 `<video>` 可见，绝不黑屏）；
   - Android 端 `FragmentShader` 实例必须在 State/Controller 生命周期内复用并在 `dispose()` 释放，**严禁在 `Widget.build()` 中重复创建**；调用 `ui.ImageFilter.shader` 前必须强制检查 `ui.ImageFilter.isShaderFilterSupported`。
5. **键鼠唤醒 `< 50ms` 与 ABR 防死锁红线**：
   - 静帧清晰度增强（`static_boost`）期间，一旦 `input-unreliable` 或 `ctrl-reliable` 收到任意键鼠/输入消息（`m:rel` / `m:abs` / `m:whl` / `m:btn` / `k:down` / `k:up` / `text:unicode`），必须在**同步调用栈内**立即恢复常规巡航帧率（实测 `< 15ms`，严守 `< 50ms` 红线），绝不等待 2s 周期定时器；
   - 静帧降帧（8–12fps）与旧 `enableIdleFpsSaver`（12s 降 8fps）必须状态解耦：严禁让 `static_boost` 误触发 `abr-controller.mjs` 的拥塞降码或把 `scaleResolutionDownBy` 永久锁死在 `1.5/2.0`。
6. **指针坐标映射与现存 DOM 契约零破坏红线**：
   - 桌面端 `#viewerVideo` 承接所有 `pointer*` / `wheel` / `setPointerCapture` / `requestPointerLock` / `style.cursor` / `getBoundingClientRect()`；CAS `<canvas id="viewerCasCanvas">` 必须设 `pointer-events: none` 覆于其上，`#viewerVideo` 仅降低视觉透明度而不脱离文档流，确保 `computeNormalizedPoint`、缩放模式（`contain` / `cover` / `native`）、全屏与独立窗口零偏差；
   - 完整保留 `airdesk-desktop-host/test/run-tests.mjs` 既有全部 DOM ID 与静态断言。
7. **双端 UI 静态门禁与反 "AI 味" 规范红线**：
   - 桌面端零构建、零外部依赖、零 Emoji 图标（新增图标统一使用 `stroke-width="1.75"` 内联线性 `<svg>`），深浅双主题遵守 Neutral Obsidian（`#0D0E10`）/ Clean Paper（`#F5F5F7`），绝不触碰 `--warn` 色值；
   - Android 端所有新增或修改且导入 `package:flutter/material.dart` 的 `.dart` 文件，**必须在 `import` 上一行保留 `// ignore: deprecated_member_use`**，且禁用旧冷蓝 Slate 十六进制色值（`protocol/lint-ui.mjs` Rule 4 & 5 强拦截）。
8. **严禁触碰无关文件与越界平台**：
   - 不改动根目录未跟踪 `AirDesk-*.md`、历史 `docs/plan-v0.17*`~`v0.25*`、不修改 `assets/modes/*` 立绘资产；按 **Batch 0 → Batch 1 → Batch 2 → Batch 3** 严格推进，每批门禁全绿后再进下一批。

---

## 1. 三大核心模块技术设计与真实平台边界

### 1.1 模块一：客户端轻量 GPU 锐化着色器（AMD FidelityFX CAS 级）

#### 1.1.1 算法规格（双端同源 5-tap Contrast Adaptive Sharpening）
- **核心思路**：不采用任何重型超分模型（零模型体积），使用经典 AMD FidelityFX CAS 单 pass 5-tap 算法（仅采样中心点 `e` 与上下左右 4 邻域 `b, d, f, h`），根据局部亮度动态范围自动抑制高对比边缘的振铃（halo/ringing），单帧 GPU 开销 `< 0.5ms`（1080p/2K）：
  - 亮度近似：`luma(c) = 0.299*c.r + 0.587*c.g + 0.114*c.b`（或直接用绿色通道近似以进一步省 ALU）；
  - 局部极值：`mn = min(e, min(min(b, d), min(f, h)))`，`mx = max(e, max(max(b, d), max(f, h)))`；
  - 自适应锐化幅度：`amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, 1e-5), 0.0, 1.0))`；
  - 负权重（含 `0.0` 恒等边界闭合）：`peak = uSharpness <= 0.001 ? 0.0 : -1.0 / mix(8.0, 5.0, clamp(uSharpness, 0.0, 1.0))`，`w = amp * peak`；
  - 归一化输出：`outRGB = clamp((e + (b + d + f + h) * w) / (1.0 + 4.0 * w), 0.0, 1.0)`（当 `uSharpness == 0.0` 时严格满足 `w == 0`、`outRGB == e`）。
- **三档预设（双端一致）**：
  | 档位 ID | 文案 | `uSharpness` | 适用场景 |
  | :--- | :--- | :---: | :--- |
  | `off` | 关闭（原生直出） | `0.0` | 零后处理、老旧核显/排障对照 |
  | `standard` | 标准锐化（推荐） | `0.45` | 日常网页/办公/混合画面，温和去糊无振铃 |
  | `text` | 文字增强 | `0.80` | 720p/1080p 省流看 IDE 代码、文档小字 |

#### 1.1.2 桌面端（Electron 33 / Chromium 130）落地方案
- **挂载位置**：新建 `airdesk-desktop-host/renderer/engines/cruise/cas-render-pipeline.mjs`，在 `viewer.js` 中当 `activeEngineMode === 'cruise'` 时挂入 `cruiseEngine.hooks.renderPipeline`。
- **默认策略**：桌面端默认 `'standard'`（Electron 33 全平台具备 ANGLE/D3D11 WebGL2，开启即享画质收益，一键可切 `关闭` / `文字增强`；WebGL2 初始化失败时静默回退 `'off'`）。
- **DOM 与缩放/DPI/全屏同步**：
  - `#viewerVideoWrap`（[index.html](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L1206-L1210)）内新增 `<canvas id="viewerCasCanvas" class="viewer-cas-canvas" aria-hidden="true"></canvas>`，`pointer-events: none; position: absolute; z-index: 2;`；
  - `#viewerVideo` 启用 CAS 时仅挂 `.is-cas-backing`（**必须使用 `opacity: 0.001;` 而非 `opacity: 0;`**，避免 Chromium 合成器对完全透明 `<video>` 触发不可见视频节流导致 `requestVideoFrameCallback` 降频或停更；上层不透明 `#viewerCasCanvas` 完全覆盖零穿透），**保持原几何框与事件监听不变**，因此 `viewer.js` 的 `pointermove/down/up/wheel`、`setPointerCapture`、`requestPointerLock`、`style.cursor` 与 `computeNormalizedPoint` 零改动；
  - 通过 `ResizeObserver` + `applyViewerScaleMode()` 同步 `#viewerCasCanvas` 的 CSS `left/top/width/height` 与实际视频渲染区一致（`contain` / `cover` / `native`、弹出独立窗 `viewerPopout=1`、全屏 `fullscreenchange` 均自动重算），其 backing store 像素尺寸设为 `Math.round(renderW * Math.min(dpr, 2))` × `Math.round(renderH * Math.min(dpr, 2))`；
  - 帧驱动优先使用 `viewerVideo.requestVideoFrameCallback`，每解码一帧调用 `gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video)` + 单三角形 `gl.drawArrays(gl.TRIANGLES, 0, 3)`，同时记录 `lastRenderMs`（供 HUD 诊断抽样确认 `< 1ms`）。

#### 1.1.3 Android 端（Flutter 3.50 / Impeller & Skia / `flutter_webrtc`）真实可行方案与降级策略
- **源码实查事实**：[stage_video_layer.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/stage/stage_video_layer.dart#L175-L193) 直接渲染 `Texture(textureId: texId, filterQuality: FilterQuality.medium)`（底层为 `flutter_webrtc` 外部纹理）。
- **真实平台约束核实**：
  1. Flutter 3.22–3.50 的 **`ui.ImageFilter.shader(FragmentShader)` 仅在 Impeller 渲染引擎下支持**（Android API 29+ Vulkan/GLES 默认启用 Impeller）；在 Skia 后端（API 24–28 或回退 Skia 的旧机）调用会直接抛 `UnsupportedError`，必须前置校验 **`ui.ImageFilter.isShaderFilterSupported`**；
  2. Impeller `ImageFilter.shader` 对 GLSL 有四条强约束：① 第一个 uniform 必须为 `uniform vec2 uSize;`（引擎自动注入纹理像素尺寸）；② 必须声明至少一个 `uniform sampler2D uTexture;`（引擎自动绑定输入层）；③ **禁止 `layout(location=...)`**，且每个 uniform 必须在 `main()` 中实际引用（避免 `impellerc` 死代码剔除报错）；④ **必须包含 `#ifdef IMPELLER_TARGET_OPENGLES` Y 轴翻转**（`uv.y = 1.0 - uv.y`），否则 Android Impeller GLES 回退机画面会上下倒置；
  3. **外部 `SurfaceTexture` 驱动差异风险**：`flutter_webrtc` 的 `Texture` 是外部平台纹理，部分低端/老旧 Android Vulkan 驱动在 `ImageFiltered(imageFilter: ui.ImageFilter.shader(...))` 包裹外部纹理时可能存在驱动级渲染异常。
- **双路径稳健落地设计（拒绝纸上谈兵）**：
  - **Path A（主路径 · Impeller 原生 `ImageFilter.shader` CAS）**：
    - 新建 `airdesk-android/shaders/cas_sharpen.frag`（遵循上述 4 条 Impeller 强约束，含 `uSize`、`uSharpness`、`uTexture` 与 `#ifdef IMPELLER_TARGET_OPENGLES` 处理），在 `pubspec.yaml` 的 `flutter:` 段登记 `shaders: - shaders/cas_sharpen.frag`；
    - 新建 `airdesk-android/lib/services/engines/cruise_cas_shader.dart`，提供能力查询 `isSupported => ui.ImageFilter.isShaderFilterSupported`、单例异步加载 `FragmentProgram.fromAsset('shaders/cas_sharpen.frag')`、`FragmentShader` 缓存复用与异常捕获熔断；
    - 在 `StageVideoLayer` 中，仅当 `engineMode == EngineMode.cruise && casLevel != CruiseCasLevel.off && shaderReady` 时，用 `ImageFiltered(imageFilter: ui.ImageFilter.shader(shader), child: RepaintBoundary(child: tex))` 包裹，且将 `Texture.filterQuality` 设为 `casLevel == CruiseCasLevel.text ? FilterQuality.high : FilterQuality.medium`；
    - **Android 默认值锁定为 `off`（安全显式开启）**：用户在巡航设置/遥控抽屉一键切换 `关闭 / 标准锐化 / 文字增强`；首次开启时若检测到着色器编译失败、抛出异常或 `isShaderFilterSupported == false`，立即自动回退原生 `Texture` 并展示可读提示，绝不导致黑屏。
  - **Path B（Skia / 非 Impeller 设备自动降级）**：
    - 当 `ui.ImageFilter.isShaderFilterSupported == false` 时，UI 明确标注“当前设备渲染器不支持 GPU 锐化（自动启用高阶缩放滤波）”，切换为无风险的 `Texture(filterQuality: FilterQuality.high)` 轻量抗锯齿增强，**绝不强行实例化 `ImageFilter.shader`**，也不在 `v0.26.0` 对 `flutter_webrtc` 做侵入式 Native OpenGL `VideoSink` 魔改（底层自绘留给 `v0.28.0`）。

---

### 1.2 模块二：主机端静帧清晰度增强（适配 Chromium WebRTC 真实接口）

- **为什么不能手控单帧 QP**：Electron 33 / Chromium 130 WebRTC `RTCRtpSender` 不暴露单帧 QP 或码率分配微调 API；必须组合真实可用的 **`maxFramerate` + `scaleResolutionDownBy` + `contentHint = 'detail'` + `maxBitrate` 保持** 四件套实现同等效果。
- **现有痛点（基于 `host.js:1402-1510` 与 `abr-controller.mjs:350-385` 实查）**：
  1. 弱网把 `scaleResolutionDownBy` 降到 `1.5/2.0` 后，用户停下看代码时 `txKbps` 自然掉到 50–300 kbps，现行 ABR 需连等 6 轮健康且先把码率爬到 `4500/2200 kbps` 才逐步回弹分辨率，导致静帧阅读持续模糊；
  2. 旧 `enableIdleFpsSaver`（12s 降 8fps）一旦置 `isIdleThrottled = true`，会直接让 `abr.evaluate()` L155 `return null`，反而把低分辨率永久卡死。
- **状态机设计**（新建 `airdesk-desktop-host/renderer/engines/cruise/static-frame-boost.mjs`，挂入 `cruiseEngine.hooks.staticFrameBoost`）：
  - **状态集合**：`active`（常规巡航） ↔ `static_boost`（静帧聚焦清晰） → `cooldown`（唤醒后 1.5s 防抖期，避免刚动鼠标又抖回静帧）。
  - **进入 `static_boost` 条件**（仅巡航模式且开关开启，默认 `true`）：
    1. `nowMs - lastRemoteInputAt >= 2000`（静置阅读 ≥ 2s）；
    2. 低运动特征：`txKbps !== null && txKbps <= Math.max(450, Math.round(currentTargetKbps * 0.22))` 或 `(txFps !== null && txFps <= 15)`（避免用户放手看全屏视频时误降帧）；
    3. 非严重拥塞：`!clientJbBloated && effectiveDropped === 0 && !hostInSecureDesktop && (rttMs === null || rttMs <= rttLimit)`。
  - **进入 `static_boost` 的动作**：
    1. **帧率收敛**：`maxFramerate = 10`（允许配置范围 `8–12fps`，默认 `10fps`），同码率下每帧可用比特预算提升 `3×–6×`；
    2. **码率预算保持**：不砍低 `maxBitrate`（保持 `currentTargetKbps`，且在低谷时不低于 `Math.min(baseMaxKbps, Math.max(currentTargetKbps, 2500))`），促使 Chromium 编码器持续细化静帧残差；
    3. **锁定 `contentHint = 'detail'`**（严守 NVENC 红线，绝不用 `'motion'`）；
    4. **优先回弹 `scaleResolutionDownBy` 至 `1.0`**：记录进入前 `prevScaleDownBy`，立即以 `scaleResolutionDownBy = 1.0` 下发 `applyVideoParameters`，使弱网降采样画面在静止阅读 2 秒内拉回清晰 1:1；
    5. **静帧期轻量活动监测**：进入 `static_boost` 后启动 `500ms` 轻量 `outbound-rtp` 轮询（仅检查 `bytesSent` 增速），若未动鼠标但画面突然剧烈变化（如远端自动播视频/弹窗动画导致 `txKbps > Math.max(1200, currentTargetKbps * 0.45)`），立刻自动唤醒退出 `static_boost`。
  - **零发粘唤醒（`< 50ms`）**：
    - `host.js` 在 `input-unreliable` / `ctrl-reliable` 收到任意键鼠事件时（[host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L2932-L2949)），同步调用 `staticFrameBoost.notifyInput(nowMs)`；
    - 若当前处于 `static_boost`，立即同步执行 `applyVideoParameters(abr.state.currentTargetKbps, abr.state.adaptiveFpsCap || captureMaxFps(), nextScale)`：
      - 若静帧期未发生任何拥塞且 `currentTargetKbps >= minFloorKbps * 1.25`，**直接保留 `scaleResolutionDownBy = 1.0` 并同步刷新 `abr.state.adaptiveScaleDownBy = 1.0`**（避免动鼠瞬间画面又闪糊）；
      - 若链路仍处于弱网地板码率，则平滑恢复进入前的 `prevScaleDownBy`，防止动鼠瞬间关键帧撑爆带宽。
  - **与旧 ABR & 12s 节能的互斥规则（防覆盖、防虚报）**：
    - `host.js` 新增统一读取辅助函数 `getEffectiveCruiseScaleDownBy()`：当 `staticFrameBoost.isActive()` 为真时返回 `1.0`，否则返回 `abr.state.adaptiveScaleDownBy`；
    - `static_boost` 期间不置 `isIdleThrottled = true`；向 `abr.evaluate()` 透传 `isStaticBoostActive: true`，静帧期间忽略低码率 ALR 误报，但一旦出现真实拥塞（`clientJbBloated` / `effectiveDropped >= 3` / `limitReason === 'cpu'`）立即退出 `static_boost` 并将控制权交还常规 ABR；
    - 若用户同时开启旧 `enableIdleFpsSaver`（12s 无操作降 8fps），`static_boost`（2s → 10fps）先接管；12s 触发处（[host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L1508-L1509)）**必须显式传入第 3 参数** `applyVideoParameters(abr.state.currentTargetKbps, 8, getEffectiveCruiseScaleDownBy())`，严禁依赖 `applyVideoParameters` 默认参数 `abr.state.adaptiveScaleDownBy` 把静帧拉回的 `1.0` 悄悄打回 `1.5`；动鼠时两者同时清零并 1 次 `applyVideoParameters` 合并唤醒；
    - `diag:tx`（[host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L1450)）与 `reportEncoderDiag`（[host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L1491)）统一上报 `scaleDownBy: isMachSession ? 1.0 : getEffectiveCruiseScaleDownBy()`，确保客户端 HUD 与验收日志准确呈现静帧 1:1 恢复状态。

---

### 1.3 模块三：巡航智能省流编码（双端真硬编 + 真硬解优先 HEVC）

- **核心原则**：**宁可稳走 H.264 硬编硬解，绝不让任一端掉进 HEVC/AV1 软编软解！**
- **双端真实硬件能力探测**：
  1. **桌面 Host 真硬编探测**（`renderer/engines/cruise/codec-capability-probe.mjs`）：
     - **Electron 33（Chromium 130）WebRTC HEVC 解锁开关（已在本机 `Electron 33.4.11` 实测验证）**：
       - Chromium 直到 M136 才默认放开 WebRTC H.265 收发，仅加 `PlatformHEVCDecoderSupport` 不会让 `RTCRtpSender.getCapabilities('video')` 暴露 `video/H265`；
       - `electron/main.cjs:112-125` 必须同步配置：
         1. 新增 `app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport,PlatformHEVCEncoderSupport,WebRtcAllowH265Send,WebRtcAllowH265Receive');`；
         2. 在现有唯一的 `app.commandLine.appendSwitch('force-fieldtrials', ...)` 字符串末尾**合并拼接** `'WebRTC-Video-H26xPacketBuffer/Enabled/'`（严禁重复调用第二次 `appendSwitch('force-fieldtrials', ...)`，防止覆盖 `WebRTC-ForceSendPlayoutDelay`）；
       - **实机预探证据**（本仓库 `Electron 33.4.11` / `Chrome 130.0.6723.191`）：启用上述开关后，`RTCRtpSender.getCapabilities('video')` 与 `RTCRtpReceiver.getCapabilities('video')` 均真实暴露 `video/H265`（`level-id=123/93;profile-id=1;tier-flag=0;tx-mode=SRST`），且 `mediaCapabilities.encodingInfo / decodingInfo`（`video/H265`）均返回 `{ supported: true, smooth: true, powerEfficient: true }`；同时实测 `video/H264` 裸 MIME 下 Chromium 报 `powerEfficient: false`，故 `h264Hw` 以 `getCapabilities` 存在 `video/H264` 作为通用兜底基线，仅 `hevcHw` / `av1Hw` 强绑定 `inCapabilities && supported && powerEfficient`。
     - 结合两道门槛确认 `hostVideoEncoders = { hevcHw, av1Hw, h264Hw }`：
       - 门槛 A：`RTCRtpSender.getCapabilities('video').codecs` 实际存在对应 MIME（`video/h265` 或 `video/hevc` / `video/av1` / `video/h264`）——避免 `mediaCapabilities` 报支持但 WebRTC 栈未暴露 payload 的假阳性；
       - 门槛 B：`navigator.mediaCapabilities.encodingInfo`（`1920×1080 @ 30fps · 6Mbps`）对 `video/H265` / `video/AV1` 验证 `supported === true && powerEfficient === true`（`h264Hw` 由门槛 A 兜底为 `true`）；若部分未支持 HEVC 硬编的机器返回 `hevcHw: false`，双端与门将自动安全降级 H.264。
  2. **桌面 Viewer 真硬解探测**（复用 `codec-capability-probe.mjs`）：
     - `RTCRtpReceiver.getCapabilities('video')` + `navigator.mediaCapabilities.decodingInfo`（`supported && powerEfficient`），输出 `clientVideoDecoders = { hevcHw, av1Hw, h264Hw }`。
  3. **Android 真硬解探测**（复用既有实现）：
     - 直接复用 `v0.24.0` 已落地的 [MainActivity.kt](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt#L222-L264) `queryVideoDecoderCapabilities()`（基于 `MediaCodecList(REGULAR_CODECS)` 且排除 `c2.android.*` / `OMX.google.*`），已返回 `VideoDecoderCapabilities { hevcHw, av1Hw, h264Hw }`。
- **能力交换与向后兼容**：
  - Host 在 `host:create` / `host:approval_decision` / `host:token_verified` / `host:password_verified` / `session:engine_ready` 中附带可选字段 `hostVideoEncoders: { hevcHw, av1Hw, h264Hw }`；
  - `lan-server.cjs` 与 `airdesk-relay-server/server.mjs` 将 `hostVideoEncoders` 透传至 `client:approved` 与 `session:engine_ready`；
  - **旧端降级**：若旧 Host 未返回 `hostVideoEncoders`，控制端默认按 `{ hevcHw: false, av1Hw: false, h264Hw: true }` 处理，自动安全回落 H.264，**100% 兼容旧版主机与旧版客户端**。
- **巡航默认策略与双端与门（AND Gate）**：
  - 巡航设置项升级为：**「智能省流编码（自动优先 HEVC）」开关**，**默认开启（`true`）**；
  - 决策纯函数 `resolveCruiseSmartCodec({ smartHevcEnabled, hostEncoders, clientDecoders, runtimeHevcBlocked })`：
    - 返回 `{ codec: 'hevc' | 'h264', reason: 'dual_hw_hevc' | 'user_disabled' | 'host_no_hevc_hw' | 'client_no_hevc_hw' | 'runtime_overload_fallback' }`；
    - **仅当** `smartHevcEnabled && hostEncoders.hevcHw && clientDecoders.hevcHw && !runtimeHevcBlocked` 时返回 `'hevc'`；其余任意情况透明返回 `'h264'`；
    - （关于 AV1：当前主流核显与 RTX 30 系及以下普遍无 AV1 硬编，因此 `v0.26.0` 巡航默认策略锁定 HEVC 优先 + H.264 兜底，但探测与协议字段保留 `av1Hw` 供后续扩展。）
- **运行期编码过载熔断保护（专用重协商 + 双锁防风暴）**：
  - 仅在巡航会话且当前实际编码为 `H265/HEVC` 时，若 Host `startRtcStatsMonitor()` 连续 3 轮（6s）观测到 `powerEfficientEncoder === false`（意外软编）或 `encodeMs > 28`（严重过载），标记本会话 `runtimeHevcBlocked = true`，在 `diag:tx` 上报 `codecFallbackReason: 'hevc_sw_or_overload'`；
  - **禁止复用 `viewer.js:2099` 的 `upgradeDataOnlyToAv()`**（该方法硬拦截 `activeMediaMode !== 'data_only'` 且会重复 `addTransceiver`）。桌面 `viewer.js` 与 Android `webrtc_session_service.dart` 各自新增专用方法 **`renegotiateCruiseCodecFallback()`**：
    1. 内置 **`runtimeHevcBlocked` + `codecFallbackInFlight` 双锁**（单会话最多触发一次，免疫 `diag:tx` 每 2s 持续重复上报导致的重协商风暴，并在 `cleanupRtc()` / 引擎切换时重置双锁）；
    2. 桌面端查找既有视频 `videoTransceiver`（不新增 transceiver），调用 `videoTransceiver.setCodecPreferences(sortPreferredVideoCodecs(caps.codecs, 'h264'))` 将 H.264 置顶后创建 Offer；Android 端调用 `SdpHelper.prioritizeVideoCodecs(offer.sdp, preferHevc: false)` 将 H.264 置顶；
    3. 发送 `{ type: 'rtc:offer', sdp, renegotiate: true }` 完成原地无感切换（保活 WS 与认证会话），并提示「主机 HEVC 编码负载过高，已自动回退 H.264 硬编」；
  - **Host 端 `host.js:2598` `handleMediaUpgradeOffer()` 配套加固**：
    1. 保留 `if (wantsVideo && !videoSender && localStream)` 守卫，确保 `videoSender` 已存在时**绝不重复 `addTrack`**；
    2. 新增 `else if (wantsVideo && videoSender)` 分支：按新 Offer 的 `sdpPrefersHevc(remoteSdp)` 与 `!runtimeHevcBlocked` 刷新既有 `videoTransceiver.setCodecPreferences(...)` 使 Answer 锁定 H.264；
    3. 按 `const wasDataOnly = activeSessionMediaMode === 'data_only'` 区分状态栏提示文案（`wasDataOnly` 显示“原地升轨”，编码回退显示“巡航编码已自动回退至 H.264”）。

---

## 2. Batch 0｜协议契约扩展、中继透传与跨端配置契约

> **本批目标**：先把 `hostVideoEncoders` 能力透传与 `v0.26.0` 巡航可选字段登记到协议真值表，并打通中继/局域网信令透传，确保后续桌面端与 Android 端严格对齐同一套契约。

### 2.1 精确改动文件列表
1. `protocol/airdesk-protocol.v2.json`
2. `airdesk-relay-server/server.mjs`
3. `airdesk-desktop-host/electron/modules/lan-server.cjs`
4. `airdesk-relay-server/test/smoke.mjs`

### 2.2 核心协议扩展与接口签名
1. **`protocol/airdesk-protocol.v2.json`**：
   - `signaling.shared` 下列消息的 `optionalFields` 新增 `"hostVideoEncoders"`：
     - `host:create`、`host:update_config`、`host:approval_decision`、`client:approved`、`session:engine_ready`；
   - `signaling.relayOnly` 中 `host:token_verified` 与 `host:password_verified` 的 `optionalFields` 新增 `"hostVideoEncoders"`；
   - `clientCapabilities` 下 `desktopHost`、`desktopViewer`、`android` 新增 `"cruiseQualityV26": "supported"`，`webPwa` 新增 `"cruiseQualityV26": "na"`；
   - `dataChannels['ctrl-reliable']` 复用既有 `"policy"` 与 `"diag:tx"`（**不新增破坏性消息类型**），约定可选载荷字段：
     - `policy`：`staticFrameBoost?: boolean`、`cruiseSmartCodec?: 'auto_hevc' | 'h264_only'`；
     - `diag:tx`：`staticBoostActive?: boolean`、`codecFallbackReason?: 'hevc_sw_or_overload' | null`。
2. **`airdesk-relay-server/server.mjs` & `airdesk-desktop-host/electron/modules/lan-server.cjs`**：
   - 新增纯归一化函数：
     ```js
     function normalizeVideoEncoders(raw) {
       if (!raw || typeof raw !== 'object') return null;
       return {
         hevcHw: raw.hevcHw === true,
         av1Hw: raw.av1Hw === true,
         h264Hw: raw.h264Hw !== false,
       };
     }
     ```
   - 在房间状态保存 `room.hostVideoEncoders = normalizeVideoEncoders(msg.hostVideoEncoders)`（`host:create` / `host:update_config` / `host:approval_decision` / `host:token_verified` / `host:password_verified` 时更新）；
   - 在全部 `client:approved` 分支与 `session:engine_ready` 转发分支中，若 `hostVideoEncoders` 非空则透传 `...(hostVideoEncoders ? { hostVideoEncoders } : {})`；缺省时省略以保 100% 旧端兼容。

### 2.3 新增单测用例清单（`airdesk-relay-server/test/smoke.mjs`）
1. `host:create` 携带 `hostVideoEncoders: { hevcHw: true, av1Hw: false, h264Hw: true }` 后，控制端审批通过收到的 `client:approved` 原样包含该对象；
2. 旧 Host 不携带 `hostVideoEncoders` 时，`client:approved` 不含非法 `null/undefined` 键，老流程零回归；
3. `session:engine_ready` 携带 `hostVideoEncoders` 时正确透传至已配对控制端；
4. 恶意构造非布尔/超大对象 `hostVideoEncoders` 时被 `normalizeVideoEncoders` 严格收口为 3 个布尔字段。

### 2.4 Batch 0 验收门禁命令
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
node d:\GAME\desktop\airdesk-relay-server\test\smoke.mjs
node d:\GAME\desktop\airdesk-desktop-host\test\run-tests.mjs
```

---

## 3. Batch 1｜桌面端：Host 静帧增强 + Viewer WebGL2 CAS + 巡航 HEVC 省流

> **本批目标**：在 `engines/cruise/` 目录下完成三大核心能力的桌面端工程实现，并通过 `hooks.renderPipeline` 与 `hooks.staticFrameBoost` 干净挂入 `host.js` / `viewer.js`，零触碰 `engines/mach/`。

### 3.1 精确改动文件列表
- **新建（严格收口在 `engines/cruise/`）**：
  1. `airdesk-desktop-host/renderer/engines/cruise/cas-render-pipeline.mjs`（WebGL2 5-tap CAS 着色器与生命周期管理）
  2. `airdesk-desktop-host/renderer/engines/cruise/static-frame-boost.mjs`（静帧清晰度增强状态机）
  3. `airdesk-desktop-host/renderer/engines/cruise/codec-capability-probe.mjs`（双端硬编/硬解探测与智能 HEVC 决策纯函数）
- **修改**：
  4. `airdesk-desktop-host/electron/main.cjs`（新增 `enable-features` 4 项 HEVC 开关，并在既有唯一 `force-fieldtrials` 末尾合并拼接 `WebRTC-Video-H26xPacketBuffer/Enabled/`）
  5. `airdesk-desktop-host/renderer/engines/cruise/cruise-engine.mjs`（接入 `staticFrameBoost` 钩子与 `resolveSenderParams` / `evaluateRuntimeGuard` 协同）
  6. `airdesk-desktop-host/renderer/modules/abr-controller.mjs`（`evaluate()` 新增可选参数 `isStaticBoostActive = false`，防止静帧 10fps 误触发降码）
  7. `airdesk-desktop-host/renderer/modules/viewer-protocol.mjs`（`buildViewerPolicyPayload` 支持可选 `staticFrameBoost` 与 `cruiseSmartCodec`，不触碰音爆路径）
  8. `airdesk-desktop-host/renderer/host.js`（接入 Host 硬编探测上报、`staticFrameBoost` 状态机与 `<50ms` 键鼠唤醒、`getEffectiveCruiseScaleDownBy()` 修复 12s 节能覆盖与 `diag:tx` 虚报、`handleMediaUpgradeOffer` 已有 `videoSender` 场景刷新 `setCodecPreferences` 且不重复 `addTrack`、HEVC 运行期过载熔断上报）
  9. `airdesk-desktop-host/renderer/viewer.js`（接入 `cas-render-pipeline` 挂槽、接收 `hostVideoEncoders`、巡航智能 HEVC 决策、专用双锁 `renegotiateCruiseCodecFallback()`、CAS 控件与持久化）
  10. `airdesk-desktop-host/renderer/index.html`（`#viewerVideoWrap` 新增 `#viewerCasCanvas`；巡航画质弹窗 `#vHudQualityPopover` 与 `#tab-settings` 新增巡航专属控件，均挂 `.mode-cruise-only`）
  11. `airdesk-desktop-host/renderer/theme.css`（`.viewer-cas-canvas`、`#viewerVideo.is-cas-backing` 与巡航画质小徽标样式）
  12. `airdesk-desktop-host/test/run-tests.mjs`（新增 `v0.26.0` 巡航画质拔高回归测试组）

### 3.2 核心函数与状态机接口签名

#### (1) `renderer/engines/cruise/cas-render-pipeline.mjs`
```js
export const CAS_LEVELS = Object.freeze({
  OFF: 'off',
  STANDARD: 'standard',
  TEXT: 'text',
});

export function normalizeCasLevel(raw, fallback = CAS_LEVELS.STANDARD) // -> 'off' | 'standard' | 'text'
export function getCasSharpness(level) // 'off' -> 0, 'standard' -> 0.45, 'text' -> 0.80
export function computeCasCanvasBackingSize({ cssWidth, cssHeight, videoWidth, videoHeight, scaleMode, dpr })
// -> { cssLeft, cssTop, cssWidth, cssHeight, backingWidth, backingHeight }

export function createCasRenderPipeline({
  videoEl,
  canvasEl,
  wrapEl,
  onFallback, // (reason: 'no_webgl2' | 'shader_compile_failed' | 'context_lost') => void
})
// returns:
// {
//   setEnabled(enabled: boolean): boolean,
//   setLevel(level: 'off' | 'standard' | 'text'): void,
//   syncLayout(scaleMode: 'contain' | 'cover' | 'native'): void,
//   getMetrics(): { active: boolean, level: string, lastRenderMs: number, renderedFrames: number, fallbackReason: string | null },
//   dispose(): void,
// }
```

#### (2) `renderer/engines/cruise/static-frame-boost.mjs`
```js
export const STATIC_BOOST_STATES = Object.freeze({
  ACTIVE: 'active',
  STATIC_BOOST: 'static_boost',
  COOLDOWN: 'cooldown',
});

export function createStaticFrameBoostController({
  enterDelayMs = 2000,
  boostFps = 10,         // 8..12fps
  cooldownMs = 1500,
  lowMotionRatio = 0.22,
  wakeMotionRatio = 0.45,
} = {})
// returns:
// {
//   state: { mode, prevScaleDownBy, enteredAtMs, lastWakeAtMs, wakeLatencyMs },
//   isActive(): boolean,   // state.mode === STATIC_BOOST_STATES.STATIC_BOOST
//   setEnabled(enabled: boolean): void,
//   reset(): void,
//   evaluate({
//     nowMs, lastRemoteInputAt, txKbps, txFps, currentTargetKbps, baseMaxKbps,
//     currentScaleDownBy, rttMs, rttLimit, clientJbBloated, effectiveDropped,
//     hostInSecureDesktop, hasActivePeer,
//   }): { actionKind: 'enter_boost' | 'exit_boost' | 'none', targetFps?: number, scaleDownBy?: number, contentHint?: 'detail', reason?: string },
//   notifyInput(nowMs): { shouldWake: boolean, restoreScaleDownBy: number | null },
// }
```

#### (3) `renderer/engines/cruise/codec-capability-probe.mjs`
```js
// 内部使用 `mediaCapabilities.encodingInfo / decodingInfo`（置于 engines/cruise/ 规避 verify-contracts 扫描）
export async function probeHostHardwareVideoEncoders()
// -> Promise<{ hevcHw: boolean, av1Hw: boolean, h264Hw: boolean }>

export async function probeClientHardwareVideoDecoders()
// -> Promise<{ hevcHw: boolean, av1Hw: boolean, h264Hw: boolean }>

export function resolveCruiseSmartCodec({
  smartHevcEnabled = true,
  hostEncoders = null,
  clientDecoders = null,
  runtimeHevcBlocked = false,
} = {})
// -> { codec: 'hevc' | 'h264', reason: 'dual_hw_hevc' | 'user_disabled' | 'host_no_hevc_hw' | 'client_no_hevc_hw' | 'runtime_overload_fallback' }

export function evaluateCruiseHevcOverload({
  activeCodec,       // e.g. 'H265' / 'HEVC' / 'H264'
  powerEfficient,    // boolean | null
  encodeMs,          // number | null
  overloadStreak,    // number
} = {})
// -> { nextStreak: number, shouldFallbackH264: boolean, reason: string | null }
```

### 3.3 桌面端 UI 控件（严格挂载 `.mode-cruise-only`）
- **Viewer 画面弹窗 `#vHudQualityPopover`**（[index.html](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L990-L1052)）：
  - 新增 `.hud-quality-row.mode-cruise-only`：**锐化增强** `#vHudCruiseCasSelect`（`关闭` / `标准锐化（推荐）` / `文字增强`）；
  - 新增 `.hud-quality-row.mode-cruise-only`：**智能省流编码** `#vHudCruiseSmartHevcCheck`（勾选框，默认开启，附小字状态 `#vHudCruiseCodecStatus` 显示当前双端硬编/硬解与实际编码器）。
- **设置页 `#tab-settings` → 「高级编码与省电选项」**（[index.html](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L472-L505)）：
  - 新增 `.toggle-chip.mode-cruise-only`：**静帧清晰度增强** `#enableStaticFrameBoost`（默认勾选，文案：`静帧清晰度增强（阅读静止 2s 自动拉回 1:1 清晰度）`）。
- **音爆模式隔离验证**：切换至 `mach` 模式后，上述控件自动隐藏，CAS 画布立即 `dispose()`，#viewerVideo 100% 直通。

### 3.4 新增单测用例清单（`airdesk-desktop-host/test/run-tests.mjs`）
1. **CAS 纯逻辑测试**：`normalizeCasLevel` 容错、`getCasSharpness` 精确映射（`0 / 0.45 / 0.80`）、`computeCasCanvasBackingSize` 在 `contain` / `cover` / `native` + `dpr=1.5/2.0/3.0`（封顶 `2.0`）下的尺寸精确对齐；
2. **静帧清晰度增强状态机测试**：
   - 静止 ≥ 2s + 低运动（`txKbps=180`）+ 原 `scaleDownBy=1.5` → 返回 `actionKind: 'enter_boost'`, `targetFps: 10`, `scaleDownBy: 1.0`, `contentHint: 'detail'`；
   - 静止 ≥ 2s 但正在播放视频（`txKbps=4500, txFps=30`）→ 返回 `'none'`，绝不误降帧；
   - `static_boost` 期间收到 `notifyInput()` → 立即返回 `shouldWake: true` 并进入 `cooldown`（1.5s 内不抖动重入）；
   - `static_boost` 期间出现 `clientJbBloated: true` → 立即返回 `actionKind: 'exit_boost'` 交还 ABR；
   - `abr-controller.mjs` 传入 `isStaticBoostActive: true` 时不因 10fps 低码率误触发 `step_down`；
   - `getEffectiveCruiseScaleDownBy()` 联动验证：`static_boost` 期间即使 12s 旧节能触发，下发与 `diag:tx` 上报的 `scaleDownBy` 仍保持 `1.0` 而不被打回 `1.5`；
3. **巡航智能 HEVC 决策、过载熔断与双锁重协商测试**：
   - `resolveCruiseSmartCodec` 全矩阵：双端真硬编+硬解 → `'hevc'`；主机无硬编 / 客户端无硬解 / 旧主机 `null` / 开关关闭 / 运行期熔断 → 均安全返回 `'h264'` 并给出准确 `reason`；
   - `evaluateCruiseHevcOverload`：H.265 下连续 3 次 `powerEfficient === false` 或 `encodeMs > 28` 触发 `shouldFallbackH264: true`，H.264 下恒为 `false`；
   - `renegotiateCruiseCodecFallback()` 双锁断言：连续收到多次 `diag:tx(codecFallbackReason)` 时仅触发 1 次重协商且不调用 `upgradeDataOnlyToAv()` / 不重复 `addTransceiver`；
4. **红线静态守护断言**：
   - `main.cjs` `enable-features` 包含 `PlatformHEVCDecoderSupport`、`PlatformHEVCEncoderSupport`、`WebRtcAllowH265Send`、`WebRtcAllowH265Receive`，且仅保留唯一一条 `force-fieldtrials` 并包含 `WebRTC-Video-H26xPacketBuffer/Enabled/`（仍满足偶数对与尾 `/` 断言）；
   - `engines/mach/mach-engine.mjs` 零修改校验（`hooks.renderPipeline === null`, `hooks.staticFrameBoost === null`, `allowIdleThrottle() === false`）；
   - `static-frame-boost.mjs`、`cruise-engine.mjs`、`host.js` 中严禁对视频轨赋值 `contentHint = 'motion'`；
   - `theme.css` 的 `#viewerVideo.is-cas-backing` 使用 `opacity: 0.001`（非 `opacity: 0`）；`index.html` 包含 `#viewerCasCanvas`、`#vHudCruiseCasSelect`、`#enableStaticFrameBoost` 且均未破坏现有 DOM 断言。

### 3.5 Batch 1 验收门禁命令与真机指标
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
node d:\GAME\desktop\protocol\lint-ui.mjs
node d:\GAME\desktop\airdesk-desktop-host\test\run-tests.mjs
```
- **桌面真机验收指标**：
  - 巡航 3 Mbps 1080p 下打开 VS Code / 网页小字：切换 `关闭 → 标准锐化 → 文字增强` 清晰度阶梯提升，DevTools 观测 CAS 单帧渲染耗时 `< 1ms`；
  - 手动弱网下触发 `scaleDownBy=1.5` 后停手 2 秒，画面自动拉回 `1.0` 且 `fps` 收敛至 `10fps`；移动鼠标瞬间 `< 50ms` 恢复常规帧率无发粘；
  - 切至音爆模式后 `#viewerCasCanvas` 隐藏且 WebGL 上下文已释放。

---

## 4. Batch 2｜Android 原生端：Impeller CAS 锐化 + 巡航 HEVC 省流 + 控件

> **本批目标**：在 Android 端按经过验证的 Impeller `ImageFilter.shader` + Skia 自动降级双路径落地巡航锐化能力，打通双端真硬编/真硬解 HEVC 巡航优先逻辑，补全设置页与遥控抽屉巡航控件，并严格守住 `lint-ui.mjs` 全部护栏。

### 4.1 精确改动文件列表
- **新建**：
  1. `airdesk-android/shaders/cas_sharpen.frag`（Impeller 兼容 5-tap AMD CAS GLSL，含 `IMPELLER_TARGET_OPENGLES` Y 轴翻转）
  2. `airdesk-android/lib/services/engines/cruise_cas_shader.dart`（着色器加载缓存、能力探测、`CruiseCasLevel` 枚举与安全熔断）
  3. `airdesk-android/test/cruise_quality_test.dart`（`v0.26.0` 巡航画质拔高专属单测与 Widget 测试）
- **修改**：
  4. `airdesk-android/pubspec.yaml`（在 `flutter:` 下新增 `shaders: - shaders/cas_sharpen.frag`）
  5. `airdesk-android/lib/models/airdesk_models.dart`（新增 `enum CruiseCasLevel { off, standard, text }`、`HostVideoEncoders` 模型；`SessionTelemetry` 补充 `staticBoostActive`、`codecFallbackReason`）
  6. `airdesk-android/lib/services/storage_service.dart`（新增独立 Key：`cruise_cas_level` 默认 `'off'`、`cruise_smart_hevc_enabled` 默认 `true`，兼容迁移旧 `prefer_hevc`）
  7. `airdesk-android/lib/services/engines/stream_engine.dart` & `airdesk-android/lib/services/engines/cruise_engine.dart`（扩展 `CruiseStreamEngine`：`resolveSmartCodec()` 接入双端真硬编/硬解与门、`patchOfferSdp()` 支持智能 HEVC 决策、`buildPolicyPayload()` 透传 `cruiseSmartCodec`；**严禁改动 `mach_engine.dart`**）
  8. `airdesk-android/lib/services/webrtc_session_service.dart`（解析 `client:approved` 与 `session:engine_ready` 中的 `hostVideoEncoders`；处理 `diag:tx` 中的 `staticBoostActive` 与 `codecFallbackReason`，新增带 `runtimeHevcBlocked` + `codecFallbackInFlight` 双锁的专用 `renegotiateCruiseCodecFallback()` 完成单次 H.264 回退重协商）
  9. `airdesk-android/lib/widgets/stage/stage_video_layer.dart`（巡航模式接入 `CruiseCasShader` 的 `ImageFiltered` 包裹与 Skia `FilterQuality.high` 降级；音爆模式 100% 直通 `Texture`）
  10. `airdesk-android/lib/widgets/home/home_settings_sheet.dart`（`if (_engineMode == EngineMode.cruise)` 区域升级为「智能省流编码（自动优先 HEVC）」开关 + 本机/主机硬解摘要 + 「巡航 GPU 锐化」三档选择器）
  11. `airdesk-android/lib/widgets/stage/stage_overlays.dart` & `airdesk-android/lib/pages/remote_stage_page.dart`（巡航模式 `StageControlDrawer` 新增 CAS 锐化三档即时切换与智能 HEVC 开关，接通 `StageVideoLayer`）

### 4.2 核心函数与组件接口签名

#### (1) `airdesk-android/shaders/cas_sharpen.frag`（严格 Impeller 规范）
```glsl
#include <flutter/runtime_effect.glsl>

uniform vec2 uSize;        // 必须为第 1 个 uniform，由 Impeller 自动注入纹理像素尺寸
uniform float uSharpness;  // 0.0 / 0.45 / 0.80
uniform sampler2D uTexture;// 由 ImageFilter.shader 自动绑定输入层

out vec4 fragColor;

void main() {
  vec2 safeSize = max(uSize, vec2(1.0));
  vec2 uv = FlutterFragCoord().xy / safeSize;
  #ifdef IMPELLER_TARGET_OPENGLES
  uv.y = 1.0 - uv.y;
  #endif
  vec2 px = 1.0 / safeSize;
  vec4 center = texture(uTexture, uv);
  vec3 b = texture(uTexture, uv + vec2(0.0, -px.y)).rgb;
  vec3 d = texture(uTexture, uv + vec2(-px.x, 0.0)).rgb;
  vec3 e = center.rgb;
  vec3 f = texture(uTexture, uv + vec2(px.x, 0.0)).rgb;
  vec3 h = texture(uTexture, uv + vec2(0.0, px.y)).rgb;

  vec3 mn = min(e, min(min(b, d), min(f, h)));
  vec3 mx = max(e, max(max(b, d), max(f, h)));
  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-5)), 0.0, 1.0));
  float peak = uSharpness <= 0.001
      ? 0.0
      : -1.0 / mix(8.0, 5.0, clamp(uSharpness, 0.0, 1.0));
  vec3 w = amp * peak;
  vec3 outRgb = clamp((e + (b + d + f + h) * w) / (1.0 + 4.0 * w), 0.0, 1.0);
  fragColor = vec4(outRgb, center.a);
}
```
> **Impeller 防坑自检**：无 `layout(location=...)`；`uSize`、`uSharpness`、`uTexture` 全部在 `main()` 实际使用；含 `#ifdef IMPELLER_TARGET_OPENGLES` Y 轴保护。

#### (2) `airdesk-android/lib/services/engines/cruise_cas_shader.dart`
```dart
enum CruiseCasLevel {
  off('off', '关闭', 0.0),
  standard('standard', '标准锐化', 0.45),
  text('text', '文字增强', 0.80);
  ...
}

class CruiseCasShaderController {
  static bool get isShaderSupported => ui.ImageFilter.isShaderFilterSupported;
  bool get isReady;
  bool get hasFailed;
  String? get fallbackReason;

  Future<bool> ensureLoaded(); // FragmentProgram.fromAsset('shaders/cas_sharpen.frag')，失败自动熔断
  ui.ImageFilter? buildImageFilter(CruiseCasLevel level); // 复用 FragmentShader，仅更新 setFloat(2, level.sharpness)
  void dispose(); // 释放 FragmentShader
}
```
> **注意 Uniform 索引**：`uSize` 为 `vec2` 占 float index `0, 1`（引擎自动填充），`uSharpness` 为 float index `2`；更新强度只需 `shader.setFloat(2, level.sharpness)`。

#### (3) `CruiseStreamEngine` 扩展（`airdesk-android/lib/services/engines/cruise_engine.dart`）
```dart
class CruiseCodecDecision {
  final String codec;   // 'hevc' | 'h264'
  final String reason;  // 'dual_hw_hevc' | 'user_disabled' | 'host_no_hevc_hw' | 'client_no_hevc_hw' | 'runtime_overload_fallback'
  const CruiseCodecDecision({required this.codec, required this.reason});
}

CruiseCodecDecision resolveSmartCodec({
  required bool smartHevcEnabled,
  required HostVideoEncoders? hostEncoders,
  required VideoDecoderCapabilities clientDecoders,
  bool runtimeHevcBlocked = false,
});
```

### 4.3 新增单测用例清单（`airdesk-android/test/cruise_quality_test.dart`）
1. `CruiseCasLevel` 持久化、解析容错与默认值（`'off'`）测试；
2. `HostVideoEncoders.fromJson` 容错（`null`、缺字段、旧 Host 省略场景默认 `hevcHw: false, h264Hw: true`）；
3. `CruiseStreamEngine.resolveSmartCodec` 全矩阵：双端真硬编+硬解 → `'hevc'`；任一端缺失或运行期过载熔断或关闭开关 → `'h264'`；
4. `CruiseStreamEngine.patchOfferSdp` 依据 `resolveSmartCodec` 正确将 HEVC 或 H.264 置顶，且保持 `playout-delay` 扩展与 RTX 绑定不丢；
5. `StageVideoLayer` Widget 回归测试：
   - 音爆模式（`engineMode: EngineMode.mach`）下即使传入 `casLevel: CruiseCasLevel.text` 也不挂载 `ImageFiltered`；
   - `casLevel == CruiseCasLevel.off` 或 `shaderFilter == null`（Skia 降级路径）下直出 `Texture` 不抛异常；
6. 护栏校验：所有新增 `.dart` 文件含 `// ignore: deprecated_member_use`（若导入 `material.dart`）且无旧 Slate 色值。

### 4.4 Batch 2 验收门禁命令与真机指标
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
node d:\GAME\desktop\protocol\lint-ui.mjs
cd d:\GAME\desktop\airdesk-android; flutter analyze; flutter test
```
- **Android 真机验收指标**：
  - 支持 Impeller 的 Android 10+ 真机（如高通/天玑 Vulkan 机）在巡航 3 Mbps 下切换 `关闭 / 标准锐化 / 文字增强`：文字边缘清晰度明显提升、无倒立、无黑屏、无明显发热掉帧；
  - 若遇到 Skia 旧机或着色器异常，平滑回退 `FilterQuality.high` 原生 `Texture`，零崩溃；
  - 手机具备 HEVC 硬解 + 主机具备 HEVC 硬编时，巡航自动协商 H.265，同主观清晰度码率较 H.264 降低约 25–35%；切换音爆模式时 100% 沿用音爆独立参数与原生 `Texture`。

---

## 5. Batch 3｜版本号对齐、文档收口与全链路 5/5 门禁

> **本批目标**：完成版本号三处对齐、变更日志与说明文档更新、全量 5/5 自动化门禁收口与跨端真机验收。

### 5.1 精确改动文件列表
1. `airdesk-desktop-host/package.json`（`"version": "0.26.0"`）
2. `airdesk-desktop-host/renderer/index.html`（`#appVersionBadge` 更新为 `v0.26.0`）
3. `airdesk-android/pubspec.yaml`（`version: 0.26.0+2600`）
4. `CHANGELOG.md`（新增 `## [v0.26.0]` 章节）
5. `README.md` & `README.zh-CN.md`（补充巡航模式 GPU 锐化、静帧清晰度增强与智能 HEVC 省流说明）

### 5.2 全量 5/5 自动化验收门禁命令
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
node d:\GAME\desktop\protocol\lint-ui.mjs
node d:\GAME\desktop\airdesk-desktop-host\test\run-tests.mjs
node d:\GAME\desktop\airdesk-relay-server\test\smoke.mjs
cd d:\GAME\desktop\airdesk-android; flutter analyze; flutter test
```

### 5.3 真机联调必验矩阵（6 项）

| # | 验收场景 | 量化通过标准 |
| :---: | :--- | :--- |
| 1 | **桌面端巡航 WebGL2 CAS 锐化** | 巡航 2.5–6 Mbps 下阅读 IDE 代码与网页小字，切换 `关闭 / 标准锐化 / 文字增强` 清晰度阶梯提升；单帧渲染耗时 `< 1ms`；`contain / cover / native`、缩放、全屏、独立窗口及高 DPI 下鼠标点击命中 0 偏差；模拟 `webglcontextlost` 瞬时回退原生 `<video>` 无黑屏。 |
| 2 | **Android 端巡航锐化与降级** | Impeller 真机开启 `标准锐化` / `文字增强` 画面正向清晰无黑屏、帧率稳定；非 Impeller / Skia 环境自动走 `FilterQuality.high` 无 `UnsupportedError` 崩溃。 |
| 3 | **主机静帧清晰度增强与瞬时唤醒** | 弱网降采样至 `1.5x` 后停手阅读 2 秒内，`scaleResolutionDownBy` 优先回弹至 `1.0`、`fps` 收敛至 `10fps`、`contentHint` 保持 `detail`；动鼠/敲键 `< 50ms` 恢复常规帧率无发粘；放手播放全屏视频时不误降帧；不触发旧 ABR 降码死锁。 |
| 4 | **双端真硬编 + 真硬解智能 HEVC** | 主机 NVENC/QSV/AMF HEVC 硬编 + 客户端 HEVC 硬解均就绪时，巡航默认自动协商 HEVC（同画质省流 ~30%）；任一端缺硬件支持或旧版主机接入时透明走 H.264；模拟 HEVC 软编/过载 6s 自动熔断回退 H.264 并给用户可读提示。 |
| 5 | **音爆模式零侵入与零回归** | `git diff` 确认 `engines/mach/` 业务逻辑零改动；音爆 60–120fps / 60–100M / 1:1 锁、双端斜线大圆立绘切换、1 秒热切引擎、中继流量护栏全部 0 回归；音爆开启时 CAS 画布与 Shader 层均处于彻底卸载/旁路状态。 |
| 6 | **跨端版本与兼容闭环** | 三处版本号严格对齐（Desktop `0.26.0` / `index.html` `v0.26.0` / Android `0.26.0+2600`）；`v0.25.0` 旧客户端连 `v0.26.0` 主机、及 `v0.26.0` 客户端连 `v0.25.0` 旧主机均正常串流不报错。 |
