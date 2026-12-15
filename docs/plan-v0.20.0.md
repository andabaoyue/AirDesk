# AirDesk `v0.20.0` 实施方案：手机连电脑专版（Android → PC 全面拉齐与小屏专精）

> **迭代节奏与版本定位（已拍板定稿）**：
> - **本批（`v0.20.0` · 手机控电脑专版）**：`Milestone 0`（协议最小补齐 + Relay `macAddress` 透传）→ `Phase A1`（P0 稳定性、硬编保活与协议能力拉齐）→ `Phase A2`（P1 小屏触控手感与竖屏应急模式）。借本批将 Android 端从 `v0.12.1` 直接拉齐至 **`v0.20.0`**（`0.20.0+2000`），终结双端版本割裂。
> - **下一批（`v0.21.0` · 电脑控电脑专版）**：待本批 Android 真机稳定发布后单独推进（桌面端专属协议字段 `x1/x2`、`display:*`、`sys:power` 届时再注册，**本批不引入任何闲置 schema**；已拍板范围见文末附录）。

---

## 0. 全局红线、前置整理与验收门禁

1. **工作区未提交变更处理**：当前仓库已有 `airdesk-desktop-host/renderer/theme.css` 与 `airdesk-desktop-host/renderer/viewer.js` 的 `saved-host-item` UI 修复在工作区未提交。执行 M0 前请勿回滚或混改这两处 UI 变更（建议先单独核验/提交或保持干净隔离）。
2. **协议严格向后兼容（`protoVersion = 2`）**：
   - 不升级 `protoVersion`，老版 Host / Relay / Client 均自动忽略新增可选字段；
   - 严守 `protocol/verify-contracts.mjs` 契约扫描红线：不在 `host.js` / `viewer.js` 中新增未在 `airdesk-protocol.v2.json` 登记的 `type: '...'` 字面量。
3. **硬编保活红线**：Android 端彻底移除会触发 Windows Electron 回退 OpenH264 软编的 `contentHint: 'motion'` 与已废弃 `900p` 预设。
4. **安全与隐私红线**：
   - `ephemeral`（一次性临时协助）会话**严禁下发 `macAddress`**、严禁开启隐私幕布、严禁写入剪贴板/文件；
   - Android 端严禁后台静默偷读剪贴板（规避 Android 12+ 系统隐私弹窗），改为显式按钮 + `airdesk-relay://` Intent 唤起 + 手动输入框兜底；
   - Android 端 PNG 剪贴板 `FileProvider` 缓存**仅保留最新 1 张**，并在断连 / 退出 App 时强制清理磁盘缓存。
5. **每阶段必须全绿的自动化验收门禁**：
   ```powershell
   node d:\GAME\desktop\protocol\verify-contracts.mjs
   npm --prefix d:\GAME\desktop\airdesk-relay-server test
   npm --prefix d:\GAME\desktop\airdesk-desktop-host test
   ```
   Android 端门禁（A1 / A2 完成后必跑）：
   ```powershell
   Push-Location d:\GAME\desktop\airdesk-android
   flutter analyze
   flutter test
   Pop-Location
   ```

---

## Milestone 0｜协议 v2 最小收口与 Relay `macAddress` 透传

> **目标**：仅补齐本批 Android 端必需的 2 处跨端契约（不提前塞入 `v0.21.0` 桌面端字段），确保无论首次通过局域网还是公网中继配对，受信任设备都能拿到目标主机物理 MAC 地址，且 `diag:rx` 的 `jbBloated` 协议口径对齐。

### 0.1 协议契约真值表（`protocol/airdesk-protocol.v2.json`）

1. `signaling.shared.host:approval_decision.optionalFields` 追加 `"macAddress"`；
2. `signaling.shared.client:approved.optionalFields` 追加 `"macAddress"`；
3. `signaling.relayOnly.host:token_verified.optionalFields` 追加 `"macAddress"`；
4. `signaling.relayOnly.host:password_verified.optionalFields` 追加 `"macAddress"`。
   > 注：`diag:rx` 已在 `dataChannels.ctrl-reliable` 登记，载荷新增可选布尔字段 `jbBloated` 完全向后兼容，无需新增消息类型。

### 0.2 Desktop Host 主进程与渲染进程（`electron/main.cjs` & `renderer/host.js`）

1. **`airdesk-desktop-host/electron/main.cjs`**：
   - 第 36 行引入 `pickPrimaryPhysicalMac`：`const { sendWakeOnLan, isAllowedWolBroadcast, pickPrimaryPhysicalMac } = require('./modules/wol.cjs');`
   - 在以下 3 个 Host-scoped IPC 返回值中附加物理 MAC（不新增 IPC，不暴露给 `preload-viewer.cjs`）：
     - `airdesk:issue-relay-trusted-token`（`L1161`）：返回对象附带 `macAddress: pickPrimaryPhysicalMac()`；
     - `airdesk:verify-relay-trusted-token`（`L1174`）：当 `res && res.ok` 时附带 `macAddress: pickPrimaryPhysicalMac()`；
     - `airdesk:verify-password-challenge`（`L1216`）：当 `res && res.ok` 时附带 `macAddress: pickPrimaryPhysicalMac()`。
2. **`airdesk-desktop-host/renderer/host.js`**：
   - `host:password_verified`（`L2058`）：`approved` 为 `true` 且 `verifyRes.macAddress` 非空时附加 `macAddress: verifyRes.macAddress`；
   - `host:token_verified`（`L2098`）：`approved` 为 `true` 且 `verifyRes.macAddress` 非空时附加 `macAddress: verifyRes.macAddress`；
   - `host:approval_decision`（`L2936-L2955`）：仅在 `!isEphemeral && targetChannel === 'relay'` 且 `issued && issued.macAddress` 时附加 `macAddress: issued.macAddress`（`isEphemeral === true` 时绝对不附带）。

### 0.3 Relay Server 透传与格式校验（`airdesk-relay-server/server.mjs`）

1. 新增纯校验辅助函数 `sanitizeOptionalMac(raw)`：仅接受标准 6 字节 MAC（`^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$` 且排除全 0 / 全 F），合法时返回大写格式，否则返回 `''`。
2. 在 3 处非 `ephemeral` 的 `client:approved` 组装处透传合法 `macAddress`：
   - `host:password_verified` 分支（`L1385-L1399`）；
   - `host:token_verified` 分支（`L1451-L1467`）；
   - `host:approval_decision` 非 `ephemeral` 分支（`L1535-L1549`）。
3. **强制断言**：`host:approval_decision` 的 `isEphemeral` 分支（`L1496-L1514`）**绝不透传 `macAddress`**（即使客户端或异常消息携带也丢弃）。

### 0.4 Milestone 0 单测补齐

- `airdesk-relay-server/test/smoke.mjs`：新增用例验证 Relay 在 `host:approval_decision`（trusted）、`host:token_verified`、`host:password_verified` 正确透传合法 `macAddress`，丢弃非法格式，且在 `ephemeral: true` 下强制剥离 `macAddress`。
- `airdesk-desktop-host/test/run-tests.mjs`：验证 `main.cjs` / `host.js` 非 ephemeral 携带 MAC 且 `verify-contracts.mjs` 全绿。

---

## Phase A1｜Android P0：编码保活、弱网自愈与协议能力拉齐

### A1.1 画质预设拉齐与硬编保活（消除软编退化坑）

- **修改文件**：`airdesk-android/lib/models/airdesk_models.dart`（`L199-L231`）、`airdesk-android/lib/services/storage_service.dart`、`airdesk-android/lib/pages/remote_stage_page.dart`
- **具体改动**：
  1. 重构 `ScenePreset` 枚举，彻底移除 `contentHint: 'motion'` 与已废弃的 `900p`，替换为贴合移动端的 5 档无 `motion` 预设：
     - `lanHighFps`（`lan_high_fps` · 局域网高帧：`1080p@60 · 16Mbps · contentHint: ''`）
     - `officeClear`（`office_clear` · 清晰办公：`1080p@30 · 10Mbps · contentHint: 'detail'`，默认）
     - `nativeUltra`（`native_ultra` · 极清原生：`native@30 · 25Mbps · contentHint: 'detail'`）
     - `wanHighFps`（`wan_high_fps` · 异地高帧：`1080p@60 · 8Mbps · contentHint: ''`）
     - `wanEco`（`wan_eco` · 蜂窝省流：`720p@30 · 2.5Mbps · contentHint: ''`）
  2. `ScenePreset.fromId(id)` 兼容迁移历史存储 ID：`ultra_fast` / `high_fps` → `lanHighFps`、`remote_net` → `wanHighFps`、`power_saver` → `wanEco`，避免老用户升级后崩溃或丢设置。
  3. 同步调整 `remote_stage_page.dart` 的 `sendPolicy()`：仅当 `contentHint` 为 `'detail'` 或 `'text'` 时下发，为 `''` / `'auto'` 时不发送 `contentHint` 字段，严守 NVENC/MediaFoundation 硬编路径。

### A1.2 弱网抗抖动、ICE 过滤与 ABR 反馈对齐（同步 `v0.18.1` + `v0.19.1`）

1. **ICE 候选精准隔离（新建/升级 `airdesk-android/lib/services/sdp_helper.dart` & `MainActivity.kt`）**：
   - 在 `SdpHelper` 新增纯函数 `shouldDropIceCandidate({required String candidateStr, required bool isRelayChannel, required bool hasTurnServer, required bool allowOverlayTun})`：
     - 解析地址 `parts[4]` 与类型 `typ <host|srflx|prflx|relay>`；
     - `198.18.0.0/15` 与 `172.19.0.1/2`：仅过滤 `typ == 'host'`，绝不误杀有效 `relay` / `srflx`；
     - `100.64.0.0/10`（Tailscale / CGNAT）与 `fd7a:115c:a1e0:`：当 `isRelayChannel && hasTurnServer` 时默认过滤，防止高延迟 Tailscale TCP DERP 抢占 Cloudflare UDP TURN；在局域网/直连模式或无 TURN 时遵循 `allowOverlayTun`。
   - `MainActivity.kt`（`L101-L179`）新增配置开关 `dropTailscaleTunForTurn`（通过 MethodChannel `setNetworkFilterMode` 同步），在 Relay + TURN 场景下枚举网卡时跳过 Tailscale TUN，避免 libwebrtc 本地先绑进虚拟网卡。
   - `webrtc_session_service.dart` 的 `pc.onIceCandidate`（`L1092`）与远端 `rtc:ice` 接收处接入 `SdpHelper.shouldDropIceCandidate(...)`。
2. **JitterBuffer 膨胀守卫 + `diag:rx` 上报 `jbBloated`**：
   - 新建纯状态机 `airdesk-android/lib/services/jitter_buffer_guard.dart`（与桌面端 `jitter-buffer-guard.mjs` 同构，零 Flutter UI 依赖，完整可单测）：
     - 分档阈值：`lan`（soft `200ms` / hard `380ms` / healthy `120ms`）、`wan`（soft `260ms` / hard `440ms` / healthy `160ms`）；
     - 连续 2 tick（4s）超 `softMs` 触发 `soft_reclamp`（发送 `video:pli`）；
     - 连续 3 tick（6s）超 `hardMs`（20s 冷却）触发 `hard_escalate`，置位 `jbBloated = true`；极端膨胀（`observedMs > 600ms` 且 30s 冷却）触发 `requestTrackRebind = true`（对 `remoteRenderer.srcObject` 做轻量解绑再重绑以排空 MediaCodec/libwebrtc 积压队列）；
     - 连续 3 tick ≤ `healthyMs` 清除 `jbBloated = false`。
   - `webrtc_session_service.dart`（`L1434-L1448`）：在每次 `diag:rx` 中附带 `'jbBloated': _jbGuard.jbBloated` 与 `'jbHealCount': _jbGuard.healCount`，直接联动 Host 端 `abr-controller.mjs` 的 `scaleResolutionDownBy` 动态降采样与滞回恢复！
   - 并在 `stats` 轮询中读取成功 `candidate-pair` 的本地/远端候选类型，推导 `routeTransport`（`LAN 直连` / `P2P 直连` / `TURN 中继` / `Tailscale`）存入 `TelemetrySnapshot`，在 `stage_telemetry_hud.dart` 展示。

### A1.3 `airdesk-relay://` 一键导入分享口令

1. **新建纯解析模块 `airdesk-android/lib/services/relay_share_token.dart`**：
   - 与桌面端 `viewer-protocol.mjs`（`L419-L547`）100% 同构实现 `decodeRelayShareToken(String raw)`：
     - 校验前缀 `airdesk-relay://v1/`、总长 ≤ 2048、合法 base64url、JSON `v == 1`、`role`（控制端导入时若为 `role == 'host'` 给出明确提示“这是被控端专用口令，请在控制端使用控制端口令”，并安全忽略 `accessKey`）；
     - URL 白名单：公网仅允许 `https://` / `wss://`，`http://` / `ws://` 仅允许局域网/私网/回环地址。
2. **UI 入口与隐私合规（`home_connect_page.dart`）**：
   - **不后台静默读剪贴板**；在中继连接卡片放显著按钮「粘贴分享口令」：
     - 点击时读取文本剪贴板，若命中合法 `airdesk-relay://v1/` 口令，自动填入中继地址、关联 `hostId` / `label`（若设备簿已有对应免密凭证则可直接一键直连）；
     - 若剪贴板为空、非合法口令或系统拦截读取，**自动展开内嵌单行输入框 +「确认导入」按钮**。
3. **Deep Link 唤起（`AndroidManifest.xml` & `MainActivity.kt`）**：
   - 在 `MainActivity` 增加 `<intent-filter>` 监听 `scheme="airdesk-relay"`（`VIEW` / `DEFAULT` / `BROWSABLE`）；
   - `MainActivity.kt` 在 `onCreate` / `onNewIntent` 捕获 `intent.dataString` 经 MethodChannel/EventChannel 推给 Flutter 首页自动弹窗确认导入。

### A1.4 设备簿一键 Wake-on-LAN（显式绑定 Wi-Fi + 双广播）

1. **数据模型与持久化（`airdesk_models.dart` & `storage_service.dart` & `webrtc_session_service.dart`）**：
   - `SavedHostProfile` 新增 `final String macAddress;`（`toJson`/`fromJson`/`mergeWith` 全量向后兼容，旧 JSON 缺省为 `''`）；
   - `webrtc_session_service.dart` 解析 `client:approved` 时提取 `msg['macAddress']`，校验合法后写入对应 `SavedHostProfile`。
2. **Kotlin 原生 Wi-Fi 绑定发包（`MainActivity.kt` & `native_bridge.dart`）**：
   - 新增 MethodChannel 方法 `sendWakeOnLan(macAddress, port=9)`：
     - 校验并构造 102 字节 Magic Packet（`6 × 0xFF` + `16 × 6-byte MAC`）；
     - 通过 `ConnectivityManager.allNetworks` 找到 `NetworkCapabilities.TRANSPORT_WIFI` 且已连接的 `Network`；若手机未连 Wi-Fi 直接返回 `{ok: false, reason: 'wifi_required'}`；
     - 在 `fileIoExecutor` 后台线程创建 `DatagramSocket()`，调用 `wifiNetwork.bindSocket(socket)` 显式绑定到 Wi-Fi 网卡（**防止 Android 5G+Wi-Fi 双开时被路由到蜂窝网卡静默丢包**），设置 `broadcast = true`；
     - 通过 `NetworkInterface` 枚举 Wi-Fi 接口 IPv4 的 `InterfaceAddress.broadcast`（定向子网广播，如 `192.168.1.255`），合并去重后与 `255.255.255.255` 一起**双发 3 轮（间隔 80ms）**至 UDP 9 端口。
3. **设备簿 UI（`device_book_section.dart` & `home_connect_page.dart`）**：
   - 离线或有 MAC 的主机卡片展示「唤醒」按钮；同时在卡片菜单/编辑弹窗支持**手动补录/修改 MAC 地址**（兼容老设备或无法自动获取的场景）；
   - 点击唤醒后明确提示「已通过当前 Wi-Fi 发送唤醒魔术包（需与电脑同局域网且主板已开 WoL）」，并自动触发每 3 秒一次、持续 30 秒的局域网/中继在线探测，一旦上线弹出「电脑已上线」快捷直连提示。

### A1.5 隐私幕布开关 + PNG 图片剪贴板（含系统分享一等入口）

1. **隐私幕布（`webrtc_session_service.dart` & `stage_overlays.dart` & `remote_stage_page.dart`）**：
   - `WebRtcSessionService` 维护 `PrivacyCurtainState`（`supported` / `allowRemote` / `active` / `reason`），在 `ctrl-reliable` 监听 `privacy:state` 消息并在断开时重置；
   - 新增 `setRemotePrivacyCurtain(bool enabled)` 发送 `{'t': 'privacy:set', 'enabled': enabled}`；
   - 控制抽屉「工具」页增加「电脑防窥黑屏（隐私幕布）」开关：
     - 当 `supported == false` 或 `allowRemote == false` 或 `controlEnabled == false` 时置灰并直接显示原因（例如「需在电脑端开启“允许远端隐私幕布”」）。
2. **PNG 图片剪贴板（`file_transfer_manager.dart` & `MainActivity.kt` & `AndroidManifest.xml`）**：
   - **协议复用（零协议改动）**：严格复用桌面端现有 `file-transfer` 通道约定——发送方发 `{'t': 'file:offer', 'id': ..., 'kind': 'clipboard_image', 'mime': 'image/png', 'size': bytes.length}`，等待 `file:accept`，按 `16KB` 分片发送二进制并结束发 `file:done`，等待 `file:ack`（大小硬上限 `8MB`，严格校验 PNG 魔数 `89 50 4E 47 0D 0A 1A 0A`）。
   - **接收端（PC → 手机）**：`FileTransferManager` 在收到 `file:offer` 且 `kind == 'clipboard_image'` 时走独立内存/临时缓存分支（限 `<= 8MB`），校验 PNG 魔数后调 `NativeBridge.writeClipboardImagePng(bytes)`：
     - `MainActivity.kt` 将 PNG 写入 `cacheDir/airdesk_clip_latest.png`（**覆盖写入，永远仅保留最新 1 张**），通过 `androidx.core.content.FileProvider` 生成 `content://dev.airdesk.airdesk_app.fileprovider/...` URI 并写入 `ClipboardManager.setPrimaryClip(ClipData.newUri(...))`；
     - 在 `res/xml/file_paths.xml` 仅暴露 `cache-path` 下的单目录；
     - 在 `NativeBridge.clearClipboardImageCache()` 中删除该缓存文件，并在**会话断连、返回首页、`MainActivity.onDestroy` / 冷启动初始化**时自动调用清理，杜绝隐私截图滞留磁盘。
   - **发送端（手机 → PC）**：
     - 路径 1（剪贴板读图）：`MainActivity.kt` 实现 `readClipboardImagePng()`，通过 `ClipboardManager` + `ContentResolver` 读取 `image/*` 并编码/直出为 ≤ 8MB 的 PNG 字节；控制抽屉「推送剪贴板」优先探测图片，有图发图、无图发文字；
     - 路径 2（**一等入口：系统分享 / 相册直发到电脑剪贴板**）：在 `AndroidManifest.xml` 注册 `ACTION_SEND`（`mimeType="image/*"`）及在抽屉内提供「选图粘贴到电脑」按钮（绕开部分国产 ROM 对系统剪贴板读图的严格限制），选中/分享图片后直接转 PNG 经 `clipboard_image` 推送到电脑剪贴板（并在已连接控制权时可选一键发送 `Ctrl+V`）。

---

## Phase A2｜Android P1：小屏触控手感专精与竖屏应急模式

### A2.1 单手 / 双手分体触控板模式

- **修改文件**：`airdesk-android/lib/widgets/stage/stage_overlays.dart`、`airdesk-android/lib/pages/remote_stage_page.dart`、`airdesk-android/lib/services/storage_service.dart`
- **具体改动**：
  1. 在 `InputControlMode.touchpad` 下新增持久化配置：`touchpadSplitLayout`（bool，默认 `true`）与 `touchpadLeftHanded`（bool，左右手镜像切换，默认 `false`）；
  2. 升级 [StageTouchpadQuickButtons](file:///d:/GAME/desktop/airdesk-android/lib/widgets/stage/stage_overlays.dart#L8-L52) 为 **底角分体按键区**：
     - 固定贴底角（留出 `SafeArea` 与虚拟键盘避让高度），放置大热区 **左键**（按下即 `m:btn left down`、抬起 `up`）、**拖拽锁按钮（Drag Lock）**（点一下锁定 `left down` 高亮，单手轻松拖窗口/框选文字，再点解锁）、**右键**、**中键**；
     - 另一侧屏幕边缘增加独立 **垂直滚轮条**（宽 `28dp` 半透明竖条，手指上下拖动直接发 `m:whl dy`，附轻量 `HapticFeedback.selectionClick()`，不触发光标移动）。
  3. 手势隔离：按键区与边缘滚轮条独立拦截指针 ID，确保「左手按住左键 + 右手滑动主区」多指协同拖拽完全不冲突。

### A2.2 可自定义常用组合键单行悬浮条

- **新建/修改文件**：`airdesk-android/lib/widgets/stage/stage_shortcut_bar.dart`、`airdesk-android/lib/services/storage_service.dart`、`airdesk-android/lib/pages/remote_stage_page.dart`
- **具体改动**：
  1. 独立于完整 `StageVirtualKeyboard` 之外，新增可一键展开/收起为边缘小胶囊的 **单行横向滚动快捷条**（`showShortcutBar` 持久化，默认开启）；
  2. 默认组合键集合：`Esc`、`Ctrl+C`、`Ctrl+V`、`Ctrl+Z`、`Alt+Tab`、`Win+D`、`Win+Space`（切输入法）、`Enter`、`Backspace`；
  3. 提供「编辑快捷条」轻量弹窗：支持勾选显示/隐藏、调整顺序、以及自定义新增 2–3 键组合（从修饰键 `Ctrl/Alt/Shift/Win` + 常用按键列表选择），JSON 持久化到 `SharedPreferences`。

### A2.3 竖屏应急模式 + 软键盘光标跟随避让

- **修改文件**：`MainActivity.kt`（`L400-L421`）、`native_bridge.dart`、`stage_video_layer.dart`（`L37-L81`）、`stage_overlays.dart`（`L265-L350`）、`remote_stage_page.dart`
- **具体改动**：
  1. **解除强制横屏锁死**：
     - `MainActivity.kt` 将 `enterStreamFullscreen` 扩展为支持 `orientation` 参数（`'landscape'` / `'portrait'` / `'auto'`，默认保持 `'landscape'` 兼容既有习惯），新增 `setStreamOrientation(mode)` MethodChannel 方法；
     - 控制抽屉「画面」页新增「屏幕方向：横屏（默认）/ 竖屏单手」切换按钮并持久化。
  2. **竖屏视口防拉伸护栏与状态复位（关键防坑）**：
     - 修复 `stage_video_layer.dart` 的 `computeStageVideoRect()`：当 `stageSize.height > stageSize.width`（竖屏）时，即使当前模式为 `adaptiveFill`，强制退回按宽度适配的等比 `contain`（绝不做 2× 纵向拉伸畸变），同时允许用户在竖屏下直接捏合缩放漫游；
     - 修复 `stage_overlays.dart:267` 不再写死 `math.max/min`，改为使用真实当前 `mq.size`；
     - **方向切换瞬间状态复位**：监听 `MediaQuery.of(context).orientation` / `stageSize` 变化，一旦方向切换**立即重置 `_doubleTapSnap.reset()`、`_zoomCtrl.value = Matrix4.identity()`、清空 `_activePointers` 并重置键盘避让偏移**，杜绝切屏后第一下点击坐标漂移。
  3. **竖屏软键盘光标跟随避让（允许手动拖拽覆盖）**：
     - 监听 `MediaQuery.viewInsetsOf(context).bottom`（软键盘高度 `kbHeight`）；
     - 当处于竖屏且 `kbHeight > 80` 时，读取当前远程光标归一化坐标（优先 `_virtualCursorPos`，兜底 `session.remoteCursorNorm.value`）；
     - 若光标在当前画布中的屏幕 Y 坐标落入被软键盘遮挡区域（或距键盘顶边 `< 48dp`），自动平滑计算垂直平移量（将光标抬升至键盘上方可见区的居中位置）并应用到视口变换；
     - **手动拖拽覆盖机制**：一旦用户在键盘弹起期间手动双指平移/单指拖动画布（`_userOverrodeKbPan = true`），立即停止自动覆盖其位置，直到软键盘收起（`kbHeight == 0`）后平滑复位并清除覆盖标志。

### A2.4 版本号对齐

- 将 `airdesk-android/pubspec.yaml` 的 `version` 由 `0.12.1+1201` 升级为 **`0.20.0+2000`**；
- 同步更新 `CHANGELOG.md` 与 `airdesk-desktop-host/ROADMAP.md`（若同时发 Host `v0.20.0` 补丁包则同步更新 `airdesk-desktop-host/package.json` 版本号至 `0.20.0`）。

---

## 文件变更总览（`v0.20.0` 第一批）

| 阶段 | 文件 | 变更内容 |
| :--- | :--- | :--- |
| **M0** | `protocol/airdesk-protocol.v2.json` | 4 处信令 `optionalFields` 补齐 `macAddress` |
| **M0** | `airdesk-desktop-host/electron/main.cjs` | 3 处 Relay 审批/校验 IPC 返回 `pickPrimaryPhysicalMac()` |
| **M0** | `airdesk-desktop-host/renderer/host.js` | 非 ephemeral 的 Relay 审批/校验消息附带 `macAddress` |
| **M0** | `airdesk-relay-server/server.mjs` | `sanitizeOptionalMac` 校验透传，`ephemeral` 强制剥离 |
| **M0** | `airdesk-relay-server/test/smoke.mjs` & `airdesk-desktop-host/test/run-tests.mjs` | MAC 透传与 ephemeral 剥离单测 |
| **A1** | `airdesk-android/lib/models/airdesk_models.dart` | 重构无 `motion` 的 `ScenePreset`；`SavedHostProfile` 新增 `macAddress`；`TelemetrySnapshot` 新增链路类型 |
| **A1** | `airdesk-android/lib/services/sdp_helper.dart` | 对齐 `v0.19.1` `shouldDropIceCandidate` |
| **A1** | `airdesk-android/lib/services/jitter_buffer_guard.dart`（新建） | 移植两阶段 JB 膨胀守卫纯状态机 |
| **A1** | `airdesk-android/lib/services/relay_share_token.dart`（新建） | 同构实现 `airdesk-relay://v1/` 口令解析校验 |
| **A1** | `airdesk-android/lib/services/webrtc_session_service.dart` | 接入 ICE 过滤、JB Guard、`diag:rx` `jbBloated`、链路类型统计、MAC 持久化、隐私幕布状态 |
| **A1** | `airdesk-android/lib/services/file_transfer_manager.dart` | 支持 `kind: 'clipboard_image'` 双向 PNG 收发（≤ 8MB，魔数校验） |
| **A1** | `airdesk-android/lib/services/native_bridge.dart` | 桥接 Wi-Fi 绑定 WoL、剪贴板图片读写与缓存清理、系统分享图片与口令 Deep Link、屏幕方向切换 |
| **A1/A2** | `airdesk-android/android/.../MainActivity.kt` & `AndroidManifest.xml` & `res/xml/file_paths.xml` | `TRANSPORT_WIFI` 绑定双广播 WoL、`FileProvider` 单张图片缓存自动清理、`ACTION_SEND`/`airdesk-relay://` Intent、解除强制横屏 |
| **A1** | `airdesk-android/lib/pages/home_connect_page.dart` & `device_book_section.dart` | 粘贴口令 + 手动兜底输入框、设备簿一键 WoL + 手动编辑 MAC + 唤醒后自动探活 |
| **A2** | `airdesk-android/lib/widgets/stage/stage_shortcut_bar.dart`（新建） | 可自定义单行快捷组合键悬浮条 |
| **A2** | `airdesk-android/lib/widgets/stage/stage_overlays.dart` & `stage_video_layer.dart` & `remote_stage_page.dart` | 分体触控板（Drag Lock + 边缘滚轮条 + 左右手）、隐私幕布开关、竖屏防拉伸与方向切换状态复位、软键盘光标跟随避让（可手动拖拽覆盖） |
| **A1/A2** | `airdesk-android/test/*_test.dart` | 补齐 `relay_share_token`、`sdp_helper`、`jitter_buffer_guard`、preset 迁移与模型序列化单测 |

---

## 实机验收矩阵（`v0.20.0` 发版门禁）

| 场景 | 验收标准 |
| :--- | :--- |
| **硬编保活验证** | 手机切换 5 档画质预设连 Windows Host，`/api/health` 确认全程命中 MediaFoundation/NVENC 硬编，无 OpenH264 软编退化 |
| **4G/5G + Tailscale 共存** | 手机与电脑均开启 Tailscale 且走公网中继 + Cloudflare TURN，HUD 显示 `TURN 中继` 而非 DERP；人为限速触发高 JB 时 `diag:rx` 上报 `jbBloated: true` 且 Host ABR 联动降采样恢复流畅 |
| **口令秒连** | 桌面端复制控制端 `airdesk-relay://v1/` 口令，手机端点击「粘贴口令」或直接点击链接拉起 App 均能一键导入；剪贴板为空时自动展开手动输入框 |
| **WoL 唤醒** | 手机同时开启 5G + 家庭 Wi-Fi，点击设备簿离线主机「唤醒」成功唤醒睡眠/关机主机，30s 内自动探测上线；首次经公网中继配对的受信任设备也能自动获得 MAC（`ephemeral` 不下发） |
| **隐私幕布 & PNG 剪贴板** | 抽屉开关可联动电脑黑屏并在 Host 未授权时置灰提示原因；手机截屏经剪贴板或系统分享直发到电脑，电脑 `Ctrl+V` 直接粘贴原图；PC 截屏拉取到手机可粘贴，断连/退出 App 后 `cacheDir` 临时图片文件被清零 |
| **小屏触控与竖屏应急** | 分体触控板支持左手按住/锁定拖拽 + 右手移动 + 边缘滚轮；单行快捷条支持自定义持久化；切竖屏后画面等比无拉伸、点击无飘移，弹起软键盘光标自动上移避让且允许手动拖拽覆盖 |

---

## 附录：第二批 `v0.21.0`（电脑控电脑专版）已拍板边界备忘

> 以下内容**不在 `v0.20.0` 中实现**，仅固化本次审阅与拍板结论，作为 `v0.21.0` 起草方案的直接输入：
> 1. **系统键透传边界**：全屏下接入 `navigator.keyboard.lock()` + HUD 快捷组合键菜单（`Alt+Tab`、`Win+D`、`Win+L`、`Ctrl+Shift+Esc`、`Ctrl+Alt+Del`），**不引入 `WH_KEYBOARD_LL` 低级钩子**。
> 2. **无驱动动态分辨率匹配**：Windows 原生 `EnumDisplaySettingsEx` + `ChangeDisplaySettingsEx(..., 0)`，落地四层安全网（15 秒确认倒计时、Helper 监控退出/崩溃自动还原、边界/幕布/采集热刷新、不支持比例诚实降级）。
> 3. **操控与探活闭环**：补齐鼠标侧键 `x1`/`x2`（Win/Mac 全链路 + Electron 拦截浏览器前进/后退；横向滚轮已就绪仅回归）、多屏热键 `Ctrl+Alt+Shift+1~9 / 0`、桌面 Viewer 接入 `client:probe_hosts` 在线探活与可选焦点自动同步文字剪贴板。
> 4. **远程电源安全策略**：锁屏默认允许、睡眠/重启默认关闭（需 Host 手动勾选开启 + Viewer 二次确认），`ephemeral` 临时会话一律硬禁并全量记入 `agent-audit`。
> 5. **声音范围**：**拆出双向语音/麦克风透传**；`v0.21.0` 仅做 Viewer HUD 本地播放音量滑块（零协议改动），远端系统主音量作为可选增强。
