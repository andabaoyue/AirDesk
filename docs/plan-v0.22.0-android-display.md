# AirDesk `v0.22.0` 实施方案：手机控电脑无驱动动态分辨率闭环（Android Client + Host 状态机加固）

> **版本定位与承接关系**：
> - 前序 **`v0.21.0`** 已在 Windows Desktop Host 落地无驱动动态显示模式状态机（`win-input-helper.cs` 原生 `EnumDisplaySettingsExW` / `ChangeDisplaySettingsExW(..., 0)` + `display-mode-manager.cjs` 四层防黑屏安全网 + `display:*` DataChannel 协议）。
> - 本批 **`v0.22.0`** 将无驱动动态分辨率能力完整延伸至 **Android 客户端**，同时顺手补齐 Host 端在真实跨端场景下暴露的 2 个高价值加固项（**多屏 `Map` 独立防串屏**与**跨设备时钟偏移兜底**）。
> - 本阶段跑通并验收完成后，再进入下一阶段（前端 UI 整体视觉与排版升级），使新分辨率面板可直接纳入统一视觉体系而无需返工。

---

## 0. 全局红线与已拍板设计原则

1. **零内核驱动、零 C# 二进制重构**：
   - `airdesk-desktop-host/native/win-input-helper.cs` 已原生内置 `Dictionary<string, DEVMODEW> _savedDisplayModes`，且 `HandleDisplayRevertMode` 已支持「指定 `deviceName` 单屏还原」与「空 `deviceName` 全部还原 (`RevertAllSavedDisplayModes`)」。
   - 本次 Host 侧改动仅涉及 JS/CJS 状态机与转发层，**无需修改或重编译 `win-input-helper.exe`**。
2. **协议严格向后兼容（`protoVersion = 2`）**：
   - 严格沿用现行 `protocol/airdesk-protocol.v2.json` 中已登记的 6 条 `ctrl-reliable` 消息类型：
     - `display:modes_req`（Client → Host）
     - `display:modes`（Host → Client）
     - `display:set_mode`（Client → Host）
     - `display:confirm_mode`（Client → Host）
     - `display:revert_mode`（Client → Host）
     - `display:mode_state`（Host → Client）
   - 所有新增载荷字段（`confirmRemainingMs`、`modifiedDevices`、`deviceName`）均为可选向后兼容字段，旧版 Host / Desktop Viewer / Android 互连均不报错。
   - 严守 `protocol/verify-contracts.mjs` 扫描红线：Android `webrtc_session_service.dart` 中不得出现任何未登记的 `a:b` 格式协议字面量。
3. **绝不跟随重力旋转自动切屏**：
   - 手机横竖屏旋转（`Orientation` / `LayoutBuilder` 尺寸变更）**只调整本地视频渲染布局与缩放**，在任何情况下都不自动发送 `display:set_mode`，彻底杜绝误晃手机导致 PC 桌面闪烁。
4. **双概念明确隔离（UI 术语红线）**：
   - Android 右侧抽屉「画面」Tab 内明确拆分为两个独立区块：
     - 上方：**「电脑屏幕分辨率（实际修改 PC 桌面）」**（控制 Windows 物理显示器模式）
     - 下方：**「推流画质与帧率（仅影响传输编码）」**（原「画质与流量预设」，仅通过 `policy` 限制采集编码上限）+ 既有 **「屏幕与分辨率适配（本地缩放与黑边填充）」**。
5. **自动化验证门禁（每阶段必绿）**：
   ```powershell
   node d:\GAME\desktop\protocol\verify-contracts.mjs
   npm --prefix d:\GAME\desktop\airdesk-desktop-host test
   npm --prefix d:\GAME\desktop\airdesk-relay-server test
   cd d:\GAME\desktop\airdesk-android; flutter analyze; flutter test
   ```

---

## Phase M0｜协议契约同步与 Host 端双加固（多屏 Map + 时钟偏移）

### M0.1 协议契约能力位同步（`protocol/airdesk-protocol.v2.json`）
- 在 `clientCapabilities` 下为四端统一补充 `dynamicDisplayMode` 能力键：
  - `desktopHost.dynamicDisplayMode`: `"supported"`
  - `desktopViewer.dynamicDisplayMode`: `"supported"`
  - `android.dynamicDisplayMode`: `"supported"`
  - `webPwa.dynamicDisplayMode`: `"planned"`
- `dataChannels.ctrl-reliable` 保持现有 `display:modes_req` / `display:modes` / `display:set_mode` / `display:confirm_mode` / `display:revert_mode` / `display:mode_state` 不变。

### M0.2 Host 状态机升级：多屏 `Map` 防串屏 + `confirmRemainingMs`（`airdesk-desktop-host/electron/modules/display-mode-manager.cjs`）

**现状问题**：
1. 现有状态机仅保存单组 `activeDeviceName` + `originalMode`；若用户先修改显示器 A 并确认，再切去修改显示器 B，`hasModifiedMode` 已为 `true` 导致显示器 B 的 `originalMode` 不会被记录，后续还原会漏掉显示器 A 或错乱。
2. 现有状态仅下发 PC 绝对时间戳 `confirmDeadlineMs = now() + 15000`，当手机与 PC 系统时间存在 15s 以上偏差时，手机端倒计时会瞬间归零并关闭确认条，或显示虚高秒数。

**改造方案**：
1. **数据结构重构（按 `deviceName` 建 `Map`）**：
   - 将单槽 `originalMode` / `currentMode` / `hasModifiedMode` 升级为：
     - `modifiedDisplays = new Map()`：`deviceName -> { originalMode, currentMode, confirmed }`
     - `pendingDeviceName = ''`：当前处于 15 秒 `pending_confirm` 倒计时的显示器设备名
     - `lastDeviceName = ''`：最近一次操作的显示器设备名（用于保持旧字段兼容）
2. **状态流转语义**：
   - **`setMode({ deviceName, bounds, width, height, refreshRate })`**：
     - 若当前存在另一块**尚未确认**的 `pendingDeviceName`（且与本次目标不同），先自动还原那块未确认屏幕，防止悬空未确认状态；已确认的屏幕继续保留在 `modifiedDisplays` 中互不干扰。
     - Helper 返回 `res.ok === true` 后：
       - `const dev = res.deviceName || deviceName || lastDeviceName;`
       - 若 `!modifiedDisplays.has(dev)`，写入 `{ originalMode: res.original || null, currentMode: res.mode, confirmed: false }`；若已存在该屏记录，**保留其首次 `originalMode`**，仅更新 `currentMode` 与 `confirmed: false`。
       - 设置 `pendingDeviceName = dev`、`lastDeviceName = dev`、`status = 'pending_confirm'`、`confirmDeadlineMs = now() + confirmTimeoutMs`。
       - 启动 15 秒定时器：到期若仍为 `pending_confirm`，仅调用 `revertMode('reverted_timeout', { deviceName: dev })` 还原**当前未确认的那一块屏**，已确认的其他屏不受影响。
   - **`confirmMode()`**：
     - 仅当 `status === 'pending_confirm'` 时生效：清除 15 秒定时器，将 `modifiedDisplays.get(pendingDeviceName).confirmed = true`，清空 `pendingDeviceName = ''`，`confirmDeadlineMs = 0`，`status = 'confirmed'`。
   - **`revertMode(reason = 'reverted_manual', { deviceName = '' } = {})`**：
     - **单屏还原（传入非空 `deviceName`）**：
       - 若目标屏正是 `pendingDeviceName`，清掉 15 秒定时器并重置 `pendingDeviceName = ''`、`confirmDeadlineMs = 0`。
       - 从 `modifiedDisplays` 删除 `deviceName`，向 Helper 发送 `{ t: 'sys:display_revert_mode', deviceName }`。
       - 若 `modifiedDisplays.size === 0`：清掉断连定时器，`status = reason`；
       - 若 `modifiedDisplays.size > 0`（还有其他已确认修改的屏）：`status = reason`（或保持 `hasModifiedMode: true`），保留断连兜底机制。
     - **全屏还原（`deviceName` 为空，或由 `onEmergencyStop` / `onSessionClose` / 20s `onTransportDisconnected` 超时触发）**：
       - 清掉所有定时器，清空 `modifiedDisplays` 与 `pendingDeviceName`，向 Helper 发送 `{ t: 'sys:display_revert_mode', deviceName: '' }`（触发 C# 端 `RevertAllSavedDisplayModes()` 一次性全部还原）。
   - **`onAppQuit()`**：
     - 同步清空 `modifiedDisplays` 并直发 `{ t: 'sys:display_revert_mode', deviceName: '' }`（C# Helper 退出 `finally` 块也会再兜底执行 `RevertAllSavedDisplayModes()`）。
3. **`getState()` 返回契约（100% 向后兼容）**：
   ```js
   {
     status,                                   // 'idle' | 'pending_confirm' | 'confirmed' | 'reverted_*'
     deviceName: focusDev,                     // pendingDeviceName || lastDeviceName || ''
     currentMode: focusEntry?.currentMode || lastCurrentMode || null,
     originalMode: focusEntry?.originalMode || null,
     confirmDeadlineMs,                        // 保留兼容旧 Viewer
     confirmRemainingMs: status === 'pending_confirm'
       ? Math.max(0, confirmDeadlineMs - now())
       : 0,                                    // 新增：相对剩余毫秒，彻底免疫跨端时钟偏移
     hasModifiedMode: modifiedDisplays.size > 0,
     modifiedDevices: Array.from(modifiedDisplays.entries()).map(([dev, item]) => ({
       deviceName: dev,
       originalMode: item.originalMode ? { ...item.originalMode } : null,
       currentMode: item.currentMode ? { ...item.currentMode } : null,
       confirmed: Boolean(item.confirmed),
     })),
   }
   ```

### M0.3 Host 转发层与 Desktop Viewer 兼容（`main.cjs` / `host.js` / `viewer.js`）
- `airdesk-desktop-host/electron/main.cjs`：
  - `ipcMain.handle('airdesk:display-mode-revert', ...)` 支持透传可选 `deviceName`（兼容旧的 `(reason)` 字符串入参与新的 `({ reason, deviceName })` 对象入参）。
- `airdesk-desktop-host/renderer/host.js`：
  - `pushDisplayModeStateToClient(state)` 透传 `confirmRemainingMs` 与 `modifiedDevices`。
  - 处理 `display:revert_mode` 时，若 `data.deviceName` 非空则传给 `displayModeRevert({ reason: 'reverted_manual', deviceName: data.deviceName })`，为空则还原全部。
- `airdesk-desktop-host/renderer/viewer.js`：
  - `renderHostDisplayModeState(msg)` 倒计时优先取 `msg.confirmRemainingMs` 配合本地 `performance.now()` 计算，缺失时再回退到 `msg.confirmDeadlineMs - Date.now()`（顺手消除桌面端跨机时钟偏移问题）。

### M0.4 Host 单测补齐（`airdesk-desktop-host/test/run-tests.mjs`）
新增以下测试用例：
1. `confirmRemainingMs` 在 `pending_confirm` 期间随 `fakeNow` 准确递减，确认/还原后归 `0`。
2. **多屏并发防串屏**：
   - 修改 `\\.\DISPLAY1` → `confirmMode()`（`modifiedDevices.length === 1`）
   - 修改 `\\.\DISPLAY2` → 15s 超时自动还原 → **仅还原 `\\.\DISPLAY2`**，`\\.\DISPLAY1` 仍留在 `modifiedDevices` 中且 `hasModifiedMode === true`
   - 再修改 `\\.\DISPLAY2` → `confirmMode()` → 触发 `onSessionClose()`（或 20s 断连超时）→ Helper 收到空 `deviceName` 全量还原，`modifiedDevices.length === 0` 且 `hasModifiedMode === false`。
3. **未确认跨屏切换保护**：修改 `\\.\DISPLAY1` 未确认时直接切改 `\\.\DISPLAY2`，自动先还原未确认的 `\\.\DISPLAY1` 再切换 `\\.\DISPLAY2`。

---

## Phase M1｜Android 纯逻辑层与协议编解码（零 UI 耦合、全单测覆盖）

### M1.1 数据模型（`airdesk-android/lib/models/airdesk_models.dart`）
新增不可变数据类：
- `HostDisplayMode`：`width`、`height`、`refreshRate`、`aspectMatch`、`recommended`；提供 `key`（`${width}x$height@$refreshRate`）、`resolutionLabel`（`${width}×$height`）、`fullLabel`（`${width}×$height @ ${refreshRate}Hz`）、`aspectRatio`。
- `ModifiedDisplayEntry`：`deviceName`、`originalMode`、`currentMode`、`confirmed`。
- `HostDisplayModeState`：
  - `status`（`idle` / `pending_confirm` / `confirmed` / `reverted_timeout` / `reverted_manual` / `reverted_emergency_stop` / `reverted_session_close` / `reverted_disconnect_timeout`）
  - `deviceName`、`currentMode`、`originalMode`、`confirmDeadlineMs`、`confirmRemainingMs`、`hasModifiedMode`、`modifiedDevices`、`ok`、`error`
  - 便捷 getter：`isPendingConfirm`、`isModifiedForDevice(String deviceName)`、`originalModeForDevice(String deviceName)`。
- `HostDisplayModesSnapshot`：
  - `ok`、`error`、`displayId`、`deviceName`、`current`、`modes`、`exactAspectMatch`、`recommendedMode`、`fallbackNotice`、`state`。

### M1.2 纯 Dart 选档匹配器与分组器（新建 `airdesk-android/lib/services/display_mode_selector.dart`）

纯函数模块，不依赖 `BuildContext` / `flutter_webrtc`，输入为 `modes`、`currentMode`、`originalMode`、手机物理尺寸 `phoneWidthPx`/`phoneHeightPx`、宿主机 DPI `hostScaleFactor`、当前缩放设置 `scaleMode`/`fillRatio`：

1. **刷新率偏好器 `_pickPreferredRefreshRate(List<HostDisplayMode> sameResModes)`**：
   - 优先区间 **`59Hz ~ 60Hz`**（兼容 Windows 59.94Hz 取整为 59Hz 的常见 EDID）；若同分辨率同时存在 59Hz 和 60Hz，优先 60Hz。
   - 若无 59~60Hz，则在 `>= 50Hz` 候选里取最接近 60Hz 的档位（避免无谓跑 144Hz/240Hz 浪费手机解码带宽与发热）。
   - 兜底取最高可用刷新率。

2. **档位 1：「适合手机触控（推荐快捷档）」`pickTouchFriendlyMode(...)`**：
   - 识别宿主机当前屏的宽高比族：
     - **16:9 族**（比例 `1.70 ~ 1.85`）：按 `1600×900` → `1280×720` → `1920×1080` 顺序匹配；
     - **16:10 族**（比例 `1.52 ~ 1.69`）：按 `1440×900` → `1280×800` → `1920×1200` → `1680×1050` 顺序匹配；
     - **其他比例（如 21:9 / 4:3 / 3:2）**：在同比例误差 `<= 3%` 候选中优先短边 `height` 处于 `800..960`（最接近 900p），其次 `720..799`，再次 `961..1080`。
   - **高 DPI 防截断保护**：当 `hostScaleFactor >= 1.5`（如 150%/175%/200% Windows 缩放的 2K/4K 屏）时，**跳过 `720p`/`800p` 档**（优先 `900p → 1080p/1200p`），避免低分辨率叠加高 DPI 导致 Windows 窗口与按钮被裁出屏幕。
   - 若上述清单全未命中（极少数 EDID），回退到所有可用模式中 `height <= 1080` 且最接近 `900` 的档位。
   - 每个分辨率均经过 `_pickPreferredRefreshRate` 锁定 60Hz 偏好。

3. **档位 2：「匹配手机比例（清晰优先）」`pickPhoneAspectMode(...)`**：
   - 计算手机横屏物理宽高比 `phoneAspect = max(phoneWidthPx, phoneHeightPx) / min(phoneWidthPx, phoneHeightPx)`（典型 20:9 约为 `2.22`）。
   - 候选集上限：**不超过 1080p 清晰档**（`height <= 1080`，或 16:10 下放宽至 `height <= 1200 && width <= 1920`），绝不为了凑比例把手机小屏切到 2K/4K 导致字小点不中；若全列表都高于 1080p，则退化为全列表最小分辨率。
   - 优先在 `|modeAspect - phoneAspect| / phoneAspect <= 0.02` 中选最高清晰度 + 60Hz 偏好（`exactAspectMatch = true`）。
   - 若宿主机 EDID 无匹配比例（20:9 手机连 16:9 显示器的常态）：
     - `exactAspectMatch = false`，诚实降级到**宽高比最接近手机且清晰度最高（≤1080p，如 `1920×1080 @ 60Hz`）**的档位；
     - 智能生成 `honestNotice`：
       - 若当前手机不在满屏铺满（`scaleMode != ViewScaleMode.adaptiveFill || fillRatio < 0.95`）：提示「宿主机未提供 ${phoneRatioText} 模式，已匹配 ${mode.resolutionLabel}，可在下方『自适应铺满』调节填充度去黑边」；
       - 若当前已是 100% 自适应铺满：提示「宿主机未提供 ${phoneRatioText} 模式，已匹配 ${mode.resolutionLabel}（当前已开启自适应铺满）」。

4. **档位 3：「手动选择分组」`groupDisplayModes(...)`**：
   - **常用档（`commonModes`）**：按分辨率去重（每分辨率取 `_pickPreferredRefreshRate` 优选刷新率），收录常见实用档（`1280×720`、`1280×800`、`1440×900`、`1600×900`、`1680×1050`、`1920×1080`、`1920×1200`、`2560×1440`、`2560×1600`）并强制包含**当前生效档**与**原始默认档**，按清晰度从低到高排序。
   - **全部可用档（`allModes`）**：保留宿主机返回的完整列表（含高刷档位），按宽度降序、高度降序、刷新率降序排列，标注 `isCurrent` / `isOriginal`。

5. **本地单调倒计时器 `DisplayConfirmClock` + 错误码文案翻译 `formatDisplayModeError(String code)`**：
   - `DisplayConfirmClock` 封装 `Stopwatch`（可注入测试时钟），收到 `pending_confirm` 时以 `(confirmRemainingMs > 0 ? confirmRemainingMs : 15000).clamp(1000, 30000)` 启动本地倒计时，提供 `remainingSeconds` 与 `isExpired`，彻底免疫跨端系统时间偏差。
   - 错误码友好文案映射：`control_disabled`（当前为只读观看模式）、`ephemeral_forbidden`（临时单次授权会话禁止修改分辨率）、`unsupported_platform`（仅支持 Windows 被控端）、`data_only_session`（当前为纯数据会话）、`helper_timeout` / `helper_unavailable`（电脑端辅助进程响应超时，请重试）。

### M1.3 DataChannel 协议接入（`airdesk-android/lib/services/webrtc_session_service.dart`）
1. **新增状态字段**：
   - `HostDisplayModesSnapshot? hostDisplayModes`
   - `HostDisplayModeState hostDisplayModeState = const HostDisplayModeState()`
   - `bool hostDisplayModesLoading = false`
2. **新增发送方法**（全部走 `sendReliable`，通过 `ctrl-reliable` 通道）：
   - `requestHostDisplayModes({int viewerWidth = 0, int viewerHeight = 0})` → 发送 `{'t': 'display:modes_req', 'displayId': activeDisplayId, 'viewerWidth': viewerWidth, 'viewerHeight': viewerHeight}`，置 `hostDisplayModesLoading = true`。
   - `setHostDisplayMode({required int width, required int height, int refreshRate = 0, String? deviceName})` → 前置校验 `controlEnabled`，发送 `{'t': 'display:set_mode', 'displayId': activeDisplayId, if (deviceName != null && deviceName.isNotEmpty) 'deviceName': deviceName, 'width': width, 'height': height, 'refreshRate': refreshRate}`。
   - `confirmHostDisplayMode()` → 发送 `{'t': 'display:confirm_mode'}`。
   - `revertHostDisplayMode({String deviceName = ''})` → 发送 `{'t': 'display:revert_mode', if (deviceName.isNotEmpty) 'deviceName': deviceName}`。
3. **`_handleDcMessage` 接收处理**：
   - `t == 'display:modes'`：反序列化为 `HostDisplayModesSnapshot`，置 `hostDisplayModesLoading = false`；若附带 `state` 则同步更新 `hostDisplayModeState`；`notifyListeners()`。
   - `t == 'display:mode_state'`：反序列化为 `HostDisplayModeState`；
     - 若 `error.isNotEmpty && !ok`：通过 `_emitToast(formatDisplayModeError(error))` 提示；
     - 若 `status == 'reverted_timeout'`：提示「15 秒未确认，已自动还原电脑原始分辨率」；
     - 若 `status == 'reverted_manual'`：提示「已还原电脑原始分辨率」；
     - 若 `status == 'confirmed'`：提示「已保留新分辨率（退出或断连将自动还原）」；
     - 切换成功或还原成功后，若先前拉取过模式列表，顺便异步刷新一次 `display:modes_req` 保持「当前」标记同步。
4. **生命周期与权限联动**：
   - **切屏 (`switchDisplay` 及 `displays:list` 检测到 `activeDisplayId` 变化)**：立刻将 `hostDisplayModes = null`、`hostDisplayModesLoading = false`，防止把主屏模式列表误发给副屏；若当前「画面」面板打开，自动重新请求新显示器的 `display:modes_req`。
   - **收回控制权 (`perm` / `session:permission_updated` 变为 `controlEnabled == false`)**：通知 UI 立即关闭手动分辨率子弹层与确认横幅交互状态。
   - **断连 / 会话清理 (`disconnect` / `_cleanupRtc`)**：重置 `hostDisplayModes = null`、`hostDisplayModeState = const HostDisplayModeState()`、`hostDisplayModesLoading = false`。

---

## Phase M2｜Android 交互层、确认横幅与触控重校准

### M2.1 右侧抽屉「画面」Tab 改版（`airdesk-android/lib/widgets/stage/stage_overlays.dart`）
复用现有右侧悬浮抽屉 `StageControlDrawer`（横屏宽度 ≤ 46%，不遮挡主画面），将「画面」Tab 重排为清晰的三段结构：

1. **第一区块：「电脑屏幕分辨率（实际修改 PC 桌面）」**
   - **状态头**：显示当前显示器名称与生效分辨率（如 `主屏 · 1920×1080 @ 60Hz`）；若该屏或任意屏已修改，额外显示「已临时修改」角标。
   - **权限/支持态拦截条**：
     - `!session.controlEnabled` → 全部切换按钮置灰，显示「仅观看模式，无法修改电脑分辨率」；
     - `hostDisplayModes?.error == 'ephemeral_forbidden'` / `'unsupported_platform'` → 置灰并显示对应原因；
     - 首次进入或加载中 → 显示轻量刷新图标与骨架/加载态，支持点击「刷新列表」。
   - **2 个快捷档按钮（并排大按钮，带目标分辨率副标题）**：
     - **「适合手机触控」**：副标题显示匹配出的具体档位（如 `1600×900 · 60Hz`）及「推荐」标签；
     - **「匹配手机比例」**：副标题显示匹配出的具体档位（如 `1920×1080 · 60Hz`）；若为 20:9 诚实降级，下方展示一行低干扰提示条（含「铺满」联动提示）。
   - **手动选择入口 & 常驻「恢复原始分辨率」按钮**：
     - 「手动选择分辨率（共 N 档）」按钮：
       - **竖屏模式**：弹出半高 `ModalBottomSheet`；
       - **横屏模式**：在右侧抽屉内部切换为二级列表子视图（带返回箭头），**避免横屏 BottomSheet 占满垂直高度导致列表无法滚动**；
       - 列表内分「常用档」与「全部可用档（折叠/展开）」两组，清晰标注 `当前`、`原始默认` 与 `推荐` 标签。
     - **「恢复原始分辨率」按钮**：只要 `hostDisplayModeState.hasModifiedMode == true` 就常驻高亮在区块顶部/底部（若多屏均被修改，可提供「恢复当前屏」与「恢复全部屏」选项）。
   - **点击切档后的防遮挡联动**：发送 `display:set_mode` 后**自动收起右侧抽屉**（`onCloseDrawer()`），让出 100% 屏幕视野方便用户确认背景变化并直接点击顶部确认横幅。

2. **第二区块：「推流画质与帧率（仅影响传输编码）」**
   - 保留原 4 档 `ScenePreset`（办公/流畅/局域网超清/省流）与刷新机制，仅更新分组标题与一行小字说明「调整传输码率与采集上限，不改变电脑桌面大小」。

3. **第三区块：「屏幕与分辨率适配（缩放与黑边填充）」+「屏幕方向」**
   - 保留既有 `自适应铺满 / 原比例 / 自由缩放` + 黑边填充度滑块 + `横屏 / 竖屏` 本地方向切换，与上方真实分辨率切换自然衔接。

### M2.2 顶部 15 秒高对比度确认横幅（新建 `airdesk-android/lib/widgets/stage/stage_display_confirm_banner.dart`）
- 仅在 `session.phase == SessionPhase.connected && session.controlEnabled && session.hostDisplayModeState.isPendingConfirm` 时展示。
- 位置：屏幕顶部居中 + `SafeArea(bottom: false)`；层级高于 `StageShortcutBar`（若同时触发 `StageSecureDesktopBanner`，垂直向下错开避免重叠）。
- 视觉与触控设计：
  - 深色高对比度毛玻璃卡片 + 琥珀/青色高亮边框；
  - 文本展示：`已切换电脑分辨率为 1600×900 @ 60Hz，15 秒内未确认将自动还原`；
  - 两个大触控区按钮（最小高度 `44dp`，防止切完分辨率手忙脚乱点偏）：
    - **「保留 (${remainSec}s)」**（高对比实心主按钮，点击发 `display:confirm_mode`）；
    - **「立即还原」**（醒目描边按钮，点击发 `display:revert_mode` 还原当前 `pendingDeviceName`）。
- 倒计时驱动：
  - 使用 `DisplayConfirmClock`（基于 `Stopwatch` + `Timer.periodic(250ms)`），以 `confirmRemainingMs ?? 15000` 启动；
  - 倒计时归 `0` 时，横幅文案变为「正在等待电脑端自动还原…」，等待 Host 推回 `display:mode_state (reverted_timeout)` 后自然消失（防止因网络 RTT 抖动提前关闭 UI）。

### M2.3 视频帧变更触控重校准与防误触联动（`airdesk-android/lib/pages/remote_stage_page.dart`）
1. **监听视频帧尺寸变更（`widget.session.remoteRenderer.addListener(_onRendererValueChanged)`）**：
   - 记录 `_lastVideoFrameSize`（结合 `rotation` 计算有效宽高）。
   - 当 `renderer.value.width > 0 && renderer.value.height > 0` 且有效尺寸相对 `_lastVideoFrameSize` 发生变化时：
     - 立即重置 `_zoomCtrl.value = Matrix4.identity()`（防止 `freeZoom` 下旧平移/缩放矩阵导致新分辨率画面偏移或越界）；
     - 重置 `_doubleTapSnap.reset()`（清除旧分辨率缓存的双击锚点）；
     - 重置 `_kbPanOffsetY = 0.0`、`_userOverrodeKbPan = false`；
     - 触发轻度 `setState` 同步刷新直触、触控板虚拟光标和调试 HUD 显示的当前流分辨率。
2. **权限变更即时关闭**：
   - 在 `_onSessionUpdated()` 中检测 `controlEnabled` 从 `true` 变为 `false` 时，立即关闭手动分辨率二级视图/BottomSheet，停止本地确认倒计时器。
3. **打开「画面」Tab 自动拉取模式列表**：
   - 当用户打开右侧抽屉且当前在「画面」Tab（或从其他 Tab 切回「画面」Tab），若 `hostDisplayModes == null` 且非加载中，自动带上手机物理横屏像素 `requestHostDisplayModes(viewerWidth: ..., viewerHeight: ...)`。
   - 当在抽屉内切换宿主机显示器（`onSwitchDisplay`）后，自动重新拉取新显示器的 `display:modes_req`。
4. **明确不触发切屏**：
   - `LayoutBuilder` 内的 `orientationChanged` / `sizeFlipped` 块继续仅做本地手势与缩放矩阵复位，**绝对不调用任何 `setHostDisplayMode`**。

---

## Phase M3｜全量自动化测试与真机验收路径

### M3.1 单元测试与静态检查
1. **协议契约门禁**：
   - `node d:\GAME\desktop\protocol\verify-contracts.mjs` → 全绿，确认无未登记字面量、四端协议一致。
2. **Host & Relay 自动化测试**：
   - `npm --prefix d:\GAME\desktop\airdesk-desktop-host test` → 覆盖多屏 Map 防串屏、未确认跨屏切换自动先还原、`confirmRemainingMs` 递减、断连 20s / 急停 / 退出全量还原。
   - `npm --prefix d:\GAME\desktop\airdesk-relay-server test` → 回归全绿。
3. **Android 静态分析与单元测试**：
   - 新增 `airdesk-android/test/display_mode_selector_test.dart`，覆盖：
     - 16:9 屏幕「适合触控」优先级（`1600×900 → 1280×720 → 1920×1080`）与 59/60Hz 偏好；
     - 16:10 屏幕「适合触控」优先级（`1440×900 → 1280×800 → 1920×1200`）；
     - 高 DPI（`scaleFactor = 1.75`）跳过 `720p` 保护；
     - 20:9 手机「匹配手机比例」诚实降级与铺满联动提示文案；
     - 常用档 / 全部档分组与 `当前` / `原始默认` 标记；
     - `DisplayConfirmClock` 单调倒计时（模拟手机时钟领先 PC 60 秒 / 落后 PC 60 秒均准确显示 `15s → 0s`）；
     - 模型 JSON 编解码与边界容错。
   - 新增 Widget 测试（验证只读态按钮禁用、确认横幅「保留 / 立即还原」回调、权限被收回时横幅消失）。
   - 执行 `flutter analyze`（0 warning / 0 error）与 `flutter test`（全绿）。

### M3.2 真机端到端 5 大核心验收场景
打包 Android APK 安装至真机，连接 Windows Host 实测：
1. **快捷档切换 + 保留闭环**：点「适合手机触控」→ 抽屉自动收起 → 顶部弹出高对比度 15s 横幅 → 观察 PC 桌面分辨率变更且 WebRTC 画面无黑屏卡死地平滑变帧 → 点「保留」→ 再次打开抽屉确认显示「恢复原始分辨率」按钮并一键还原成功。
2. **15 秒未确认自动回滚**：切换分辨率后不点任何按钮，静等 15 秒 → 电脑自动还原原始分辨率，手机弹出回滚提示且确认条关闭。
3. **中途断网自动回滚（20 秒窗口）& 主动断开立即回滚**：
   - 切换并点击「保留」后，手机开飞行模式断开网络 → 等待 >20 秒，确认电脑自动还原；
   - 再次切换并保留后，直接点「断开连接并返回」→ 确认电脑**立即**还原。
4. **切分辨率后触控坐标精度验证**：从原生 2K/1080p 切到 `1600×900` 或 `1280×720` 后，在直触模式和触控板模式下分别点击 Windows 左下角开始菜单、右下角系统托盘时间、右上角窗口关闭 `×` 按钮，以及在「自由缩放」放大状态切分辨率确认无偏移。
5. **只读权限收回 & 多屏联动 & 重力旋转验证**：
   - 宿主端收回控制权，验证手机端入口立即置灰且确认条立即关闭；
   - 双屏环境下切屏后模式列表自动刷新；分别修改主/副屏后断开会话，确认两块屏全部还原；
   - 任意旋转手机横竖屏，确认 PC 桌面**完全不闪烁、不触发分辨率变更**。

---

## 改动文件清单总览

| 所属端 | 文件路径 | 改动类型 |
|---|---|---|
| 协议 | `protocol/airdesk-protocol.v2.json` | 修改（新增 `clientCapabilities.*.dynamicDisplayMode`） |
| Host | `airdesk-desktop-host/electron/modules/display-mode-manager.cjs` | 修改（多屏 `Map` 状态机 + `confirmRemainingMs` + `modifiedDevices`） |
| Host | `airdesk-desktop-host/electron/main.cjs` | 修改（`airdesk:display-mode-revert` 支持可选 `deviceName`） |
| Host | `airdesk-desktop-host/renderer/host.js` | 修改（透传 `confirmRemainingMs` / `modifiedDevices` / 单屏 `deviceName`） |
| Viewer | `airdesk-desktop-host/renderer/viewer.js` | 修改（倒计时优先用 `confirmRemainingMs` 免疫时钟偏移） |
| Host 测试 | `airdesk-desktop-host/test/run-tests.mjs` | 修改（新增多屏防串屏与 `confirmRemainingMs` 单测） |
| Android | `airdesk-android/lib/models/airdesk_models.dart` | 修改（新增 `HostDisplayMode` / `HostDisplayModeState` / `HostDisplayModesSnapshot`） |
| Android | `airdesk-android/lib/services/display_mode_selector.dart` | 新建（三档选档匹配器、分组器、本地单调倒计时、错误文案） |
| Android | `airdesk-android/lib/services/webrtc_session_service.dart` | 修改（`display:*` 收发状态、切屏清空重拉、权限与断连清理） |
| Android | `airdesk-android/lib/widgets/stage/stage_display_confirm_banner.dart` | 新建（顶部 15 秒高对比度大触控区确认横幅） |
| Android | `airdesk-android/lib/widgets/stage/stage_overlays.dart` | 修改（「画面」Tab 双区块重构、快捷档、手动分组与横屏二级视图） |
| Android | `airdesk-android/lib/pages/remote_stage_page.dart` | 修改（视频帧尺寸变更触控重校准、确认横幅挂载、权限联动、抽屉自动拉取） |
| Android 测试 | `airdesk-android/test/display_mode_selector_test.dart` | 新建（选档策略、高 DPI、20:9 降级、跨端时钟偏移与 Widget 测试） |
