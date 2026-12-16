# AirDesk `v0.24.0` 双模式架构（巡航 · Cruise / 音爆 · Mach）详细执行方案

> **前置基线**：`v0.23.0` 已完成双端 Neutral Obsidian / Clean Paper 视觉统一，且全部 CI 门禁全绿（`protocol/verify-contracts.mjs`、`protocol/lint-ui.mjs`、桌面端 `npm test`、中继 `npm test`、Android `flutter analyze` & `flutter test`）。  
> **目标读者**：本方案为可直接按 Batch 逐文件落地的工程实施蓝图（供 Coding Agent 执行）。  
> **本期平台范围**：Windows Electron 桌面端（`airdesk-desktop-host`）+ Android 原生 Flutter 端（`airdesk-android`）+ 协议真值表（`protocol/`）+ 中继服务端（`airdesk-relay-server` & 内置托管中继）。Web PWA 一期保持巡航兼容；平板大屏与 macOS 适配归入后续阶段。

---

## 0. 必须死守的 8 条硬红线（动手前必读）

1. **严格零构建 & 静态门禁合规**：
   - 桌面端保持纯原生 HTML / CSS / ESM，不引入 React / Tailwind / 外部字体或图标 CDN；
   - 桌面端所有新增图标（含斜线大圆内的纸飞机/航迹与闪电/激波锥）必须采用内联 `stroke-width="1.75"`、`stroke-linecap="round"`、`stroke-linejoin="round"`、`fill="none"`、`stroke="currentColor"` 线性 `<svg>`，**严禁在任何按钮、标题或斜线大圆内使用 Emoji / Unicode 字符图标**（`protocol/lint-ui.mjs` 强制拦截）；
   - Android 端所有导入 `package:flutter/material.dart` 的新建或修改 `.dart` 文件，必须在 `import` 上一行保留 `// ignore: deprecated_member_use`（`lint-ui.mjs` Rule 5 强门禁）。
2. **协议契约真值表 & `verify-contracts.mjs` 扫描红线**：
   - 新增或修改任何 WebSocket 信令消息类型或 DataChannel `t` 字段，必须先登记到 `protocol/airdesk-protocol.v2.json`；
   - `protocol/verify-contracts.mjs:90` 会扫描 `host.js`、`viewer.js`、`viewer-protocol.mjs`、`signaling-client.mjs`、`lan-server.cjs`、`server.mjs` 中所有对象字面量的 `type: '...'` 属性——**新增任何引擎配置、事件或 UI 对象严禁使用 `type:` 键名**（统一改用 `kind:` / `mode:` / `action:`）；
   - 严禁从子工程运行时 `import` / `require` 仓库根目录 `../protocol/`（破坏 Docker 与 `electron-builder` 隔离构建）。
3. **100% 守住现有静态断言与巡航模式零回归**：
   - 完整保留 `airdesk-desktop-host/test/run-tests.mjs` 的全部 DOM 容器顺序、DOM ID、CSS 选择器与 `host.js` / `main.cjs` 契约；
   - 巡航模式（`cruise`）沿用现存经过验证的视图结构与全部 ID；音爆模式（`mach`）通过独立容器（`.mode-mach-view`）与独立引擎目录（`renderer/engines/mach/`）隔离挂载，严禁删除或重命名现有巡航 DOM ID。
4. **颜色避撞与反 "AI 味" 视觉红线**：
   - 双模式共用 Neutral Obsidian（`#0D0E10`）与 Clean Paper（`#F5F5F7`）中性基底，**禁用冷蓝 Slate 旧色与卡片套卡片**；
   - **严禁与现行警告色 `--warn`（深色 `#EAB308` / 浅色 `#B45309`）撞色**：音爆模式强调色锁定为 **航电琥珀橙（Amber-Orange）**——深色 `#F97316`（文字 `#FDBA74`）、浅色 `#C2410C`（文字 `#C2410C`）；
   - 双端均尊重系统动效偏好（桌面端 `@media (prefers-reduced-motion: reduce)`，Android 端 `MediaQuery.disableAnimationsOf(context)`）。
5. **Electron 33 NVENC 硬编红线**：
   - 音爆引擎在任何场景下**严禁将 `videoTrack.contentHint` 设为 `'motion'`**（已实测在 Electron 33 / Chromium 130 上会关闭 MediaFoundation NVENC 强制回退 OpenH264 软编）；仅允许 `'auto'` 或 `'detail'`。
6. **显式回退原则（绝不静默降糊）**：
   - 当音爆模式遇到主机刷新率封顶（`displayFrequency`）、中继服务端带宽封顶（`relayMaxBitrateKbps`）、或编码器/硬解不支持回退时，必须在 UI 清晰标出实际生效值与原因，严禁静默降级。
7. **按 Batch 推进 + 每批全绿才进下一批**：
   - 执行顺序：**Batch 0（协议 + 中继 + 刷新率底座）→ Batch 1（Windows 桌面端）→ Batch 2（Android 原生端）→ Batch 3（跨端联调与回归验收）**。
8. **严禁触碰无关文件**：
   - 不改动根目录未跟踪 `AirDesk-*.md`、历史 `docs/plan-v0.23*`、不侵入改造内置 Web PWA（保持巡航默认兼容）。

---

## 1. 双端同源视觉 Token 与「斜线分割大圆」规范

### 1.1 模式强调色 Token（桌面 `theme.css` & Android `airdesk_theme.dart`）

| 语义角色 | 巡航 · Cruise（Dark / Light） | 音爆 · Mach（Dark / Light） | 说明 |
| :--- | :--- | :--- | :--- |
| `--accent` / `accent` | `#2F6FEB` / `#1F60D6` | `#F97316` / `#C2410C` | 主按钮、选中态、斜线光带（避开 `--warn` `#EAB308`/`#B45309`） |
| `--accent-hover` | `#3B7BF2` / `#1850B8` | `#FB923C` / `#9A3412` | 悬停/按压态 |
| `--accent-soft` | `rgba(47,111,235,0.15)` / `rgba(31,96,214,0.10)` | `rgba(249,115,22,0.16)` / `rgba(194,65,12,0.10)` | 导航选中底、音爆状态条底 |
| `--accent-border` | `rgba(47,111,235,0.36)` / `rgba(31,96,214,0.30)` | `rgba(249,115,22,0.42)` / `rgba(194,65,12,0.34)` | 强调描边、大圆选中半区边框 |
| `--accent-text` | `#6BA3FF` / `#1F60D6` | `#FDBA74` / `#C2410C` | 强调文字与数字（深浅底均满足 WCAG AA） |
| `--border-focus` | `#2F6FEB` / `#1F60D6` | `#F97316` / `#C2410C` | `:focus-visible` 焦点环 |

> 桌面端通过 `<body data-engine-mode="cruise|mach">` 控制（与现有 `data-theme="dark|light"` 正交组合）；Android 端通过 `buildAirDeskDarkTheme(engineMode: ...)` / `buildAirDeskLightTheme(engineMode: ...)` 驱动 `AirDeskColors`。

### 1.2 「斜线分割大圆」几何与交互规范（双端统一）

- **尺寸**：桌面端 `232×232px`（居中置于 `#tab-settings` 顶部「运行模式」中枢卡）；Android 端 `192×192dp`（自适应小屏不低于 `180dp`，居中置于 `HomeSettingsPage` 顶部）。
- **几何分割**：
  - 斜线方向：**右上 → 左下（`/`，45° 对角线）**；
  - 中缝死区：**`5px` / `5dp` 视觉间隙 + 防误触死区**（点在距对角线垂直距离 `< 6px/dp` 或圆外区域时不触发切换）；
  - **左上扇区（巡航 · Cruise）**：重心位于圆心向左上偏移 `(-0.32R, -0.32R)`，自上而下排布：`20px` 线性纸飞机/航迹图标 → `巡航`（`16px/700`）→ `Cruise`（`11px/500`）→ `省流稳连`（`11px`）；
  - **右下扇区（音爆 · Mach）**：重心位于圆心向右下偏移 `(+0.32R, +0.32R)`，自上而下排布：`20px` 线性激波锥/闪电图标 → `音爆`（`16px/700`）→ `Mach`（`11px/500`）→ `满码原画`（`11px`）。
- **状态动效（克制不廉价）**：
  - 选中侧：向其法线方向微外扩 `3px/dp`（`transform: translate(-3px, -3px)` 或 `translate(3px, 3px)`），填充 `--surface-1` + 极淡 `--accent-soft` 径向高光 + `1.5px` `--accent-border` 描边，斜线边缘呈现 `1.5px` 强调色亮线；
  - 未选中侧：保持原位，填充 `--surface-inset`，文字与图标透明度降至 `0.58`，悬停时平滑提亮至 `0.82`。
- **串流中点击切换**：
  - 若当前无活动远控会话：即时切换模式、落盘配置、全局刷新主视图与强调色；
  - 若当前处于活动远控会话：弹出轻量确认对话框（若同时有活跃 MCP 工具调用，附加提示“当前有正在进行的 AI/MCP 任务，切换会中断该调用”），用户确认后执行 **1 秒无感重建 `StreamEngine`**（保活信令 WS 与信任凭证）。

---

## 2. Batch 0｜协议契约扩展、刷新率透传与中继带宽封顶

> **本批目标**：先把跨端共享的协议真值表、中继服务端带宽封顶、主机真实刷新率探测落稳，确保后续桌面端和 Android 端对接同一套契约。

### 2.1 更新 `protocol/airdesk-protocol.v2.json`

1. **`signaling.shared` 字段与消息扩展**：
   - `host:created.optionalFields` 新增 `"relayMaxBitrateKbps"`；
   - `host:approval_request.optionalFields`（或 `client` 载荷）允许透传 `engineMode`；
   - `host:client_reconnected.optionalFields` 与 `host:client_reattached.optionalFields` 新增 `"engineMode"`；
   - `client:join.optionalFields` 新增 `"engineMode"`（合法值 `'cruise' | 'mach'`，缺省 `'cruise'`）；
   - `client:approved.optionalFields` 新增 `"engineMode"`, `"relayMaxBitrateKbps"`, `"hostDisplayFrequency"`, `"machNegotiated"`；
   - 新增两条共享信令消息（用于串流中保活 WS 的 1 秒无感引擎切换）：
     ```json
     "session:engine_switch": {
       "direction": "client->host",
       "requiredFields": ["engineMode"],
       "optionalFields": ["machConfig", "force", "reason"]
     },
     "session:engine_ready": {
       "direction": "host->client",
       "requiredFields": ["engineMode"],
       "optionalFields": ["ok", "relayMaxBitrateKbps", "hostDisplayFrequency", "reason", "busyMcp"]
     }
     ```
2. **`clientCapabilities` 扩展**：
   - 在 `desktopHost`、`desktopViewer`、`android` 下新增 `"dualEngineMach": "supported"`；在 `webPwa` 下新增 `"dualEngineMach": "na"`。
3. **DataChannel `ctrl-reliable` 字段约定**（复用现有 `displays:list`、`policy`、`diag:tx`，不新增破坏性类型）：
   - `displays:list` 每项新增 `refreshRateHz: number`（整数，`<= 0` 时规范化为 `60`）；
   - `policy` 新增可选字段 `engineMode: 'cruise' | 'mach'`、`startBitrateKbps`、`minBitrateKbps`、`lockNativeResolution: boolean`、`codecPreference: 'auto' | 'hevc' | 'h264' | 'av1'`；
   - `diag:tx` 新增可选字段 `encodeMs: number | null`、`targetFps: number`、`codec: string`、`effectiveBitrateKbps: number`、`capReason: 'relay_cap' | 'codec_fallback' | 'display_hz_cap' | null`。

### 2.2 中继服务端可选带宽封顶与引擎切换透传

1. **`airdesk-relay-server/server.mjs`**：
   - 读取可选环境变量 `RELAY_MAX_BITRATE_KBPS`（仅当为 `1000..200000` 范围内的有效正整数时生效，未配置则为 `null`）；
   - 在 `host:created`（约 `L937`、`L1009`）与所有 `client:approved` 分支（约 `L1190`、`L1395`、`L1463`、`L1514`、`L1549`）中：若配置了 `RELAY_MAX_BITRATE_KBPS`，附带 `relayMaxBitrateKbps`；
   - `client:join` 处理器中规范化 `const engineMode = msg.engineMode === 'mach' ? 'mach' : 'cruise'`，存入待审批/会话上下文并透传至 `host:approval_request` / `host:verify_token` / `host:password_verify` / `host:client_reconnected` / `client:approved`；
   - 在已建立会话的双向透传处，新增对 `session:engine_switch`（`client -> host`）和 `session:engine_ready`（`host -> client`）的权限校验转发（仅允许当前 room 的 `activeClientWs` 与 `hostWs` 互发）。
2. **`airdesk-desktop-host/electron/modules/lan-server.cjs`**：
   - 与 `server.mjs` 保持 100% 镜像逻辑：`client:join` 规范化并透传 `engineMode`（缺省 `'cruise'`），在 `client:approved` 回传 `engineMode`；在活动会话内透传 `session:engine_switch` 与 `session:engine_ready`；
   - `managed-relay.cjs` 支持将可选 `relayMaxBitrateKbps` 通过子进程环境变量 `RELAY_MAX_BITRATE_KBPS` 透传给内置托管中继。
3. **`airdesk-relay-server/test/` 补充单测**：
   - 验证 `RELAY_MAX_BITRATE_KBPS` 在 `host:created` / `client:approved` 中正确下发；
   - 验证 `client:join` 携带 `engineMode: 'mach'` 与缺省（老客户端回退 `'cruise'`）均正确流转；
   - 验证 `session:engine_switch` / `session:engine_ready` 仅在已配对会话双方间转发，未授权 socket 被拦截。

### 2.3 主机显示器真实刷新率探测（含 `0Hz` 兜底）

1. **`airdesk-desktop-host/electron/modules/input-router.cjs`（约 `L90`）**：
   - 构造显示器元数据时新增：
     ```js
     refreshRateHz:
       Number.isFinite(d.displayFrequency) && d.displayFrequency > 0
         ? Math.round(d.displayFrequency)
         : 60,
     ```
2. **`airdesk-desktop-host/electron/main.cjs`（`L1341-L1361`）**：
   - `airdesk:get-screen-sources` 返回对象同步新增 `refreshRateHz`（同样做 `<= 0 -> 60` 兜底）；
   - 在 `L112-L128` 启动参数区补充高帧 CPU 防节流开关：
     ```js
     app.commandLine.appendSwitch('webrtc-max-cpu-consumption-percentage', '100');
     ```

### 2.4 Batch 0 验收门禁
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
npm --prefix d:\GAME\desktop\airdesk-relay-server test
npm --prefix d:\GAME\desktop\airdesk-desktop-host test
```

---

## 3. Batch 1｜Windows / Electron 桌面端双引擎与双视图落地（Phase D1 → D5）

### Phase D1｜建立统一 `StreamEngine` 插槽与独立双引擎模块

在 `airdesk-desktop-host/renderer/engines/` 下新建物理隔离的双引擎模块（**严禁在任何配置对象中使用 `type:` 键名**）：

1. **新建 `renderer/engines/engine-contract.mjs`**：
   - 导出常量 `ENGINE_MODES = Object.freeze({ CRUISE: 'cruise', MACH: 'mach' })`；
   - 导出 `normalizeEngineMode(raw)`（仅认 `'mach'`，其余一律返回 `'cruise'`）；
   - 导出 `clampRefreshFps(requestedFps, displayRefreshRateHz)`（`displayRefreshRateHz <= 0` 视作 `60`，返回 `{ effectiveFps, capped: boolean }`）；
   - 导出 `isEncodeBottlenecked(encodeMs, targetFps)`（当 `encodeMs > (1000 / Math.max(1, targetFps)) * 0.85` 返回 `true`）；
   - 导出工厂函数 `createStreamEngine(mode, deps)`，返回统一契约对象：
     - `mode`: `'cruise' | 'mach'`
     - `resolveBitrateEnvelope({ isRelay, isOverlay, lanNoStun, resolution, fps, requestedMaxKbps, relayMaxBitrateKbps })`
     - `resolveSenderParams({ targetKbps, targetFps })` -> `{ maxBitrate, maxFramerate, scaleResolutionDownBy, degradationPreference }`
     - `patchSdpForEngine(sdp, { startKbps, minKbps, maxKbps, codecPreference })`
     - `evaluateRuntimeGuard(stats)` -> `{ actionKind, nextTargetKbps, nextScaleDownBy, nextFpsCap, reason }`
     - `getJitterProfileKind(latencyMode)` -> `'mach' | 'ultra_low' | 'wan_low' | 'balanced' | 'sharp_text'`
     - `allowIdleThrottle()`: `boolean`
     - `hooks`: `{ renderPipeline: null, staticFrameBoost: null }`（为 Phase 2 巡航画质拔高与 Phase 3 音爆原生管线预留标准插槽）
     - `dispose()`

2. **新建 `renderer/engines/cruise/cruise-engine.mjs`**：
   - 完整封装现有 `createAbrController()`、`computeTieredVideoBitrates()`、`resolvePolicyBitrateCapKbps()` 与空闲降帧逻辑；
   - 保持 100% 现行巡航弱网自愈行为不变，`allowIdleThrottle()` 返回 `true`；
   - 预留 `hooks.renderPipeline` 与 `hooks.staticFrameBoost` 空插槽（Phase 2 无缝挂入）。

3. **新建 `renderer/engines/mach/mach-engine.mjs`**：
   - 定义独立音爆预设表 `MACH_PRESETS`（与 `VIEWER_SCENE_PRESETS` 完全隔离）：
     - `mach_native_60`（PC→PC 默认）：`原生分辨率 · 60fps · max 60000 kbps · start 20000 · min 8000`
     - `mach_high_hz`：`原生分辨率 · <=displayFrequency (90/120fps) · max 80000 kbps · start 25000 · min 10000`
     - `mach_max_100`：`原生分辨率 · <=displayFrequency · max 100000 kbps · start 30000 · min 10000`
     - `mach_relay_capped`（中继/蜂窝护栏“限流档”）：`原生分辨率 · 60fps · max 20000 kbps · start 10000 · min 6000`
   - **Mach Guard 核心实现**：
     - `scaleResolutionDownBy` 恒定锁定 `1.0`，`degradationPreference` 恒定 `'maintain-resolution'`；
     - `allowIdleThrottle()` 恒定返回 `false`（关闭空闲降帧）；
     - 永不主动降 30fps，也不降分辨率；仅在 `relayMaxBitrateKbps` 存在时按 `Math.min(maxKbps, relayMaxBitrateKbps)` 封顶并标注 `capReason = 'relay_cap'`；
     - 码率包络保留 `minKbps` 泄压缓冲（默认 `8000–10000 kbps`，不超过 `maxKbps * 0.6`），允许 WebRTC GCC 在路由器 1–2 秒突发抖动时瞬时泄压并快速回血，避免 NACK 重传风暴撑爆延迟；
     - **严禁**返回或应用 `contentHint: 'motion'`；
     - `getJitterProfileKind()` 恒定返回 `'mach'`。

4. **扩展 `renderer/modules/jitter-buffer-guard.mjs`**：
   - 在 `JITTER_BUFFER_PROFILES` 中新增 `mach` 档：
     ```js
     mach: Object.freeze({
       baseTargetMs: 0,
       softMs: 90,
       hardMs: 190,
       healthyMs: 50,
       softCooldownMs: 4000,
       hardCooldownMs: 10000,
     }),
     ```
   - `evaluate()` 优先使用 `profile.softCooldownMs ?? SOFT_COOLDOWN_MS` 与 `profile.hardCooldownMs ?? HARD_COOLDOWN_MS`，确保巡航原有 4 个档位行为零变化，而音爆档实现“宁丢 1 帧不攒延迟”。

5. **扩展 `renderer/modules/sdp-codec.mjs`**：
   - 新增纯函数 `injectVideoBitrateFmtp(sdp, { startKbps, minKbps, maxKbps })`：针对协商中的首选视频 payload（H.265/HEVC、H.264、AV1）在 `a=fmtp:<pt>` 安全注入 `x-google-start-bitrate`、`x-google-min-bitrate`、`x-google-max-bitrate`（幂等替换已有同名键，不破坏其他 `profile-level-id` 参数）。

### Phase D2｜`host.js` 与 `viewer.js` 接入双引擎、1 秒无感切换与流量护栏

1. **`airdesk-desktop-host/renderer/host.js`**：
   - 将会话内分散的 `abr` / `computeTieredVideoBitrates` / `resolvePolicyBitrateCapKbps` 调用统一委托给当前会话的 `activeSessionEngine = createStreamEngine(sessionEngineMode, ...)`；
   - 收到 `client:join` / `host:client_reconnected` 时，按对端请求的 `engineMode`（缺省 `'cruise'`）创建 `activeSessionEngine`——**绝不修改本机设置的 `localStorage` 模式偏好**；
   - 当本机 UI 停留在 `cruise` 而远端以 `mach` 连接时，在 `#tab-overview` 顶部显示琥珀橙临时状态条 `#hostRemoteMachBanner`（文案：`当前由 [设备名] 以 音爆 · Mach 运行 · XX Mbps`，断开自动隐藏）；
   - `pushDisplaysListToClient()`（`L860`）每项透传 `refreshRateHz`；
   - `diag:tx` 周期上报补充 `encodeMs`、`targetFps`、`codec`、`effectiveBitrateKbps`、`capReason`；
   - 新增 `session:engine_switch` 处理器：
     1. 若存在正在执行的 MCP 工具调用且 `!msg.force`，先回复 `session:engine_ready`（`ok: false, busyMcp: true, engineMode: activeSessionEngine.mode`）；
     2. 否则优雅释放旧 `activeSessionEngine.dispose()` 与旧 `RTCPeerConnection` / DataChannels（**保活信令 WS 与认证状态**），创建新 `activeSessionEngine`，回复 `session:engine_ready`（`ok: true, engineMode, relayMaxBitrateKbps, hostDisplayFrequency`），等待控制端发新 `rtc:offer` 约 1 秒完成重建。

2. **`airdesk-desktop-host/renderer/viewer.js` & `renderer/modules/viewer-protocol.mjs`**：
   - `viewer-protocol.mjs`：`buildViewerJoinPayload()` 新增可选 `engineMode` 与 `clientCapabilities`（包含浏览器实测支持解码器列表 `hevc` / `av1` / `h264`）；`buildViewerPolicyPayload()` 支持附带音爆参数（`engineMode`、`startBitrateKbps`、`minBitrateKbps`、`lockNativeResolution`、`codecPreference`）；
   - `viewer.js`：
     - 读取并维护本地 `localStorage['airdesk.engineMode']`（默认 `'cruise'`），独立持久化音爆偏好 `localStorage['airdesk.machPrefs']`（不覆盖巡航 `viewerPrefs`）；
     - 收到 `displays:list` / `client:approved` 后记录 `hostDisplayRefreshHz` 与 `relayMaxBitrateKbps`，动态刷新音爆面板可解锁帧率档位（`<= hostDisplayRefreshHz`）与码率上限标签；
     - 收到 `diag:tx` 后驱动音爆 HUD 仪表：当 `isEncodeBottlenecked(diag.encodeMs, diag.targetFps)` 为真时，给 `#vMachHudEncodeMs` 挂 `.is-bottleneck` 红色告警态并提示“主机显卡编码耗时逼近帧间隔”；
     - 实现 **音爆三态链路感知流量护栏**：在 ICE 选中候选对后调用 `classifyCandidatePairPath()`：
       - `直连 P2P` / `Tailscale/虚拟网`：直接全速放行；
       - `TURN 中继`（且未关闭“中继下提醒”开关）：立即弹出 `#vMachTrafficGuardBanner`（显示估算 `Math.round(targetKbps * 60 / 8 / 1024)` MB/分钟 + 三选一按钮：`继续满血音爆` / `音爆限流档 (20M)` / `切回巡航`）；
     - 实现串流中切换引擎流程：用户点击斜线大圆并确认后，发送 `session:engine_switch` → 收到 `session:engine_ready`（若 `busyMcp: true` 弹出二次确认“中断在途 MCP 任务并切换”）→ 销毁旧 PC/DC → 重建新 `StreamEngine` 并发起新 `rtc:offer`。

### Phase D3｜双模式主题 Token 与设置页「斜线分割大圆」中枢

1. **`airdesk-desktop-host/renderer/theme.css`**：
   - 新增 `[data-theme="dark"][data-engine-mode="mach"]` 与 `[data-theme="light"][data-engine-mode="mach"]` 变量覆写（严格使用 §1.1 航电琥珀橙色值，不修改 `--warn`）；
   - 新增斜线大圆样式 `.engine-slash-hub`、`.engine-slash-svg`、`.slash-sector`、`.slash-sector.is-active`、`.slash-seam-glow`、`.mode-badge`、`.mach-remote-banner`、`.mach-traffic-guard`、`.mach-hud-bar`、`.mach-encode-warn`；
   - 通过 `body[data-engine-mode="cruise"] .mode-mach-only { display: none !important; }` 与 `body[data-engine-mode="mach"] .mode-cruise-only { display: none !important; }` 实现干净的视图切换（**注意：不得用 `display:none` 破坏现存 `run-tests.mjs` 断言的必留容器与 ID**）。

2. **新建 `airdesk-desktop-host/renderer/modules/mode-switcher-ui.mjs`**：
   - 独立封装斜线大圆交互控制器：处理 SVG 两扇区点击、键盘 `ArrowLeft/ArrowRight/Enter/Space` 切换、斜线 `5px` 死区坐标过滤、同步 `<body data-engine-mode>`、派发模式切换事件与串流中确认弹窗。

3. **`airdesk-desktop-host/renderer/index.html`**：
   - 在 `<section id="tab-settings">` 最顶部（现有「视频采集与编码策略」卡片之前）插入 `#engineModeHubCard`：
     - 内含 `232×232px` SVG 斜线分割大圆（`#btnModeCruise` 左上 + `#btnModeMach` 右下，内联 `stroke-width="1.75"` 纸飞机与激波锥图标，零 Emoji）；
     - 下方两行安静的 `.setting-row`：音爆中继/高耗流提醒开关 `#chkMachTrafficGuard` + 当前模式一句话状态说明；
   - 在侧栏 `AirDesk` 标题旁增加轻量模式角标 `#sidebarEngineBadge`（`巡航` / `音爆`）；
   - 在 `<section id="tab-overview">` 顶部增加 `#hostRemoteMachBanner`（默认隐藏）与 `.mode-mach-only` 音爆就绪仪表卡 `#machOverviewHeroCard`（展示本机显卡硬编就绪、当前显示器刷新率 `Hz`、直连链路状态、音爆默认发射参数）；
   - 在 `#tab-viewer` 中：
     - 保留全部现有巡航 HUD ID（零删除、零改名）；
     - 新增 `.mode-mach-only` 音爆专属画质控制区 `#vMachControlStrip`（`1:1 原生锁` 只读徽标、刷新率联动 `60 / 90 / 120fps` 切换器、`40 / 60 / 80 / 100M` 码率档位、编码偏好 `HEVC / H.264 / AV1` + 显式回退/中继封顶原因胶囊 `#vMachCapBadge`）；
     - 新增音爆专属极简遥测条 `#vMachHudTelemetry`（`#vMachHudBitrate`、`#vMachHudFps`、`#vMachHudEncodeMs`、`#vMachHudRtt`、`#vMachHudDrops`）及 `#vMachTrafficGuardBanner`。

### Phase D4｜桌面端自动化测试扩充（`airdesk-desktop-host/test/run-tests.mjs`）

在保留全部既有测试基础上，新增至少 8 组回归用例：
1. `engine-contract.mjs`：`normalizeEngineMode` 容错、`clampRefreshFps(120, 0)` 回退 `60`、`isEncodeBottlenecked(7.5, 120)` 准确告警；
2. `mach-engine.mjs`：`scaleResolutionDownBy === 1.0`、`degradationPreference === 'maintain-resolution'`、`allowIdleThrottle() === false`、`minKbps` 保留泄压下限、`relayMaxBitrateKbps` 严格封顶并输出 `capReason: 'relay_cap'`；
3. `sdp-codec.mjs`：`injectVideoBitrateFmtp` 幂等写入 `x-google-start-bitrate` / `x-google-min-bitrate` / `x-google-max-bitrate`；
4. `jitter-buffer-guard.mjs`：`mach` 档 `softMs: 90` 触发软排空、且不污染 `ultra_low` / `balanced` 原档位；
5. `viewer-protocol.mjs`：`buildViewerJoinPayload({ engineMode: 'mach' })` 正确序列化，未传时默认省略以保老端兼容；
6. NVENC 红线断言：`renderer/engines/mach/mach-engine.mjs` 与 `host.js` 中严禁向视频轨写入 `contentHint = 'motion'`；
7. 静态 UI 契约断言：`index.html` 包含 `#engineModeHubCard`、`#btnModeCruise`、`#btnModeMach`、`#hostRemoteMachBanner`、`#vMachTrafficGuardBanner`；`theme.css` 包含 `[data-engine-mode="mach"]` 且 `#F97316` / `#C2410C` 不与 `--warn` 冲突；
8. 串流中切换消息契约：`verify-contracts.mjs` 全绿。

### Phase D5｜Batch 1 验收门禁
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
node d:\GAME\desktop\protocol\lint-ui.mjs
npm --prefix d:\GAME\desktop\airdesk-desktop-host test
```

---

## 4. Batch 2｜Android 原生端（Flutter + Kotlin）双引擎与双视图落地（Phase A1 → A4）

### Phase A1｜模型、持久化与双模式主题底座

1. **`airdesk-android/lib/models/airdesk_models.dart`**：
   - 新增 `enum EngineMode { cruise, mach }` 及序列化/反序列化辅助函数 `parseEngineMode(String?)` / `serializeEngineMode(EngineMode)`；
   - 新增不可变配置类 `MachConfig`：`targetFps`（默认 `60`）、`maxBitrateKbps`（默认 `40000`，范围 `20000..80000`）、`startBitrateKbps`（默认 `15000`）、`minBitrateKbps`（默认 `8000`）、`codecPreference`（`'auto' | 'hevc' | 'h264' | 'av1'`）；
   - 新增 `VideoDecoderCapabilities`（`hevcHw: bool`, `av1Hw: bool`, `h264Hw: bool`, `maxFps: int`, `maxBitrateKbps: int`）；
   - 扩展 `HostDisplayInfo` 新增 `final int refreshRateHz`（解析 `json['refreshRateHz']`，`<= 0` 回退 `60`）。
2. **`airdesk-android/lib/services/storage_service.dart`**：
   - 新增独立持久化 Key：`engine_mode`（默认 `'cruise'`）、`mach_config_json`（与巡航 `scene_preset` 完全隔离）、`mach_traffic_guard_enabled`（默认 `true`）。
3. **`airdesk-android/lib/theme/airdesk_theme.dart` & `lib/main.dart`**：
   - 在 `AirDeskColors` 中新增 `darkMach`（`accent: Color(0xFFF97316)`, `accentSoft: Color(0x29F97316)`, `accentText: Color(0xFFFDBA74)`）与 `lightMach`（`accent: Color(0xFFC2410C)`, `accentSoft: Color(0x1AC2410C)`, `accentText: Color(0xFFC2410C)`），保持 `warn`（`0xFFEAB308` / `0xFFB45309`）不动；
   - `buildAirDeskDarkTheme({EngineMode engineMode = EngineMode.cruise})` 与 `buildAirDeskLightTheme({EngineMode engineMode = EngineMode.cruise})` 按模式选用对应配色；
   - `main.dart` 增加 `final ValueNotifier<EngineMode> _engineMode = ValueNotifier<EngineMode>(EngineMode.cruise)`，与 `_themeMode` 并联驱动 `MaterialApp` 与 `HomeConnectPage`。

### Phase A2｜Kotlin 硬解能力探测 + Dart 双引擎隔离与流量护栏

1. **`airdesk-android/android/app/src/main/kotlin/.../MainActivity.kt` & `lib/services/native_bridge.dart`**：
   - 在既有 MethodChannel 上新增两个只读查询方法：
     - `getVideoDecoderCapabilities`：通过 Android `MediaCodecList(MediaCodecList.REGULAR_CODECS)` 探测本机硬件解码器（排除 `c2.android.*` / `OMX.google.*` 软解），返回 `hevcHw`、`av1Hw`、`h264Hw` 及 `VideoCapabilities` 最大支持帧率/码率；
     - `isOnCellularNetwork`：通过 `ConnectivityManager` + `NetworkCapabilities.hasTransport(TRANSPORT_CELLULAR)` 判断当前活跃默认网是否走蜂窝流量（不误判 USB/Wi-Fi 热点直连）。
2. **新建 `airdesk-android/lib/services/engines/`**：
   - `stream_engine.dart`：定义抽象接口 `AndroidStreamEngine`（`mode`, `buildPolicyPayload`, `patchOfferSdp`, `jitterProfile`, `resolveEffectiveCaps`）；
   - `cruise_engine.dart`：承接现行巡航 `ScenePreset` 与 `JitterBufferProfile.lan / wan` 逻辑；
   - `mach_engine.dart`：实现 Android 音爆一期策略：
     - 默认原生/2K `60fps`、`35–40 Mbps` 上限（`15M` 起跳、`8M` 泄压底），手动可调至 `60–80 Mbps`；
     - 根据 `VideoDecoderCapabilities` 显式校验编码器：若用户选 HEVC/AV1 但本机无硬解，自动回退 H.264 并设置 `fallbackReason = '设备无 HEVC/AV1 硬解，已显式回退 H.264'`；
     - 结合主机 `refreshRateHz` 与 `relayMaxBitrateKbps` 做上限裁剪并输出可读原因。
3. **`airdesk-android/lib/services/jitter_buffer_guard.dart`**：
   - 在 `JitterBufferProfile` 新增 `static const mach = JitterBufferProfile(softMs: 90, hardMs: 190, healthyMs: 50);`；
   - `evaluate()` 新增可选参数 `JitterBufferProfile? profileOverride` 及可配置冷却（`mach` 使用 `4000ms` 软冷却、`10000ms` 硬冷却）。
4. **`airdesk-android/lib/services/sdp_helper.dart` & `webrtc_session_service.dart`**：
   - `sdp_helper.dart` 新增 `injectBitrateFmtp(sdp, startKbps, minKbps, maxKbps)`（与桌面端对齐）；
   - `webrtc_session_service.dart`：
     - `client:join` 携带 `engineMode` 与 `clientCapabilities`（含 `hevcHw` / `av1Hw`）；
     - 解析 `client:approved` 中的 `engineMode`、`relayMaxBitrateKbps`、`hostDisplayFrequency` 以及 `displays:list` 中的 `refreshRateHz`、`diag:tx` 中的 `encodeMs` / `targetFps` / `codec` / `capReason`；
     - 新增 `switchEngineMode(EngineMode target, {bool force = false})`：走 `session:engine_switch` → `session:engine_ready` 1 秒重建 PC/DC，保活 WS 与信任会话；
     - 音爆模式下，在连接前/选路后检测 `isOnCellularNetwork` 或 `candidateType == 'relay'`：触发 `machTrafficGuardPrompt` 状态流，交由 UI 弹出三选一护栏（`继续满血音爆` / `音爆限流档 20M` / `切回巡航`）。

### Phase A3｜Android「斜线分割大圆」组件与双模式主视图 / 遥测 HUD

1. **新建 `airdesk-android/lib/widgets/home/engine_mode_slash_circle.dart`**：
   - `192×192dp`（屏幕宽度 `< 360dp` 时缩至 `180dp`）响应式大圆组件；
   - `CustomClipper<Path>` 裁剪左上（巡航）与右下（音爆）双扇区，中缝保留 `5dp` 间隙；
   - 手势命中校验：计算触点到圆心距离 `r <= R` 且到 `/` 对角线法向距离 `>= 6dp` 才响应对应扇区，杜绝拇指误触；
   - 自绘极简线性图标（纸飞机/航迹 & 闪电/激波锥）+ 选中微外扩 `3dp` 动画（`MediaQuery.disableAnimationsOf(context)` 为真时关闭过渡动画）+ `Semantics` 语义标签。
2. **接入 `lib/widgets/home/home_settings_sheet.dart`（`HomeSettingsPage`）**：
   - 页面最顶部置入「运行模式」分区，居中展示 `EngineModeSlashCircle`；
   - 下方按当前模式条件展示对应专属设置项（巡航显示默认场景预设；音爆显示默认帧率/码率上限、编码偏好与「蜂窝网/中继下总是提醒」开关）；共享设置（外观主题、电池优化、代理/中继高级配置）保持不动。
3. **双视图差异化改造**：
   - **`lib/pages/home_connect_page.dart`**：
     - 顶栏 `AirDesk` 旁展示模式轻量角标（`巡航` / `音爆`）；
     - 首页顶部按模式切换主舞台头卡：巡航维持现行极简「我的电脑」直接呈现；音爆在「我的电脑」上方增加紧凑的「音爆发射台」状态条（展示本机硬解能力摘要、目标码率/帧率档位，点击直达音爆参数）；
     - `device_book_section.dart` 保持单层列表结构不变，跟随主题强调色自动换肤。
   - **`lib/pages/remote_stage_page.dart`、`lib/widgets/stage/stage_telemetry_hud.dart`、`lib/widgets/stage/stage_overlays.dart`**：
     - 音爆模式遥测 HUD 展示：`实时 Mbps · 真实 FPS · encodeMs（超过帧间隔 85% 标红）· RTT · 1:1 锁` 及显式封顶/回退提示徽标；
     - 遥控侧边抽屉在音爆模式下替换为专属画质面板（`1:1 原生锁`、`<= refreshRateHz` 帧率胶囊、`20–80 Mbps` 码率滑块、编码选择、以及「切回巡航」快捷入口）；
     - 挂载音爆蜂窝/中继三选一流量护栏底部弹层与 1 秒热切模式过渡遮罩。

### Phase A4｜Android 自动化测试与门禁

在 `airdesk-android/test/` 新增单测文件 `dual_mode_engine_test.dart`：
1. `EngineMode` 与 `MachConfig` 持久化/序列化与老配置默认值迁移测试；
2. `MachEngine`：验证 `refreshRateHz <= 0` 回退 `60`、`relayMaxBitrateKbps` 封顶、无 HEVC 硬解显式回退 H.264 并输出原因；
3. `JitterBufferGuard`：验证 `JitterBufferProfile.mach`（`90ms / 190ms`）行为且不影响 `lan / wan` 档；
4. `EngineModeSlashCircle` Widget 测试：验证点左上切 `cruise`、点右下切 `mach`、点对角线中缝死区不触发切换；
5. 主题色断言：`AirDeskColors.darkMach` / `lightMach` 的 `accent` 不等于 `warn`。

### Batch 2 验收门禁
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
node d:\GAME\desktop\protocol\lint-ui.mjs
cd d:\GAME\desktop\airdesk-android; flutter analyze; flutter test
```

---

## 5. Batch 3｜全链路门禁与真机验收清单

### 5.1 自动化门禁（必须 5/5 全绿）
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
node d:\GAME\desktop\protocol\lint-ui.mjs
npm --prefix d:\GAME\desktop\airdesk-desktop-host test
npm --prefix d:\GAME\desktop\airdesk-relay-server test
cd d:\GAME\desktop\airdesk-android; flutter analyze; flutter test
```

### 5.2 真机联调必验矩阵（7 项）

| # | 验收场景 | 预期通过标准 |
| :--- | :--- | :--- |
| 1 | **设置页斜线大圆切换（桌面 + Android）** | `/` 斜线左上巡航、右下音爆；选中态微外扩高亮、未选中侧压暗；中缝 `5px/dp` 不误触；深/浅双主题下音爆琥珀橙（`#F97316`/`#C2410C`）与警告黄清晰区分，主界面与 HUD 实时联动。 |
| 2 | **PC → PC 音爆局域网满血推流** | 锁定原生 1:1 分辨率不降采样、走 NVENC 硬编（`powerEfficientEncoder: true`，绝不回退软编）、高刷屏解锁 90/120fps（60Hz 屏不虚高解锁）、`60–100M` 码率稳定、`encodeMs` 超阈值标红提示、无 400ms+ 延迟堆积。 |
| 3 | **Android → PC 音爆推流与硬解探测** | 默认 `35–40M · 60fps`，可手动拉至 `60–80M`；遇到不支持 AV1/HEVC 硬解机型明确提示显式回退，绝不静默卡死或降糊。 |
| 4 | **双端模式主权（电脑巡航 + 手机音爆）** | 手机以音爆连接时，电脑端自动拉起 `MachEngine` 服务该会话；电脑自身设置仍保持巡航，仅在被控总览顶部显示琥珀橙临时运行条，断开自动消失。 |
| 5 | **串流中 1 秒无感切换引擎** | 巡航 ↔ 音爆互切时弹出确认（MCP 活跃时附加提醒），无需重输 PIN/密码，约 1–2 秒内销毁旧引擎并拉起新引擎恢复画面与键鼠。 |
| 6 | **双重流量与带宽护栏** | 局域网/USB/Tailscale 直连零打扰；手机 5G 或公网 TURN 中继弹出估算 `MB/分钟` 三选一护栏；中继设置 `RELAY_MAX_BITRATE_KBPS=20000` 时音爆端自动封顶 `20M` 并明确标注原因。 |
| 7 | **向后兼容与巡航零回归** | 不携带 `engineMode` 的旧端与 Web PWA 均自动落入巡航模式；巡航原有弱网 ABR、隐私幕布、文件快传、动态分辨率 15 秒回滚与本地 MCP 全部正常。 |
