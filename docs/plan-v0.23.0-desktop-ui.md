# AirDesk `v0.23.0`（Batch 2）Windows / Electron 桌面端 UI 重构详细执行方案

> **前置基线**：Batch 1（Android 手机端 UI 重构）已在 `789bb75` 通过 GitHub Actions **4/4 全绿**（`flutter analyze` 0 issues、`flutter test` 70/70）。  
> **目标读者**：本方案为可直接执行的工程实施蓝图（供 Coding Agent 按阶段逐文件落地）。  
> **设计依据**：与手机端 `lib/theme/airdesk_theme.dart` 严格同源的 **Neutral Obsidian（深色）+ Clean Paper（浅色）** 视觉系统 + Google Drive `impeccable`（`mode-operate.md` / `craft-floor.md` / `distill.md` / `clarify.md`）+ `aispin/ai-designer` 静态 UI 自检门禁。

---

## 0. 必须死守的 7 条硬红线（动手前先读）

1. **严格零构建 & CSP 合规**：
   - 保持纯原生 HTML / CSS / JS，不引入 React / Tailwind / 外部字体 CDN / 外部图标库；
   - 所有图标采用内联 `15×15` 或 `16×16`、`stroke-width="1.75"`、`stroke-linecap="round"`、`stroke-linejoin="round"`、`fill="none"`、`stroke="currentColor"` 线性 `<svg>`；
   - 严格兼容现有 CSP（`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:`）。
2. **协议与持久化零侵入 + `verify-contracts.mjs` 扫描红线**：
   - 不修改任何 WebRTC / Relay / IPC 协议与配置 JSON schema；
   - `protocol/verify-contracts.mjs:90` 会扫描 `host.js` 与 `viewer.js` 中所有对象字面量的 `type: '...'` 属性——**新增任何 UI 配置或事件对象严禁使用 `type:` 键名**（一律改用 `kind:` / `key:` / `action:`）。
3. **100% 守住 `airdesk-desktop-host/test/run-tests.mjs` 全部静态源码断言（不可破坏）**：
   以下为实查确认的必须完整保留的 DOM / CSS / JS 契约：
   - **DOM 容器与顺序**：
     - `#tab-viewer` 必须保持在 `.app` 之外作为兄弟节点；
     - `<section id="tab-overview"` 必须出现在 `<section id="tab-settings"` 之前，且 `#unattendedPwCard`（含 `#unattendedPwInput`、`#btnToggleUnattendedPwVis`、`#btnSetUnattendedPw`、`#btnClearUnattendedPw`）位于 `tab-overview` 内；
     - `id="relayAccessKeyField"` 必须出现在 `高级 NAT 穿透与双模网络`（保留该锚点文字或注释/标题，确保 `indexOf` 校验通过）之前；
     - `#vIceDiagBanner` 必须位于 `#vDiscoveredHostsList` 之后且在 `.card` 外部；
     - `.tabs` 导航容器与全部 4 个 `.tab-btn[data-tab="overview|viewer|settings|devices"]` 必须保留；
     - `#vModeDirectBtn` / `#vModeRelayBtn` 保持 `.mode-btn`，不混用 `.tab-btn`；
     - `<details id="agentAuditDetails"`、`<details id="managedRelayDetails"`、`<details id="proxyTunDetails"` 必须默认折叠（**严禁加 `open` 属性**）；
     - 严禁出现 `value="443"` 或 `<option value="900p">`。
   - **必留 DOM ID 清单**（即使收纳进折叠区或 HUD「更多」菜单，DOM ID 与事件绑定也必须完整保留）：
     - 顶栏/侧栏：`#btnToggleTheme`、`#capPillStream`、`#capPillRelay`、`#capPillAgent`、`#capPillProxy`、`#btnExportDiagBundle`
     - 遥测 KPI：`#kpiFps`、`#kpiEncoder`、`#kpiRtt`、`#kpiBitrate`
     - Viewer HUD：`#vHudQualityBtn`、`#vHudQualityPopover`、`#vHudKeysBtn`、`#vHudKeysPopover`、`#vHudDisplayConfirmBar`、`#vHudHealthDot`、`#vHudPinBtn`、`#vHudScaleModeSelect`、`#vHudScaleHint`、`#vBtnCloseIceDiag`、`#vHudClipPushBtn`、`#vHudClipPullBtn`、`#vHudPointerLockBtn`、`#vHudAudioBtn`、`#vHudPrivacyBtn`、`#vHudPopoutBtn`、`#vHudFullscreenBtn`、`#vHudDisconnectBtn`。
   - **必留 CSS / HTML 字面量**：
     - `index.html` 顶部保留 35 行 critical popout `<style>`（含 `body:not(.viewer-popout-mode) #tab-viewer`、`aspect-ratio: auto;`、`body.viewer-popout-mode #vIceDiagBanner`）；
     - `theme.css` 必须保留 `[data-theme="dark"]`、`[data-theme="light"]`、`.trusted-device-row`、`.audit-log-row`、`.saved-host-title`、`.kpi-grid`、`.kpi-tile`、`.file-drop-zone.is-dragover`、`scroll-margin-top: 108px;`、`.proxy-route-strip`、`.proxy-preview-box`；
     - `main.cjs` 必须保留 `ipcMain.handle('airdesk:set-titlebar-theme'`、`validateIpcSender(event, 'host')`、`setTitleBarOverlay`、`mainWindow.setBackgroundColor(`；
     - `host.js` 必须保留 `initThemeToggle()`、`syncCapabilityStrip(`、`updateTelemetryKpis(`，且禁止硬编码暗色 hex。
4. **反 "AI 味" 视觉硬禁令**：
   - **禁用冷蓝 Slate 底色**（`#0B0E14` / `#0E121A` / `#131822` / `#19202D` / `#171E2B`），全量切换为与手机端完全一致的 **Neutral Obsidian** 与 **Clean Paper**；
   - **禁用 Emoji / Unicode 字符充当图标**：彻底清除 `index.html` 中 6 处字符图标（`⚙`、`⌨`、`🔒`、`🌙`、`↻`、`▾`）；
   - **禁用 Ghost Card（同时叠粗边框+宽重阴影）与卡片套卡片**；
   - **必须支持 `@media (prefers-reduced-motion: reduce)`**。
5. **零功能删减**：桌面 Host 共享、无人值守密码、文件互传、画质/网络、代理 TUN 绕行、托管中继/Funnel/TURN、AI 远程代理/MCP、提权服务、脱敏诊断包、桌面 Viewer 与独立弹窗 HUD 全部功能 100% 保持可用。
6. **严禁触碰无关文件**：不触碰 `airdesk-android/` 业务代码、根目录未跟踪 `AirDesk-*.md` 文件。
7. **自动化验收门禁（每阶段必绿）**：
   ```powershell
   node d:\GAME\desktop\protocol\verify-contracts.mjs
   node d:\GAME\desktop\protocol\lint-ui.mjs
   npm --prefix d:\GAME\desktop\airdesk-desktop-host test
   npm --prefix d:\GAME\desktop\airdesk-relay-server test
   ```

---

## 1. 双端统一 Design Tokens（`renderer/theme.css` + `electron/main.cjs`）

与 Android Batch 1 (`lib/theme/airdesk_theme.dart`) 保持 **100% 同一套视觉语言**，让用户从手机切到电脑端感受到同一个精心打磨的产品家族：

| CSS Token | Dark（Neutral Obsidian · 纯中性炭灰，零蓝偏） | Light（Clean Paper · 柔和纸感灰白） | 用途 |
| :--- | :--- | :--- | :--- |
| `--bg-app` | `#0D0E10` | `#F5F5F7` | 主工作区画布底色 |
| `--bg-sidebar` | `#111216` | `#EFEFF2` | 左侧固定导航栏底色 |
| `--bg-topbar` | `rgba(13, 14, 16, 0.90)` | `rgba(245, 245, 247, 0.92)` | 顶部吸顶栏底色 |
| `--surface-1` | `#16171B` | `#FFFFFF` | 一级分区表面 |
| `--surface-2` | `#1E2026` | `#EFEFF2` | 次级凹槽、悬停态、折叠展开内容 |
| `--surface-inset` | `#101114` | `#EAEBF0` | 输入框、键帽、日志槽 |
| `--border-subtle` | `rgba(255, 255, 255, 0.08)` | `rgba(0, 0, 0, 0.08)` | 1px 细分割线与静默边框 |
| `--border-default` | `rgba(255, 255, 255, 0.14)` | `rgba(0, 0, 0, 0.14)` | 控件默认边框 |
| `--border-strong` | `rgba(255, 255, 255, 0.24)` | `rgba(0, 0, 0, 0.24)` | 悬停/强调边框 |
| `--border-focus` | `#2F6FEB` | `#1F60D6` | `:focus-visible` 焦点环 |
| `--text-primary` | `#F4F4F6` | `#111215` | 主标题、主数据 |
| `--text-secondary` | `#9A9DA6` | `#5E626E` | 副文、表单标签 |
| `--text-muted` | `#686B75` | `#8C909C` | 占位符、弱信息 |
| `--accent` / `--accent-hover` | `#2F6FEB` / `#3B7BF2` | `#1F60D6` / `#1850B8` | 唯一主动作按钮与激活指示 |
| `--accent-soft` / `--accent-text` | `rgba(47, 111, 235, 0.15)` / `#6BA3FF` | `rgba(31, 96, 214, 0.10)` / `#1F60D6` | 选中导航底 / 强调文字 |
| `--ok` / `--ok-bg` | `#22C55E` / `rgba(34, 197, 94, 0.14)` | `#15803D` / `rgba(21, 128, 61, 0.10)` | 在线 / 已连接 |
| `--warn` / `--warn-bg` | `#EAB308` / `rgba(234, 179, 8, 0.14)` | `#B45309` / `rgba(180, 83, 9, 0.11)` | 等待 / 审批 / 警告 |
| `--danger` / `--danger-bg` | `#EF4444` / `rgba(239, 68, 68, 0.14)` | `#DC2626` / `rgba(220, 38, 38, 0.10)` | 停止 / 断开 / 删除 |

---

## 2. 分阶段实施清单（Phase D1 → D4）

### Phase D1｜色盘与窗口底色统一 + 材质去 AI 化

#### D1.1 同步窗口融合标题栏底色（`airdesk-desktop-host/electron/main.cjs`）
- 主窗口初始 `backgroundColor` 与 `titleBarOverlay`（约 `L876-L885`）：
  - `backgroundColor: '#0D0E10'`
  - `titleBarOverlay: { color: '#0D0E10', symbolColor: '#9A9DA6', height: 34 }`
- `ipcMain.handle('airdesk:set-titlebar-theme', ...)`（约 `L1684-L1706`）：
  - Dark：`bgColor = '#0D0E10'`，`symbolColor = '#9A9DA6'`
  - Light：`bgColor = '#F5F5F7'`，`symbolColor = '#5E626E'`

#### D1.2 升级 `airdesk-desktop-host/renderer/theme.css`
1. 将 `[data-theme="dark"]` 与 `[data-theme="light"]` 变量替换为第 1 节纯中性灰阶 Token；同步更新 `--btn-sec-bg` / `--scrollbar-*` 等辅助变量，彻底清除冷蓝 Slate 色偏。
2. **消除 Ghost Card 与嵌套边框**：
   - `.card` 深色模式使用 `box-shadow: none; border: 1px solid var(--border-subtle); border-radius: 12px;`；浅色模式使用 `box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); border: 1px solid var(--border-subtle);`；
   - `.card` 内嵌的 `.adv-drawer` 改为无外凸阴影的平铺细分割折叠行（`background: var(--surface-2); border: 1px solid var(--border-subtle); border-radius: 10px;`）；
   - 新增 `.setting-row`（`display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 10px 0; border-top: 1px solid var(--border-subtle);`）供设置项整齐排布，取代散乱折行的 `.toggle-chip` 堆砌。
3. **顶栏能力状态带 `.status-strip` 视觉降噪**：
   - 保留 `.cap-pill` 结构与点击跳转能力，但**去掉厚重独立胶囊边框与深蓝填充**，改为安静的轻量化单行状态条：默认透明底 + 弱灰文字 + 6px 状态小圆点，鼠标悬停轻高亮；仅在激活（`.live`）或告警（`.warn`）时呈现克制的语义底色与文字色，视觉噪声立减 70%。
4. **空闲态 KPI 弱化**：
   - 保留 `.kpi-grid` / `.kpi-tile` 定义满足测试契约，同时新增 `.telemetry-idle .kpi-grid` 紧凑静默样式（或串流未激活时以更低对比度/紧凑高度呈现，避免 4 个空白 `--` 喧宾夺主）。
5. **补齐无障碍动效尊重**：
   ```css
   @media (prefers-reduced-motion: reduce) {
     *, *::before, *::after {
       animation-duration: 0.01ms !important;
       animation-iteration-count: 1 !important;
       transition-duration: 0.01ms !important;
       scroll-behavior: auto !important;
     }
   }
   ```
6. **确认保留 `scroll-margin-top: 108px;` 等全部测试要求选择器**。

---

### Phase D2｜四大页面瘦身、主次重塑与"人话"文案重写（`index.html` + `host.js`）

#### D2.1 品牌与版本号收口（`index.html`）
- `<title>AirDesk Desktop</title>`（去除写死的过期 `v0.18.1`）；
- `#appVersionBadge` 初始显示改为 `v0.23.0`（运行时 `host.js` 会同步实际 `package.json` 版本）；
- **移除侧栏 `.brand-sub` 中的 AI 味副标题** `精密远程桌面工作台`，让侧栏头部更干净利落；
- 侧栏 4 个导航项保留 `data-tab="overview|viewer|settings|devices"` 与简洁标签：`本机共享` / `连接电脑` / `画质与网络` / `安全与高级`。

#### D2.2 首页「本机共享（`tab-overview`）」聚焦单主任务
1. **Hero 共享卡**：
   - 标题由 `当前 6 位配对码（30 分钟有效 · 已批准设备支持长期免密秒连）` 精简为 **`连接配对码`**，紧跟一行精炼副文 `30 分钟内有效，已信任设备可免密直连`；
   - 配对码 `44px` 等宽 `tabular-nums`，一键复制按钮紧凑对齐；
   - `本机持久化主机 ID：` 精简为 `本机 ID：`；
   - 快捷开关文案去冗余：
     - `同步电脑声音 (Windows)` → `同步电脑声音`
     - `串流音频时自动切换至虚拟声卡静音本机` → `通过虚拟声卡静音本机`
     - `允许 Tailscale / ZeroTier 异地组网` → `允许异地组网 (Tailscale / ZeroTier)`
   - 删掉下方冗长的两行“提示：开启声音时电脑本机默认会同步出声…”（该说明移入开关 `title` tooltip 即可，不再占首屏宝贵高度）。
2. **固定访问密码卡（`#unattendedPwCard`）收紧**：
   - 标题由 `无人值守固定访问密码（本地加密校验 · 长期远程必备）` 改为 **`固定访问密码`**；
   - 副文精简为一句 `开启后无需现场点同意，凭本机 ID 与密码随时连接（连错 5 次锁定 5 分钟）`。
3. **实时串流遥测卡**：
   - 标题由 `实时串流遥测与链路状态` 改为 **`实时连接状态`**；
   - 在 `host.js` `updateTelemetryKpis()` 中，未串流时给父容器挂 `.telemetry-idle` 类，串流中移除，让真实连接时 4 格 KPI（帧率 / 编码 / 延迟 / 码率）自然凸显，空闲时安静退居幕后。
4. **传文件卡**：
   - 标题由 `双向文件互传（独立 file-transfer 通道 · 不阻塞键鼠）` 改为 **`传文件`**；
   - 拖放提示精简为 `拖入文件发送给手机，收到的文件保存在「下载/AirDesk」`。

#### D2.3 「连接电脑（`tab-viewer`）」「画质与网络（`tab-settings`）」「安全与高级（`tab-devices`）」人话化与降噪
1. **`tab-viewer`**：
   - 主卡标题由 `远程控制其他电脑（笔记本连台式机 · Electron 硬解直通）` 改为 **`连接其他电脑`**；
   - 分段按钮文案：`局域网 / 异地直连` | `公网中继`（严格保留 `#vModeDirectBtn` / `#vModeRelayBtn` 与 `.mode-btn`）；
   - 将主按钮组（`连接远程桌面`、`开启画面`、`断开连接`、`扫描局域网`）与次要复选框（`仅传数据 (AI)`、`独立窗口打开`）分两行对齐排布，避免窄窗下按钮与开关混挤折行；
   - 「本地 AI 代理服务（MCP · 仅 127.0.0.1 环回）」降权改为默认折叠的 `<details class="adv-drawer">`，标题 **`本地 AI 代理服务 (MCP)`**（保留 `#vMcpStatusBadge`、`#vBtnMcpToggle` 等全部内部 ID 与按钮）。
2. **`tab-settings`**：
   - 「编码器策略 (contentHint)」→ **`画面压缩偏好`**，选项：`自动（推荐）` / `文字更清晰` / `低延迟兼容`；
   - 「视频编码格式偏好」→ **`视频编码`**，`H.264 通用（推荐）` / `H.265 高清省流`；
   - 右卡标题 `信令模式与开机自启` → **`连接方式与启动项`**；
   - 底部 5 个长文案 `.toggle-chip` 整理为整齐的设置开关列表（`开机自动启动`、`启动后自动开启共享并缩至托盘`、`允许远端开启防窥黑屏`、`允许受信任设备远程锁屏`、`允许受信任设备远程睡眠或重启`）；
   - 保留 `高级 NAT 穿透与双模网络` 折叠区（满足 `run-tests.mjs` 位置顺序校验）；
   - `#proxyTunDetails` 标题由 `代理软件 TUN 共存与绕行助手（Clash / Mihomo / Sing-box）` 精简为 **`代理冲突修复（Clash / Sing-box）`**（保留 `#proxyTunDetails` 默认折叠与全部内部 ID）。
3. **`tab-devices`**：
   - `已信任免密设备管理（物理急停 Ctrl+Alt+Esc 自动清空）` → **`已信任设备`**（副文 `按 Ctrl+Alt+Esc 急停时自动清空`）；
   - `AI 远程代理通道（MCP · 默认关闭）` → **`AI 远程代理 (MCP)`**；
   - `全局快捷键（关闭窗口最小化到托盘后依然可用）` → **`全局快捷键`**；
   - `#managedRelayDetails` 标题精简为 **`自建公网中继托管（47821 端口）`**（保持默认折叠）；
   - 提权服务折叠区标题精简为 **`Windows 后台提权服务（管理员窗口 / UAC）`**；
   - `故障排查与脱敏诊断包` → **`故障诊断包`**，说明精简为 1 行。

---

### Phase D3｜桌面端 Viewer 悬浮 HUD 瘦身与全量 SVG 图标化（`index.html` + `viewer.js` + `theme.css`）

#### D3.1 彻底清除全部 6 处 Emoji / Unicode 字符图标（`index.html`）
全部替换为统一 `15×15`、`stroke-width="1.75"` 线性 `<svg>`：
- `#vHudPeekHandle`：`▾` → 线性下箭头 SVG
- `#vHudQualityBtn`：`⚙ 画质` → 滑块/调优图标 SVG + `画面`
- `#vHudHostModeRefreshBtn`：`↻` → 刷新箭头 SVG
- `#vHudKeysBtn`：`⌨ 按键` → 键盘图标 SVG + `按键`
- `#vHudPowerLockBtn` / `#vHudPowerSleepBtn` / `#vHudPowerRestartBtn`：`🔒 锁屏` / `🌙 睡眠` / `↻ 重启` → 线性锁/月亮/重启 SVG + 文字

#### D3.2 HUD 横向按钮从 13+ 个精简为 6 组（新增「更多」菜单，零丢失功能）
在 `#viewerHudBar` 中保持最常用核心控制常驻，把 6 个次高频按钮优雅收纳进新增的 **`#vHudMoreBtn` + `#vHudMorePopover`**：
- **常驻可见 6 组**：
  1. 状态与延迟：`#vHudModeBadge` + `#vHudHealthDot` + `#vHudStats`
  2. 多屏切换：`#vHudDisplaySelect`（多屏时自动显示）
  3. **画面**（`#vHudQualityBtn` + `#vHudQualityPopover`，含画质、比例、远端物理分辨率）
  4. **按键**（`#vHudKeysBtn` + `#vHudKeysPopover`，含系统组合键与远程电源）
  5. **声音**（`#vHudAudioBtn` + `#vHudAudioPopover`，含音量滑块与静音）
  6. **更多**（新增 `#vHudMoreBtn` + `#vHudMorePopover`，线性 `⋯` 图标，打开清爽竖排菜单，内含既有 ID：`#vHudClipPushBtn`「发剪贴板」、`#vHudClipPullBtn`「取剪贴板」、`#vHudPointerLockBtn`「锁定鼠标」、`#vHudPrivacyBtn`「电脑黑屏」、`#vHudPinBtn`「固定顶栏」、`#vHudPopoutBtn`「独立窗口」）+ **`#vHudFullscreenBtn`**（全屏图标）+ 红色 **`#vHudDisconnectBtn`**（断开）。
- **视觉材质统一**：
  - `.viewer-hud` 与 `.hud-quality-popover` 恒定采用中性炭黑磨砂（`rgba(16, 17, 20, 0.90)`、`border: 1px solid rgba(255, 255, 255, 0.12)`、`backdrop-filter: blur(12px)`、`border-radius: 12px`），与手机端 `RemoteStagePage` 保持完全一致的高级克制质感。
- **`viewer.js` 轻量联动**（严禁使用 `type: '...'` 字面量）：
  - 绑定 `#vHudMoreBtn` 点击开关 `#vHudMorePopover`，打开「画面 / 按键 / 声音 / 更多」任意一个弹层时互斥关闭另外三个，点击画布或按 `Escape` 自动收起；
  - 将 `#vHudPrivacyBtn` / `#vHudPointerLockBtn` / `#vHudPinBtn` 的动态文案优化得更直白（如 `电脑黑屏` / `关闭黑屏`、`锁定鼠标` / `已锁定鼠标`、`固定顶栏` / `取消固定`），并保留全部原有 `className` / `disabled` / `style.display` 逻辑。

---

### Phase D4｜防"AI 味回潮"静态门禁脚本 + 回归测试 + 实机验证

#### D4.1 新建 `protocol/lint-ui.mjs`（零外部依赖，跨端静态品质门禁）
校验以下 5 项硬规则，任意违例退出码为 `1`：
1. **桌面端禁用 Emoji 替代图标**：扫描 `airdesk-desktop-host/renderer/index.html` 中 `<button>` 与 `class="card-title"` / `class="tab-label"`，禁止出现 `⚙`、`⌨`、`🔒`、`🌙`、`↻`、`▾`、`🔥`、`✨`、`🚀` 等字符；
2. **桌面端主题与无障碍动效**：校验 `renderer/theme.css` 使用 Neutral Obsidian (`#0D0E10`) 与 Clean Paper (`#F5F5F7`)，并包含 `@media (prefers-reduced-motion: reduce)`；
3. **桌面端版本号不过期**：校验 `index.html` 不再硬编码过时的 `v0.18.1`；
4. **手机端防旧 Slate 蓝灰回潮**：扫描 `airdesk-android/lib/theme/`、`lib/widgets/home/`、`lib/pages/home_connect_page.dart`、`lib/widgets/stage/stage_host_display_panel.dart`、`stage_display_confirm_banner.dart`、`stage_secure_desktop_banner.dart`、`stage_telemetry_hud.dart`、`stage_overlays.dart`，禁止出现旧 Slate 十六进制（`0xFF05070A`、`0xFF0F172A`、`0xFF101622`、`0xFF141D2B`、`0xFF1E293B`、`0xFF090E16`、`0xFF172554`）；
5. **手机端 Flutter 3.50 CI 护栏**：扫描 `airdesk-android/` 下全部 `.dart` 文件，凡导入 `package:flutter/material.dart` 的行前必须紧邻 `// ignore: deprecated_member_use`。

#### D4.2 补齐桌面端回归测试（`airdesk-desktop-host/test/run-tests.mjs`）
新增 `runV023DesktopUiRedesignTests()`：
- 验证 `theme.css` 已切换为 Neutral Obsidian (`#0D0E10`) / Clean Paper (`#F5F5F7`) 且包含 `prefers-reduced-motion`；
- 验证 `main.cjs` 标题栏融合色已同步为 `#0D0E10` / `#F5F5F7`；
- 验证 `index.html` 包含 `#vHudMoreBtn` 与 `#vHudMorePopover`，且清除 `⚙` / `⌨` / `🔒` / `🌙` 字符图标与过期 `v0.18.1`；
- 验证既有全部 9000+ 行测试零回归。

#### D4.3 必过全量自动化门禁与实机视觉验收
1. **自动化命令（全部零报错）**：
   ```powershell
   node d:\GAME\desktop\protocol\verify-contracts.mjs
   node d:\GAME\desktop\protocol\lint-ui.mjs
   npm --prefix d:\GAME\desktop\airdesk-desktop-host test
   npm --prefix d:\GAME\desktop\airdesk-relay-server test
   ```
2. **Electron 实机可视化验收清单**：
   - 深色主题（`1120×760`）：4 个 Tab 逐屏核验——纯中性炭灰无蓝偏、融合标题栏一体无割裂、顶部状态条安静不抢戏、首屏一眼定位「开始共享 + 配对码/二维码」；
   - 浅色主题（`1120×760`）：切浅色并重启验证持久化，已信任设备、AI 审计、历史主机、诊断条全部高对比可读；
   - 窄窗（`920×640`）：侧栏自动收窄为图标轨，右侧设置行与表单零横向溢出；
   - 独立 Viewer 弹窗（`?viewerPopout=1`）：验证 6 组精简深炭黑悬浮 HUD、「更多」弹层互斥开关与 ESC 关闭、纯线性 SVG 图标清晰利落、DevTools Console 零报错。

---

## 3. 改动文件总览（Batch 2 · 桌面端 + 跨端静态门禁）

| 文件路径 | 类型 | 核心职责 |
| :--- | :--- | :--- |
| `airdesk-desktop-host/electron/main.cjs` | 修改 | 同步主窗口 `backgroundColor` 与 Windows `titleBarOverlay` 为 `#0D0E10` / `#F5F5F7` |
| `airdesk-desktop-host/renderer/theme.css` | 修改 | Neutral Obsidian / Clean Paper 色盘、去 Ghost Card、`.setting-row`、静默 `.status-strip`、空闲 KPI 弱化、HUD 炭黑磨砂、`prefers-reduced-motion` |
| `airdesk-desktop-host/renderer/index.html` | 修改 | 四大页面减负与人话文案、清除 6 处 Emoji 改全线性 SVG、Viewer HUD 瘦身与 `#vHudMoreBtn`/`#vHudMorePopover`、清理过期 `v0.18.1` |
| `airdesk-desktop-host/renderer/host.js` | 修改 | 空闲/串流态 `.telemetry-idle` 切换、同步人话状态文案（零新增 `type:` 字段） |
| `airdesk-desktop-host/renderer/viewer.js` | 修改 | 绑定 `#vHudMoreBtn` / `#vHudMorePopover` 互斥开关与 ESC 关闭、同步直白 HUD 按钮文案 |
| `protocol/lint-ui.mjs` | 新建 | 跨端静态防"AI 味回潮"与 Flutter 3.50 import 护栏自检脚本 |
| `airdesk-desktop-host/test/run-tests.mjs` | 修改 | 新增 `v0.23.0` 桌面端 UI 视觉与 HUD 回归断言 |
