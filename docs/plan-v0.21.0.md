# AirDesk `v0.21.0` 实施方案：电脑控电脑专版（Desktop Viewer → Desktop Host 深度操控与完整闭环）

> **版本定位与承接关系**：
> - 前一批 **`v0.20.0`（手机连电脑专版）** 已在 PR #19 完成并通过 `flutter analyze`、`flutter test (50/50)`、`verify-contracts.mjs` 与 Relay 17 项冒烟测试。
> - 本批 **`v0.21.0`（电脑控电脑专版）** 聚焦桌面端控桌面端的高频办公与完整闭环，同时顺手修掉 `.github/workflows/ci.yml` 的历史 CI 依赖缺陷并收口工作区既有 `saved-host-item` UI 修复。
> - **严格遵守已拍板边界**：
>   1. 系统键透传仅做全屏 **`navigator.keyboard.lock()` + HUD 快捷组合键菜单**，**不上 `WH_KEYBOARD_LL` 低级钩子**；
>   2. 无驱动动态分辨率匹配基于 Windows 原生 `EnumDisplaySettingsEx` / `ChangeDisplaySettingsEx(..., 0)`，强制落地 **四层防黑屏/崩溃自动回滚安全网**；
>   3. **双向语音 / 麦克风透传已拆出本周期**；声音控制仅做 **Viewer HUD 本地播放音量滑块**（零协议改动）；
>   4. 远程电源控制遵循 **「锁屏默认开、睡眠/重启默认关（需 Host 手动开启 + Viewer 二次确认）、`ephemeral` 一律硬禁止、全量写入审计」**。

---

## 0. 全局红线与全阶段验收门禁

1. **零内核驱动、零外部 npm 依赖**：全部能力基于 Electron / Chromium 标准 API、Node 内置模块与现有 Win32/macOS 原生 Helper 实现。
2. **协议严格向后兼容（`protoVersion = 2`）**：
   - 不升级 `protoVersion`，新增 DataChannel `t:` 类型统一登记到 `protocol/airdesk-protocol.v2.json`；
   - 严守 `protocol/verify-contracts.mjs` 扫描红线：不在 `host.js` / `viewer.js` 中新增未在协议真值表登记的 `type: '...'` 字面量（DataChannel 载荷一律用 `t: '...'`，内部事件对象用 `kind` 或 `action` 字段避免误匹配）。
3. **IPC 最小权限隔离**：
   - `electron/preload-viewer.cjs` 仅暴露 Viewer 侧必需 API，严禁把 Host 侧的电源执行、显示模式修改、输入注入等高权 IPC 暴露给独立 Viewer 弹窗；
   - 所有主进程 IPC 入口继续按 `validateIpcSender(event, role)` 严格校验调用方角色。
4. **每阶段必须全绿的自动化门禁**：
   ```powershell
   node d:\GAME\desktop\protocol\verify-contracts.mjs
   npm --prefix d:\GAME\desktop\airdesk-relay-server test
   npm --prefix d:\GAME\desktop\airdesk-desktop-host test
   ```
   以及 PR 推送后 GitHub Actions CI **4/4 Job 全绿**（含修复后的 `Desktop Host Syntax & Win Helper Build`）。

---

## Phase D0｜CI 修复、既有 UI 收口与协议 v2 桌面端契约扩展

### D0.1 修复历史 CI 依赖缺口（`.github/workflows/ci.yml`）
- **问题**：`desktop-check`（`L36-L51`）仅在 `airdesk-desktop-host` 执行了 `npm ci`，未安装 `airdesk-relay-server/node_modules`，导致 `managed-relay.cjs` 开发态回退单测加载 `../airdesk-relay-server/server.mjs` 时报 `Cannot find package 'ws'`。
- **改动**：在 `desktop-check` 的 `npm test` 之前增加一步：
  ```yaml
  - name: Install relay server deps for managed-relay fallback tests
    working-directory: airdesk-relay-server
    run: npm ci
  ```
- **顺手收口**：核验并纳入工作区既有的 `airdesk-desktop-host/renderer/theme.css` 与 `viewer.js` 的 `saved-host-item` UI 修复（确保不影响现有单测）。

### D0.2 协议契约扩展（`protocol/airdesk-protocol.v2.json`）
1. `dataChannels.ctrl-reliable` 追加：
   - `"display:modes_req"`（Viewer → Host：请求当前/指定显示器的合法原生显示模式列表）
   - `"display:modes"`（Host → Viewer：返回支持状态、当前模式、原始模式与候选模式列表）
   - `"display:set_mode"`（Viewer → Host：请求临时切换目标显示器分辨率/刷新率）
   - `"display:confirm_mode"`（Viewer → Host：在 15 秒倒计时内确认保留新分辨率）
   - `"display:revert_mode"`（Viewer → Host：立即手动还原原始分辨率）
   - `"display:mode_state"`（Host → Viewer：通知切换结果、待确认倒计时、回滚原因）
   - `"sys:power"`（Viewer → Host：`action: 'lock' | 'sleep' | 'restart'`）
   - `"sys:power_state"`（Host → Viewer：上报远程电源策略开关状态及执行回执）
2. `clientCapabilities.desktopViewer.relayProbe` 由 `"planned"` 更新为 `"supported"`。
3. 既有 `m:btn` 的 `button` 枚举在文档与校验中扩展为 `'left' | 'right' | 'middle' | 'x1' | 'x2'`（零新增消息类型，向后兼容）。

---

## Phase D1｜跨机办公与核心操控（P0）

### D1.1 全屏系统键锁定 + HUD 快捷组合键胶囊
> 明确**不上 `WH_KEYBOARD_LL` 低级钩子**，在现有 `before-input-event` 基础上叠加 Chromium Keyboard Lock API 与 HUD 快捷组合键。

1. **全屏 `navigator.keyboard.lock()`（`renderer/viewer.js` & `renderer/index.html`）**：
   - 在 `viewer.js` 新增用户可控的「捕获系统键」开关状态（`captureSystemKeys`，默认 `true`，持久化到 `viewerPrefs`）；
   - 在 `syncHotkeyCaptureState()`（`L682-L688`）中：
     - 当 `shouldCapture === true`（已连接 + 有控制权 + 全屏 + `captureSystemKeys` 开启）时，除调用 `window.airdeskAPI.viewerSetHotkeyCapture(true)` 外，同时安全调用：
       ```js
       if (navigator.keyboard && typeof navigator.keyboard.lock === 'function') {
         navigator.keyboard.lock([
           'AltLeft', 'AltRight', 'Tab', 'MetaLeft', 'MetaRight', 'Escape', 'F11',
         ]).catch(() => {});
       }
       ```
     - 当退出全屏、失焦、切只读、断开或按 `Ctrl+Alt+Shift+F` 逃生键时，立即调用 `navigator.keyboard.unlock()` 并调用 `releaseAllRemoteKeys(...)`；
     - 进入全屏系统键锁定时，通过现有 `setTransferBanner` / 轻量提示条显示 3 秒提示：「已开启系统键透传（Alt+Tab / Win），按 Ctrl+Alt+Shift+F 强制退出」。
2. **HUD 快捷组合键菜单（`renderer/index.html` & `renderer/viewer.js` & `renderer/theme.css`）**：
   - 在 `#viewerHudBar` 新增「按键」弹出菜单按钮（`#vHudKeysBtn` + `#vHudKeysPopover`，样式与 `#vHudQualityPopover` 保持恒定深色磨砂一致）；
   - 内置 5 组高频/OS 保留组合键：
     - `Alt+Tab`（切换远端窗口）
     - `Win+D`（显示远端桌面）
     - `Win+L`（远端快捷锁屏）
     - `Ctrl+Shift+Esc`（远端任务管理器）
     - `Ctrl+Alt+Del`（调用既有 `{'t': 'sys:sas'}`；若被控端未装提权服务给出清晰提示）
   - 组合键发送辅助函数 `sendRemoteKeyCombo(codes)`：按序发 `k:down`，延时 `25ms` 按逆序发 `k:up`，发完自动关闭弹层并将焦点归还 `viewerStage`。
   - 弹出菜单顶部附带「全屏捕获系统键（Alt+Tab / Win）」勾选开关。

### D1.2 无驱动动态分辨率匹配（含四层防黑屏安全网）

1. **Win32 原生显示模式枚举与临时切换（`native/win-input-helper.cs`）**：
   - **关键架构约束**：必须由运行在交互用户会话中的 **`win-input-helper.exe`** 执行（绝不能走 Session 0 或经 `elevatedPipeClient` 路由）。
   - 新增 P/Invoke：`EnumDisplayMonitors`、`GetMonitorInfoExW`（获取物理边界 `rcMonitor` 与设备名 `szDevice`，如 `\\.\DISPLAY1`）、`EnumDisplaySettingsExW`、`ChangeDisplaySettingsExW`（`dwflags = 0` 临时生效，绝不写 `CDS_UPDATEREGISTRY`）。
   - 支持 3 条 JSON 命令（输入经 stdin，结果经 stdout 异步回传 `{ event: 'display_modes_result' | 'display_mode_changed', reqId, ... }`）：
     - `sys:display_modes`：按物理像素矩形匹配目标显示器 `szDevice`，枚举全部合法原生模式（过滤宽 `< 800` 或高 `< 600`、色深 `< 32`，去重同一分辨率保留最高合法刷新率及 60Hz 档，返回 `deviceName`、`current` 与去重排序后的 `modes[]`）；
     - `sys:display_set_mode`：若该 `deviceName` 尚未记录原始模式，先缓存到 `_savedDisplayModes[deviceName]`，再调用 `ChangeDisplaySettingsExW(deviceName, ref dm, IntPtr.Zero, 0, IntPtr.Zero)`；切换成功后立即调用 `RefreshVirtualScreenBounds(true)`；
     - `sys:display_revert_mode`：还原指定或全部 `_savedDisplayModes` 中的原始 `DEVMODE` 并清空缓存，立即调用 `RefreshVirtualScreenBounds(true)`。
   - **崩溃/强杀兜底（安全网 #2）**：在 `Main()` 的 `finally` 块中无条件调用 `RevertAllSavedDisplayModes()`——只要 Electron 主进程崩溃、退出或管道 `stdin` EOF，Helper 退出前必定把显示器还原回原始分辨率！
2. **主进程状态机纯模块（新建 `electron/modules/display-mode-manager.cjs`）**：
   - 零外部依赖、全依赖注入（便于 `run-tests.mjs` 完整单测），管理：
     - **权限门控**：仅 `hasActiveSession && authoritativeControlEnabled && !ephemeral && mediaMode === 'av' && process.platform === 'win32'` 允许切换；
     - **智能推荐算法 `pickRecommendedModes(modes, viewerWidth, viewerHeight)`**：优先标注同宽高比误差 `<= 2%` 的原生合法模式（如 16:10 优先匹配 16:10）；若物理显示器 EDID 无同比例模式，**绝不强行写非枚举分辨率**，明确返回 `exactAspectMatch: false` 与诚实降级提示（安全网 #4）；
     - **15 秒确认倒计时（安全网 #1）**：切换成功后启动 `15000ms` 定时器，向 Viewer 推 `display:mode_state`（`status: 'pending_confirm', confirmDeadlineMs`）；超时未收到 `display:confirm_mode` 自动调用还原并广播 `reverted_timeout`；
     - **断连/急停自动还原**：收到 `emergency_stop` 或 `session:close` 立即还原；网络异常断连在 20 秒热重连窗口超时后自动还原；`will-quit` 时同步触发还原。
   - **热联动刷新（安全网 #3）**：切换或还原成功后，主进程通知 `privacyCurtain.syncCurtainDisplays()`（由 `screen` 事件自动同步）并通知 `host.js` 刷新采集源尺寸与 `displays:list`。
3. **主进程直达 User Helper 通道（`electron/modules/native-helper.cjs` & `electron/main.cjs`）**：
   - 在 `native-helper.cjs` 新增 `sendToUserHelperOnly(payload)`（跳过 `elevatedPipeClient`，直写 `nativeHelper.stdin`）并解析 Helper stdout 的 `display_modes_result` / `display_mode_changed` 事件回调。
4. **Viewer HUD 交互（`renderer/index.html` & `renderer/viewer.js`）**：
   - 在 `#vHudQualityPopover` 新增「被控端分辨率匹配（无驱动）」分组：下拉列出 Host 枚举的合法模式，顶部置顶「最贴合本机屏」推荐项与「一键还原原分辨率」按钮；
   - 切换后在画面顶部居中弹出醒目 **15 秒倒计时确认横幅**（「已切换远端分辨率，15s 后自动还原」 + 「保留更改」 / 「立即还原」按钮）。

### D1.3 多屏热键秒切（防冲突本地元热键家族）
- **热键方案**：与现有逃生键 `Ctrl+Alt+Shift+F` 保持统一本地元热键家族，避免开启系统键透传后与远端 IDE / 浏览器快捷键冲突：
  - `Ctrl+Alt+Shift+1` ~ `Ctrl+Alt+Shift+9`：按索引直切第 `1..9` 块显示器；
  - `Ctrl+Alt+Shift+0`：轮切下一块显示器。
- **双路径拦截（`electron/main.cjs` & `renderer/viewer.js` & `renderer/modules/viewer-protocol.mjs`）**：
  1. `viewer-protocol.mjs` 新增纯函数 `parseViewerDisplaySwitchHotkey(input)`，供 `main.cjs` 与 `viewer.js` 共用与单测；
  2. `main.cjs` `attachViewerHotkeyCapture`（`L687-L722`）：优先于常规捕获规则拦截该组合键，下发 `{ type: 'display_switch_hotkey', targetIndex }`（`-1` 表示轮切）至 Viewer；
  3. `viewer.js` `viewerStage` `keydown`（`L2635`）：在非全屏/未启用热键捕获时同步识别并执行切屏（仅当 `remoteDisplays.length >= 2` 时生效，同步更新 `vHudDisplaySelect.value` 并提示「已切换至显示器 X」）；
  4. `renderRemoteDisplays()` 在下拉选项文案旁标注热键提示（如 `显示器 1 (主) [Ctrl+Alt+Shift+1]`）。

### D1.4 鼠标侧键全链路透传（`x1`/`x2`）+ 横向滚轮回归确认
1. **Viewer 端与 Electron 历史导航拦截**：
   - `viewer-protocol.mjs:159`：`mapMouseButton(buttonIndex)` 补充 `3 -> 'x1'`、`4 -> 'x2'`；
   - `viewer.js`：在 `viewerVideo` 上拦截 `auxclick` 的默认行为（防止 `button === 3 / 4` 触发导航）；
   - `electron/main.cjs`：为 `mainWindow` 与 `viewerPopoutWindow` 注册 `win.on('app-command', (e, cmd) => { if (cmd === 'browser-backward' || cmd === 'browser-forward') e.preventDefault(); })`，彻底杜绝 Windows 鼠标侧键触发 Electron 窗口后退导致远程页面重载。
2. **Host 校验与 Win/Mac 原生 Helper 全补齐**：
   - `electron/modules/input-router.cjs:13`：`ALLOWED_BUTTONS` 扩充为 `new Set(['left', 'right', 'middle', 'x1', 'x2'])`；
   - `native/win-input-helper.cs` & `native/win-elevated-service.cs`：
     - 定义 `MOUSEEVENTF_XDOWN = 0x0080`、`MOUSEEVENTF_XUP = 0x0100`、`XBUTTON1 = 0x0001`、`XBUTTON2 = 0x0002`；
     - **关键防坑**：显式 `if/else if` 分支处理 `left / right / middle / x1 / x2`，**绝不能让 `x1`/`x2` 落入 `else` 误触发 `TryHandleOwnHostNonClientLeftClick` 或 `_leftDown`**；
     - 新增 `_x1Down` / `_x2Down` 状态并在 `ReleaseAllKeysAndMouse()` 中补发 `MOUSEEVENTF_XUP` 释放兜底；
   - `native/mac-input-helper.swift`：补充 `x1`（`CGMouseButton(rawValue: 3)`）与 `x2`（`CGMouseButton(rawValue: 4)`）的 `.otherMouseDown` / `.otherMouseUp` 注入及 `k:release_all` 释放。
   - **横向滚轮确认**：现有 `viewer.js:2626`、`input-router.cjs:68`、`win-input-helper.cs:938`、`mac-input-helper.swift:215` 已就绪，在 `run-tests.mjs` 补齐 `m:whl` `dx` 与 `m:btn` `x1`/`x2` 回归单测即可。

---

## Phase D2｜远程电源闭环、中继探活、本地音量滑块与剪贴板办公细节（P1）

### D2.1 远程电源快捷控制（与 WoL 闭合 + 严格安全门控）
1. **新建纯控制模块 `electron/modules/remote-power.cjs`**：
   - 支持动作白名单：`lock`、`sleep`、`restart`；
   - **主进程权威门控**（缺一不可）：
     - `hasActiveSession === true` 且 `authoritativeControlEnabled === true`；
     - **`ephemeral === false`**（临时协助模式硬禁止）；
     - 策略开关（持久化在 `trustStore` 的 `hostSettings`）：
       - `allowRemoteLock`（默认 **`true`**）
       - `allowRemotePower`（控制 `sleep` / `restart`，默认 **`false`**，需 Host 手动勾选开启）
   - **全量审计**：无论允许还是拒绝，均调用 `agentAudit.log({ caller, mode: 'power', tool: 'sys:power:' + action, target: action, ok, errorCode, error })` 写入审计流水并在 Host 面板可见；
   - **Windows 原生执行**（依赖注入以便单测）：
     - `lock`：通过 `rundll32.exe user32.dll,LockWorkStation`（用户态即可，无需管理员，锁屏后不强断会话，自动衔接现有安全桌面横幅）；
     - `sleep`：先回报 `sys:power_state(accepted: true)` 并触发优雅 `session:close(reason: 'host_sleeping')`，延时 `400ms` 冲刷信令后再通过 `powershell`/`rundll32` 调用 `SetSuspendState(false, false, false)`（注意先关闭休眠强制标志，兼容 S3 与 Modern Standby）；
     - `restart`：先回报 `sys:power_state(accepted: true)` 并优雅 `session:close(reason: 'host_restarting')`，延时 `400ms` 执行 `execFile('shutdown.exe', ['/r', '/t', '3'])`；非 Windows 平台返回 `unsupported_platform`。
2. **Host 设置面板 UI（`renderer/index.html` & `renderer/host.js`）**：
   - 在安全策略卡片增加两个开关：「允许受信任设备远程锁屏」（默认开）、「允许受信任设备远程睡眠 / 重启」（默认关，附明确安全提示）；开关变动实时向已连接 Viewer 推送 `sys:power_state`。
3. **Viewer HUD 电源菜单 + 二次确认（`renderer/index.html` & `renderer/viewer.js`）**：
   - 在 HUD 新增电源入口（或收纳在「按键与电源」菜单中），按 `remotePowerState` 动态置灰并展示禁用原因；
   - 点击「锁屏」直接执行；点击「睡眠」或「重启」**必须弹出二次确认弹窗**（提示确认已保存工作、并显示该主机是否已记录 MAC 地址以支持后续 WoL 唤醒）。

### D2.2 Desktop Viewer 中继批量在线探活（`client:probe_hosts`）
- **实现（`renderer/viewer.js`）**：
  - 新增 `probeSavedRelayHosts()`：收集 `savedHosts` 中配置了 `lastSignalingUrl` 与 `hostId` 的条目，按中继 URL 分组；
  - 对每个中继 URL 建立短连接 WebSocket，发送 `{ type: 'client:probe_hosts', hostIds }`，监听 `{ type: 'client:hosts_status', hosts }`（3 秒超时后关闭临时连接，单飞防重入）；
  - 在 `renderSavedHosts()` 中为每台历史主机展示实时在线状态圆点/徽标（`在线` / `忙碌` / `离线`）；离线且有 `macAddress` 的条目高亮「局域网唤醒」按钮，唤醒成功后自动触发 30 秒 / 3 秒轮询探活并在上线时提示一键直连。

### D2.3 Viewer HUD 本地播放音量滑块（零协议改动，拆出双向语音）
- **持久化（`electron/modules/viewer-store.cjs`）**：`prefs` 新增 `audioVolume`（范围 `0.0 ~ 1.0`，默认 `1.0`），同步规范化与读写。
- **HUD 交互（`renderer/index.html` & `renderer/viewer.js` & `renderer/theme.css`）**：
  - 点击/悬停 `#vHudAudioBtn` 旁展开紧凑音量胶囊（静音切换按钮 + `0%–100%` 滑块 + 百分比显示）；
  - 实时绑定 `viewerAudio.volume = prefs.audioVolume`（并在 `ontrack` 挂载音轨时同步初始化），调节过程仅影响控制端本地播放，不打扰远端办公室且零协议改动。

### D2.4 可选「窗口焦点自动同步文字剪贴板」开关
- **持久化（`viewer-store.cjs`）**：`prefs` 新增 `autoSyncClipboard`（默认 `false`，守住隐私红线）。
- **实现（`renderer/viewer.js` & `renderer/index.html`）**：
  - 在画质/偏好弹层中提供「切回远程窗口自动推送文字剪贴板」开关（默认关闭）；
  - 当开关开启、且已连接、且有控制权、且 **非 `ephemeral` 会话** 时，监听 `window.focus` / `viewerStage.focus` 事件：读取本机文字剪贴板，若非空且与上次已同步文本（`lastAutoSyncedClip`）不同且长度 `<= 100000`，自动发 `{'t': 'clip:push', 'text'}` 并做轻量状态提示（只同步文字，图片仍走显式按钮避免大流量误推）。

### D2.5 版本号与文档收口
- `airdesk-desktop-host/package.json` 版本号升级至 **`0.21.0`**；
- 更新 `CHANGELOG.md` 与 `airdesk-desktop-host/ROADMAP.md`；
- 视需要重编或验证 `npm run prebuild:win`（确保 `native/airdesk-win-helper.exe` 与 `native/airdesk-elevated-service.exe` 同步包含显示模式与 `x1`/`x2` 变更，且 `native-helper.cjs` 源码 `mtimeMs` 兜底依然有效）。

---

## 文件变更总览（`v0.21.0`）

| 阶段 | 文件 | 变更内容 |
| :--- | :--- | :--- |
| **D0** | `.github/workflows/ci.yml` | `desktop-check` 补充安装 `airdesk-relay-server` 依赖，修复历史 CI 失败 |
| **D0** | `protocol/airdesk-protocol.v2.json` | 登记 `display:*`、`sys:power*` 消息类型；`desktopViewer.relayProbe -> supported` |
| **D0** | `airdesk-desktop-host/renderer/theme.css` & `viewer.js` | 收口工作区既有 `saved-host-item` UI 修复 |
| **D1** | `airdesk-desktop-host/renderer/modules/viewer-protocol.mjs` | `mapMouseButton` 支持 `x1`/`x2`；新增 `parseViewerDisplaySwitchHotkey` |
| **D1** | `airdesk-desktop-host/electron/modules/input-router.cjs` | `ALLOWED_BUTTONS` 扩充 `x1`/`x2` |
| **D1** | `airdesk-desktop-host/native/win-input-helper.cs` | 补齐 `x1`/`x2` 注入与释放；新增 Win32 `EnumDisplaySettingsEx`/`ChangeDisplaySettingsEx` 枚举/切换/崩溃自动还原 |
| **D1** | `airdesk-desktop-host/native/win-elevated-service.cs` & `mac-input-helper.swift` | 补齐 `x1`/`x2` 注入与 `ReleaseAllKeysAndMouse` 释放 |
| **D1** | `airdesk-desktop-host/electron/modules/display-mode-manager.cjs`（新建） | 无驱动动态分辨率匹配纯状态机（15s 确认、断连/急停回滚、比例推荐与诚实降级） |
| **D1** | `airdesk-desktop-host/electron/modules/native-helper.cjs` | 新增 `sendToUserHelperOnly` 与 Helper 显示模式事件分发 |
| **D1** | `airdesk-desktop-host/electron/main.cjs` & `preload.cjs` | 拦截 `app-command` 前进/后退；多屏热键 `Ctrl+Alt+Shift+0~9`；接入 `displayModeManager` 与 `remotePower` IPC |
| **D2** | `airdesk-desktop-host/electron/modules/remote-power.cjs`（新建） | 远程电源控制纯模块（权限/ephemeral 门控 + 审计 + 优雅断连执行） |
| **D2** | `airdesk-desktop-host/electron/modules/trust-store.cjs` & `viewer-store.cjs` | Host 新增 `allowRemoteLock`/`allowRemotePower`；Viewer 新增 `captureSystemKeys`/`audioVolume`/`autoSyncClipboard` |
| **D1/D2** | `airdesk-desktop-host/renderer/index.html` & `theme.css` & `host.js` & `viewer.js` | `navigator.keyboard.lock()`、HUD 按键/电源/音量滑块/分辨率匹配 UI、15s 确认条、电源二次确认、中继探活、焦点剪贴板同步 |
| **D1/D2** | `airdesk-desktop-host/test/run-tests.mjs` | 补齐全套 D1/D2 纯模块与协议回归单测 |
| **D2** | `airdesk-desktop-host/package.json` & `CHANGELOG.md` & `ROADMAP.md` | 升级至 `v0.21.0` 并补齐变更日志 |

---

## 实机验收矩阵（`v0.21.0` 发版门禁）

| 场景 | 验收标准 |
| :--- | :--- |
| **CI 4/4 全绿** | GitHub Actions 的 `protocol-contract`、`relay-test`、`desktop-check`（含 `prebuild:win`）、`android-check` 全部绿灯通过 |
| **系统键透传 + 逃生** | 全屏开启「捕获系统键」后按 `Alt+Tab` / `Win` / `Win+D` 稳定作用于远端；按 `Ctrl+Alt+Shift+F` 立即解锁并释放远端卡键；HUD 快捷组合键菜单 5 组按键均准确生效 |
| **无驱动动态分辨率** | 16:10 笔记本连 16:9 / 21:9 台式机可枚举合法模式并一键切换；15 秒不点确认自动回滚；确认后异常断连/强杀 Host 进程，台式机显示器 100% 自动还原原分辨率 |
| **多屏热键 + 侧键** | 双屏主机按 `Ctrl+Alt+Shift+1/2/0` 秒切屏幕且不触发远端 IDE 冲突；鼠标侧键前进/后退在远端浏览器与 VS Code 生效且不触发本地 Electron 窗口历史后退 |
| **电源闭环 + 探活** | 历史主机列表实时显示中继在线/离线状态；离线可一键 WoL 唤醒并自动探活上线；受信任会话可远程锁屏；睡眠/重启默认被 Host 拒绝，开启后经 Viewer 二次确认优雅断连执行，审计日志完整落盘；`ephemeral` 会话硬禁止 |
| **本地音量与剪贴板** | HUD 音量滑块平滑调节本机监听音量并持久化；开启焦点自动同步剪贴板后切回窗口自动推送新文本，`ephemeral` 模式不触发 |
