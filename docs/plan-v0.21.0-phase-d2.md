# AirDesk `v0.21.0` Phase D2 详细实施方案：远程电源闭环、中继探活、本地音量滑块与办公细节

> **基线状态**：Phase D0 + Phase D1 已提交至分支 `feat/v0.21.0-desktop`（`0a61e4b`），`prebuild:win`、`verify-contracts.mjs`、`airdesk-relay-server test`、`airdesk-desktop-host test` 四项门禁全绿；`protocol/airdesk-protocol.v2.json` 已提前登记 `sys:power`、`sys:power_state` 且 `desktopViewer.relayProbe` 已设为 `supported`。
>
> **本阶段目标**：在不新增任何外部依赖、不触碰双向语音的前提下，补齐桌面控桌面「在线探活 → WoL 开机 → 操控 → 远程锁屏/睡眠/重启」完整闭环，并落地 HUD 本地音量滑块与可选焦点自动同步剪贴板，最终将 `airdesk-desktop-host` 升级至 **`v0.21.0`**。

---

## 0. 全局红线与既有单测防踩坑提示

1. **安全红线**：
   - `preload-viewer.cjs` 严禁暴露任何 Host 侧 `remotePower*` IPC；
   - `ephemeral` 临时会话**硬禁止**远程电源控制与焦点自动同步剪贴板；
   - `allowRemoteLock` 默认 `true`，`allowRemotePower`（睡眠/重启）默认 **`false`**；
   - 所有电源请求（无论成功还是被拒）强制经 `agentAudit.log(...)` 记入审计流水。
2. **协议与静态门禁防踩坑**：
   - `protocol/verify-contracts.mjs` 扫描 `host.js` / `viewer.js` 中的 `type: '...'` 字面量：DataChannel 载荷统一使用 `t: '...'`，内部对象禁用非信令 `type: '...'`；
   - `test/run-tests.mjs:2591` 要求 `viewer.js` 的 `cleanupRtc` 开头 `2000` 字符内出现 `controlEnabled = false;`——新增状态复位请放在 `controlEnabled = false;` **之后**；
   - `test/run-tests.mjs:3712,3716` 校验精确字面量 `if (qualityPopoverOpen || (e.target && e.target.closest && e.target.closest('.viewer-hud'))) return;` 与 `setQualityPopoverOpen(false);\n  showFloatingHud();`——新增 `audioPopoverOpen` / `powerConfirmOpen` 守卫请独立换行，勿修改该两行原文本。
3. **本阶段统一验收门禁（全部必须绿灯）**：
   ```powershell
   npm --prefix d:\GAME\desktop\airdesk-desktop-host run prebuild:win
   node d:\GAME\desktop\protocol\verify-contracts.mjs
   npm --prefix d:\GAME\desktop\airdesk-relay-server test
   npm --prefix d:\GAME\desktop\airdesk-desktop-host test
   ```

---

## Step D2.1｜远程电源快捷控制（纯模块 + Win32 原生真睡眠 + 审计闭环）

### 1. Host 策略持久化（`electron/modules/trust-store.cjs`）
- 在 `normalizeSettings(raw)`（`L190-L194`）和 `updateHostSettings(patch)`（`L210-L238`）中新增 2 项策略字段：
  - `allowRemoteLock`: `raw && typeof raw.allowRemoteLock === 'boolean' ? raw.allowRemoteLock : true`（默认允许）
  - `allowRemotePower`: `Boolean(raw && raw.allowRemotePower)`（控制睡眠/重启，默认关闭）

### 2. Win32 真睡眠支持（`native/win-input-helper.cs`）
> **关键避坑**：Windows 的 `rundll32.exe powrprof.dll,SetSuspendState 0,1,0` 会把字符串参数误判为非零布尔值，在开启休眠的系统上会触发 **Hibernate（休眠）** 而非 **Suspend（睡眠）**，导致很多主板无法 Wake-on-LAN！
- 在 `win-input-helper.cs` 新增 P/Invoke：
  ```csharp
  [DllImport("powrprof.dll", SetLastError = true)]
  static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool disableWakeEvent);
  ```
- 在 `Main(string[] args)`（`--audio-list` / `--audio-set` 旁）新增命令行模式 `--power-sleep`：调用 `SetSuspendState(false, false, false)` 并输出 `{"ok":true}` 或 `{"ok":false,"error":"..."}` JSON 后退出，确保进入真正的 S3 / Modern Standby 睡眠状态，兼容后续 WoL 唤醒。

### 3. 新建纯控制模块（`electron/modules/remote-power.cjs`）
- 零外部依赖、全依赖注入，导出 `VALID_POWER_ACTIONS = ['lock', 'sleep', 'restart']` 与 `createRemotePowerManager(opts)`：
  - 依赖项：`platform`、`getSessionGate()`（返回 `{ hasActiveSession, authoritativeControlEnabled, ephemeral, caller }`）、`getPowerPolicy()`（返回 `{ allowRemoteLock, allowRemotePower }`）、`auditLogger`、`execLock`、`execSleep`、`execRestart`、`onBeforeDisconnectPower(action)`（用于 `sleep`/`restart` 前发送 `session:close` 与状态回执）、`graceDelayMs = 400`；
  - `getPolicyState()`：返回 `{ supported: platform === 'win32', allowRemoteLock, allowRemotePower, ephemeralBlocked: Boolean(gate.ephemeral), controlEnabled: Boolean(gate.authoritativeControlEnabled) }`；
  - `execute(action)`：
    1. 校验 `action` 白名单（否则返回 `invalid_action`）；
    2. 校验 `platform === 'win32'`（否则 `unsupported_platform`）；
    3. 权威门控顺序校验：`hasActiveSession` → `authoritativeControlEnabled` → `!ephemeral`（`ephemeral_forbidden`）→ 分级策略（`lock` 查 `allowRemoteLock`，`sleep`/`restart` 查 `allowRemotePower`，拒绝码分别为 `remote_lock_disabled` / `remote_power_disabled`）；
    4. 单飞并发锁（防止连点触发两次重启/睡眠，冲突返回 `power_action_in_flight`）；
    5. 无论成功还是被拒，统一写入 `auditLogger.log({ reqId, caller, mode: 'power', tool: 'sys:power:' + action, target: action, ok, errorCode, error })`；
    6. `sleep` / `restart`：先调 `onBeforeDisconnectPower(action)`，等待 `graceDelayMs` 让信令发出，再执行系统调用；
       - 默认执行器：`lock` 用 `execFile('rundll32.exe', ['user32.dll,LockWorkStation'])`；`sleep` 用 `execFile(resolveWinHelperExePath(), ['--power-sleep'])`；`restart` 用 `execFile('shutdown.exe', ['/r', '/t', '3'])`。

### 4. 主进程与 Preload 接线（`electron/main.cjs` & `electron/preload.cjs`）
- `main.cjs`：
  - 实例化 `remotePowerManager`（接入 `trustStore`、`agentAudit`、`helperManager.resolveWinHelperExePath`）；
  - 在 `airdesk:update-host-settings` 中检测 `allowRemoteLock` / `allowRemotePower` 变更后，向 `mainWindow` 推送 `'airdesk:power-policy-changed'`；
  - 新增 2 个 **Host-only** IPC（`validateIpcSender(event, 'host')`，绝不暴露给 `preload-viewer.cjs`）：
    - `airdesk:remote-power-get-state`
    - `airdesk:remote-power-execute`（参数 `{ action, caller }`）
- `preload.cjs`：暴露 `getRemotePowerState`、`executeRemotePower`、`onPowerPolicyChanged`。

### 5. Host 面板与信令接线（`renderer/index.html` & `renderer/host.js`）
- `index.html`（`#allowRemotePrivacyCurtain` 旁，约 `L470`）：增加 2 枚 `toggle-chip` 开关：
  - `#allowRemoteLock`：「允许受信任设备远程锁屏（默认开启）」
  - `#allowRemotePower`：「允许受信任设备远程睡眠 / 重启（默认关闭）」
- `host.js`：
  - 建连 `reliableDc` 打开时、`onPowerPolicyChanged` 回调时，主动向控制端推送 `{'t': 'sys:power_state', ...policyState}`；
  - `reliableDc.onmessage` 处理 `data.t === 'sys:power'`：
    - 若为 `sleep`/`restart` 且执行被允许，先推送 `sys:power_state(accepted: true, action)` 并经信令发 `session:close(reason: action === 'sleep' ? 'host_sleeping' : 'host_restarting')`；
    - 否则将 `ok / error / action / state` 经 `sys:power_state` 回传给 Viewer。

### 6. Viewer HUD 电源入口与二次确认（`renderer/index.html` & `renderer/theme.css` & `renderer/viewer.js`）
- 在 `#vHudKeysPopover`（`L890-L915`）底部加分隔线与「远程电源」区块（3 枚按钮：`🔒 锁屏`、`🌙 睡眠`、`↻ 重启` + 策略状态说明文案 `#vHudPowerNote`），复用既有按键弹层不让顶栏变拥挤；
- 在 `#viewerStage` 新增轻量内嵌确认浮层 `#vHudPowerConfirmModal`（睡眠 / 重启专用）：
  - 显示警告文案：「确定要使远端电脑进入睡眠 / 重启吗？请确认远端工作已保存」；
  - 若当前主机已记录 `macAddress`，明确显示「已记录 MAC（`AA:BB:...`），同局域网可通过 WoL 唤醒」；未记录 MAC 则红色提示「未记录该主机 MAC，睡眠后无法远程唤醒」；
  - 确认后发送 `{'t': 'sys:power', 'action': ...}`；锁屏直接发送无需二次弹窗。

---

## Step D2.2｜Desktop Viewer 中继批量在线探活（`client:probe_hosts`）

### 1. 纯探活函数（`renderer/modules/signaling-client.mjs`）
- 新增并导出 `probeRelayHosts(relayUrl, hostIds, { WebSocketImpl, timeoutMs = 3000 } = {})`：
  - 复用 `normalizeSignalingWsUrl`（或标准 `https->wss / http->ws + /ws/signaling` 规范化）；
  - 去重并截取最多 32 个 `hostId`；
  - 建立临时 WebSocket，`onopen` 发送 `{ type: 'client:probe_hosts', hostIds }`，收到 `{ type: 'client:hosts_status', hosts }` 或超时/错误后立即关闭临时 WS 并返回 `{ ok, hosts, error }`（绝不泄漏悬空连接）。

### 2. Viewer 常用主机列表探活与 WoL 闭环（`renderer/index.html` & `renderer/theme.css` & `renderer/viewer.js`）
- `index.html`（`#vSavedHostsList` 标题栏旁，约 `L957`）：新增「刷新在线状态」小按钮 `#vBtnProbeSavedHosts`；
- `viewer.js`：
  - 维护 `savedHostProbeStatus = new Map()`（`hostId -> { online, busy, checkedAt }`）与单飞锁 `probeHostsInFlight`；
  - 新增 `probeSavedRelayHosts()`：按 `lastSignalingUrl` 分组并发调用 `probeRelayHosts(...)`，更新 `savedHostProbeStatus` 并重绘 `renderSavedHosts()`；
  - 在启动加载完历史主机后自动触发一次轻量探活，点刷新按钮可手动重探；
  - `renderSavedHosts()` 为每条历史主机展示状态圆点徽标（绿点 `中继在线` / 琥珀点 `在线·忙碌` / 灰点 `离线`）；
  - 点击离线主机的「唤醒」按钮成功发送 WoL 后，启动 `3s × 10 次（30s）` 轮询探活（复用 `probeSavedRelayHosts` + 局域网发现），探测到目标上线后停止轮询并在状态栏提示「主机已上线，点击秒连」（切换会话或窗口卸载时清理定时器）。

---

## Step D2.3｜Viewer HUD 本地播放音量滑块（零协议改动）

1. **持久化（`electron/modules/viewer-store.cjs`）**：
   - 新增规范化函数 `normalizeAudioVolume(raw)`：夹紧至 `[0, 1]` 并保留 2 位小数，缺省 `1`；
   - `prefs` 新增 `audioVolume: 1`，在 `defaultState` / `ensureLoaded` / `updatePrefs` 中完整读写。
2. **HUD 音量弹层（`renderer/index.html` & `renderer/theme.css` & `renderer/viewer.js`）**：
   - 将 `#vHudAudioBtn` 包裹在 `.hud-quality-wrap` 内，新增紧凑弹层 `#vHudAudioPopover`（宽 `220px`）：
     - 顶部「远端监听音量」+ 百分比 `#vHudAudioVolLabel`；
     - `<input id="vHudAudioVolSlider" type="range" min="0" max="100" step="5" value="100" />`；
     - 静音/取消静音按钮 `#vHudAudioMuteBtn`；
   - 行为细节：
     - `viewerAudio` 挂载音轨时与初始化时同步应用 `viewerAudio.volume = normalizeAudioVolume(viewerPrefs.audioVolume)`；
     - 拖动滑块实时改 `viewerAudio.volume`（若拖到 `> 0` 且当前静音则自动解除静音，拖到 `0` 显示静音态），`change` 时节流落盘到 `viewerUpdatePrefs({ audioVolume })`；
     - 按钮文案保留简洁状态标识，不破坏既有顶栏宽度。

---

## Step D2.4｜可选「窗口焦点自动同步文字剪贴板」开关

1. **持久化（`electron/modules/viewer-store.cjs`）**：
   - `prefs` 新增 `autoSyncClipboard: false`（默认关闭，严格遵守隐私红线）。
2. **UI 与聚焦触发逻辑（`renderer/index.html` & `renderer/viewer.js`）**：
   - 在 `#vHudQualityPopover` 中新增开关行 `#vHudAutoSyncClipCheck`：「切回远程窗口自动推送文字剪贴板（仅非临时会话）」；
   - `viewer.js` 维护 `lastAutoSyncedClip = ''` 与 `activeSessionEphemeral = false`（在 `client:approved` 中记录 `Boolean(msg.ephemeral)`，断连清零）；
   - 在 `window` `focus` 事件触发时：仅当 `viewerPrefs.autoSyncClipboard === true && pc && controlEnabled && !activeSessionEphemeral && reliableDc?.readyState === 'open'` 时调用 `window.airdeskAPI.viewerReadClipboard()`：
     - 若返回非空文本、长度 `<= 100000` 且与 `lastAutoSyncedClip` 不同，发送 `{'t': 'clip:push', 'text'}` 并更新 `lastAutoSyncedClip`（同时在 `clip:data` 拉取远端文字时同步更新 `lastAutoSyncedClip`，防止来回乒乓回推！）。

---

## Step D2.5｜单测补齐、版本号升 `v0.21.0` 与文档收口

1. **单测（`airdesk-desktop-host/test/run-tests.mjs`）**：新增 `runV0210PhaseD2Tests()`，全覆盖：
   - `remote-power.cjs`：默认策略（`allowRemoteLock: true`、`allowRemotePower: false`）、`ephemeral` 硬禁止、`controlEnabled=false` 拒绝、`sleep`/`restart` 先回调 `onBeforeDisconnectPower` 再执行、全量审计记录验证；
   - `trust-store.cjs`：`allowRemoteLock` / `allowRemotePower` 默认值与持久化；
   - `viewer-store.cjs`：`audioVolume` 夹紧（`<0`、`>1`、`NaN`）与 `autoSyncClipboard` 默认 `false` 持久化；
   - `signaling-client.mjs`：`probeRelayHosts` mock WebSocket 成功、去重、超时自动关闭；
   - 安全隔离静态断言：`preload-viewer.cjs` 不得包含 `remotePower`；`win-input-helper.cs` 包含 `--power-sleep` 与 `SetSuspendState(false, false, false)`。
2. **版本与文档**：
   - `airdesk-desktop-host/package.json`：`version` 升级至 **`0.21.0`**；
   - `CHANGELOG.md`：新增 `## [v0.21.0] - 2026-12-15` 条目（完整涵盖 D0 + D1 + D2）；
   - `airdesk-desktop-host/ROADMAP.md`：追加 `P8：双端深度操控闭环（v0.20.0 ~ v0.21.0）` 阶段条目。

---

## 文件变更清单（Phase D2）

| 文件 | 变更内容 |
| :--- | :--- |
| `airdesk-desktop-host/native/win-input-helper.cs` | 新增 `--power-sleep`（Win32 `SetSuspendState(false, false, false)` 真睡眠） |
| `airdesk-desktop-host/electron/modules/remote-power.cjs`（新建） | 远程电源控制纯模块（权限/`ephemeral` 门控 + 审计 + 优雅断连执行） |
| `airdesk-desktop-host/electron/modules/trust-store.cjs` | 新增 `allowRemoteLock`（默认开）与 `allowRemotePower`（默认关） |
| `airdesk-desktop-host/electron/modules/viewer-store.cjs` | 新增 `audioVolume`（默认 `1`）与 `autoSyncClipboard`（默认 `false`） |
| `airdesk-desktop-host/electron/main.cjs` & `preload.cjs` | 接入 `remotePowerManager` 与 2 个 Host-only IPC（不暴露给 `preload-viewer.cjs`） |
| `airdesk-desktop-host/renderer/modules/signaling-client.mjs` | 新增并导出可单测 `probeRelayHosts` |
| `airdesk-desktop-host/renderer/index.html` & `theme.css` & `host.js` & `viewer.js` | Host 电源策略开关、Viewer 电源按钮 + 二次确认弹窗、中继在线探活 + WoL 轮询、HUD 本地音量滑块弹层、焦点自动同步文字剪贴板 |
| `airdesk-desktop-host/test/run-tests.mjs` | 新增 `runV0210PhaseD2Tests()` 全量单测 |
| `airdesk-desktop-host/package.json` & `CHANGELOG.md` & `ROADMAP.md` | 版本号升至 `0.21.0` 并补齐变更日志 |
