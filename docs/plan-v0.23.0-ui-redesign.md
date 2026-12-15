# AirDesk `v0.23.0` UI 整体视觉与交互升级方案（手机端 + 桌面端 · 去 AI 味专版）

> **前置基线**：`v0.22.0` 已完成手机控电脑无驱动动态分辨率闭环，且 GitHub Actions 4/4 门禁全绿。  
> **参考依据**：
> - Google Drive 内的 **`impeccable`** 设计规范包（`android.md`、`distill.md`、`clarify.md`、`critique-rubric.md`、`craft-floor.md`、`mode-operate.md`）
> - GitHub 开源反 AI 审美与工程约束规范：**`pbakaus/impeccable`**、**`aispin/ai-designer`**（4px 网格 + 静态 UI 自检）、**`Xiaomingtx666/design-taste-skills`**、**`github/awesome-copilot` (`anti-ui-slop`)**
> - 对 AirDesk 现网桌面端（`index.html` / `theme.css`）与手机端（`main.dart` / `home_connect_page.dart` / `device_book_section.dart` / `stage_overlays.dart`）的逐页实查诊断。

---

## 1. 先说真话：现在为什么看着"AI 味浓"、不够直观？

对照仓库真实代码，当前双端 UI 并不是"功能不全"，而是踩中了几乎所有典型的 **AI 生成界面通病**：

1. **配色一眼 "AI 默认深蓝面板"**
   - 手机端 `main.dart` / `home_connect_page.dart` / `stage_overlays.dart` 与桌面端 `theme.css` 全部使用 Tailwind 默认蓝灰 Slate（`#05070A` / `#0F172A` / `#1E293B`）+ 高饱和蓝（`#2563EB`）+ 亮绿（`#34D399`）。
   - 手机端散落了 **30+ 处硬编码十六进制色值**，既没有统一主题 Token，也不支持浅色/跟随系统主题。
2. **卡片套卡片 + 满屏边框（Border Soup）**
   - 手机端设备簿（`device_book_section.dart`）：外层大卡片 → 内层每台电脑又套一层带蓝/绿细边框的小圆角框 → 里面再套带边框的彩色状态小胶囊 → 右侧硬塞 4 个 `32×32` 小图标按钮 + 1 个实心按钮（触控区低于 Android 48dp 标准，极易误触）。
   - 桌面端首页（`index.html`）：顶栏两行（主按钮条 + 4 枚能力胶囊）→ 下方 4 张几乎同等视觉权重的边框卡片（Hero 卡内还套折叠抽屉），满眼都是框，第一眼找不到重点。
3. **满屏"程序员腔"与超长括号说明书**
   - 普通用户打开 App 想的是「连我的电脑」「声音开不开」「画面糊不糊」，但界面直接把底层协议和工程实现甩在脸上：
     - 手机首页用 **「局域网/热点 | Tailscale | 公网中继」** 三个网络技术术语做主 Tab；
     - 随处可见 `（独立 file-transfer 通道 · 不阻塞键鼠）`、`编码器策略 (contentHint)`、`外接鼠标无限边界捕获 (Pointer Capture)`、`兼容非 100.x 自定义 TUN 网段`、`Smart Route: 命中局域网 0 流量直连`、`精密远程桌面工作台` 这类典型 AI 扩写文案。
4. **单屏选项爆炸，违反人类工作记忆上限（≤4 项原则）**
   - 手机端首屏同时堆了设备簿、3 个网络 Tab、3 个彩色快捷胶囊、IP/PIN 输入框和 2 个底按钮；遥控抽屉里充斥 `10px/11px` 蚂蚁字小卡片。
   - 桌面端 Viewer 顶部 HUD 一字排开塞了 **13+ 个按钮**，并且混用了 `⚙`、`⌨`、`🔒`、`🌙`、`↻`、`▾` 等 Unicode/Emoji 充当图标，显得廉价杂乱。

---

## 2. 双端统一的「去 AI 味」设计底线（Design System）

参考 `impeccable` 的 **Operate 模式** 与 **Distill（做减法）** 原则，工具类产品不需要花哨装饰，只需要做到 **「干净、克制、主次分明、说人话、符合系统原生直觉」**。

### 2.1 配色重构：告别蓝灰赛博风，改用纯粹中性灰 + 单一主色

桌面端（`theme.css`）与手机端（新建 `lib/theme/airdesk_theme.dart`）共享同一套语义 Token，**双端均支持深色 / 浅色（手机端默认跟随系统，遥控画面恒定纯黑底）**：

| 语义角色 | 深色（Neutral Obsidian · 纯中性炭灰，零蓝偏） | 浅色（Clean Paper · 柔和纸感灰白） | 使用纪律 |
| :--- | :--- | :--- | :--- |
| 页面画布 `canvas` | `#0D0E10` | `#F5F5F7` | 最底层背景，不加渐变光斑 |
| 一级表面 `surface` | `#16171B` | `#FFFFFF` | 列表组、设置分区、输入容器 |
| 二级表面 `surfaceSubtle` | `#1E2026` | `#EFEFF2` | 悬停态、凹槽、次要按钮底 |
| 细分割线 `divider` | `rgba(255, 255, 255, 0.08)` | `rgba(0, 0, 0, 0.08)` | 1px 列表分割线，替代满屏粗框 |
| 主文字 `textPrimary` | `#F4F4F6` | `#111215` | 标题、设备名、主数据（对比度 ≥ 12:1） |
| 次文字 `textSecondary` | `#9A9DA6` | `#5E626E` | 简短副文、表单标签（对比度 ≥ 5:1） |
| 弱文字 `textTertiary` | `#686B75` | `#8C909C` | 占位符、时间戳、次要元信息 |
| **唯一品牌主色** `accent` | `#2F6FEB`（悬停 `#3B7BF2`） | `#1F60D6`（悬停 `#1850B8`） | **每屏只给 1 个最核心主按钮和当前选中态用** |
| 在线/正常 `ok` | `#22C55E` | `#15803D` | 仅用于 8px 状态小圆点或轻量文字，**禁用荧光绿大边框** |
| 等待/注意 `warn` | `#EAB308` | `#B45309` | 仅用于倒计时、审批、断网警告 |
| 危险/断开 `danger` | `#EF4444` | `#DC2626` | 仅用于断开、停止、删除、重启 |

### 2.2 结构与排版铁律（来自 `craft-floor.md` & `ai-designer`）
1. **严禁卡片套卡片**：列表项直接放在单层分组表面内，内部只用 **1px 细分割线** 分隔，不再给每一行套独立圆角框和彩色描边。
2. **每屏只有 1 个主动作（One Primary Action）**：其余次要操作降级为中性文字按钮、描边按钮或收进 `⋯` 更多菜单，不再一排 4 个彩色按钮互相抢戏。
3. **4px 网格与明确字号阶梯**：
   - 手机端严格执行 Material 3 字阶：页面标题 `20sp/600`、分组标题 `13sp/600`、正文 `15sp/500`、次要信息 `13sp/400`、小标签下限 `11sp`（**彻底消灭 `9.5px`/`10px` 蚂蚁字**）；所有可点控件最小触控热区 **`48×48dp`**，间距 `≥ 8dp`。
   - 桌面端：`18px/600` 页头、`14px/600` 区块标题、`13px/400` 正文、`12px` 辅助说明；等宽字体（`tabular-nums`）**只用于配对码、IP、帧率/延迟数字与日志**，绝不用等宽字体写中文说明。
4. **图标统一，禁用 Emoji / Unicode 杂凑**：桌面端全部使用 `16×16`、`stroke-width="1.75"` 线性 SVG；Android 全部使用 Material Rounded Icons，彻底清除 `⚙`、`⌨`、`🔒`、`🌙`、`↻`、`▾` 等字符图标。
5. **动效克制与无障碍尊重**：桌面端支持 `@media (prefers-reduced-motion: reduce)`；Android 端尊重 `MediaQuery.disableAnimationsOf(context)`。

### 2.3 文案"说人话"改写清单（核心去 AI 味改造）

遵循 `impeccable/clarify.md`：**说清"干什么用"，去掉所有长括号解释和底层术语；专业词只在「高级设置」出现。**

| 位置 | 现在的 AI 味 / 工程腔文案 | 改写后的人话文案 |
| :--- | :--- | :--- |
| 桌面侧栏副标题 | `精密远程桌面工作台` | 去掉（只留 `AirDesk` 与轻量版本号，简洁利落） |
| 桌面首页配对码标题 | `当前 6 位配对码（30 分钟有效 · 已批准设备支持长期免密秒连）` | 标题：`连接配对码`；副文：`30 分钟内有效，信任设备可直接连` |
| 桌面无人值守密码 | `无人值守固定访问密码（本地加密校验 · 长期远程必备）` | 标题：`固定访问密码`；副文：`开启后无需现场点同意，凭密码随时连接` |
| 桌面文件互传标题 | `双向文件互传（独立 file-transfer 通道 · 不阻塞键鼠）` | `传文件` |
| 桌面代理助手 | `代理软件 TUN 共存与绕行助手（Clash / Mihomo / Sing-box）` | `代理冲突修复`（副文：`开着 Clash / Sing-box 连不上时用`） |
| 桌面中继托管 | `本机中继托管与 Tailscale Funnel 端口隔离（可选 · 47821 独立端口）` | `自建公网中继`（收纳进高级设置） |
| 桌面编码策略 | `编码器策略 (contentHint)` / `强制软编低延迟 (motion...)` | `画面压缩偏好`：`自动（推荐）` / `文字更清晰` / `低延迟兼容` |
| 桌面 HUD 按钮 | `推送` / `拉取` / `归一` / `幕布` / `固定` | `发剪贴板` / `取剪贴板` / `锁定鼠标` / `电脑黑屏` / `固定顶栏`（非高频项收进更多菜单） |
| 手机首页设备簿 | `我的电脑设备簿 · 智能择优直连` | `我的电脑` |
| 手机首页三 Tab | `局域网/热点` \| `Tailscale` \| `公网中继` | **取消协议三 Tab**，首页聚焦「我的电脑」+「附近发现」，添加新电脑时按场景选「扫码 / 输连接码 / 手动地址」 |
| 手机直连 Toast | `Smart Route: 命中局域网 0 流量直连 (192.168...)` | `已通过局域网连接` |
| 手机抽屉外接鼠标 | `外接鼠标无限边界捕获 (Pointer Capture)` | `外接鼠标自由移动`（副文：`接实体鼠标时指针不受手机边缘限制`） |
| 手机抽屉分辨率区块 | `电脑屏幕分辨率（实际修改 PC 桌面）` / `推流画质与帧率（仅影响传输编码）` | `电脑桌面大小`（副文：`直接改电脑分辨率，断开自动还原`） / `画面清晰度`（副文：`只影响流畅度与流量`） |

---

## 3. 第一部分：Android 手机端 UI 升级方案（Phase A1 → A3）

> **核心目标**：让手机端从「网络调试面板」变成像 **Moonlight / Tailscale / Things** 一样直觉、干净、单手好点的原生 Material 3 应用。

### Phase A1｜建立统一 Material 3 设计系统（`lib/theme/airdesk_theme.dart`）
1. **新建 `airdesk-android/lib/theme/airdesk_theme.dart`**：
   - 定义 `AirDeskColors`（`ThemeExtension<AirDeskColors>`），统一管理 `canvas`、`surface`、`surfaceSubtle`、`divider`、`textPrimary`、`textSecondary`、`textTertiary`、`ok`、`warn`、`danger`；
   - 提供 `buildAirDeskLightTheme()` 与 `buildAirDeskDarkTheme()`，统一配置 `FilledButton`、`OutlinedButton`、`InputDecoration`、`BottomSheetThemeData`、`SwitchThemeData`、`ChipThemeData`；
   - 在 `storage_service.dart` 增加外观设置：`ThemeMode`（`system` 默认 / `light` / `dark`），入口放在首页右上角「设置」齿轮内（远程控制画布页 `RemoteStagePage` 依然强制纯黑背景 + 恒定深色磨砂控制层，确保看清任何亮暗桌面画面）。
2. **清理硬编码颜色与蚂蚁字**：
   - 将 `main.dart`、`home_connect_page.dart`、`device_book_section.dart`、`stage_overlays.dart`、`stage_host_display_panel.dart`、`stage_display_confirm_banner.dart` 中散落的 `Color(0xFF0F172A)` 等逐步替换为 `Theme.of(context)` 与 `AirDeskColors`。

### Phase A2｜手机端首页重构：以「我的电脑」为核心，消灭协议三 Tab 迷宫

**现在的首页结构（认知负荷高）**：
`顶部栏 → 电池条 → 设备簿（每行5个按钮）→ [局域网 | Tailscale | 公网中继] 三个技术 Tab → 三个彩色胶囊 → IP/PIN 表单 → 两个底按钮`

**升级后的首页结构（1 秒看懂，单手直达）**：
1. **极简顶栏（Material 3 TopAppBar）**：
   - 左侧：`AirDesk`（干净标题，不再放冗长副文与技术徽章）；
   - 右侧：仅 2 个 `48×48dp` 图标按钮——**「扫码连接」**（高频直达）+ **「设置」**（收纳外观主题、电池优化引导、默认画质、HEVC 开关、Tailscale/自定义 TUN、ICE/TURN 高级网络设置，不再把工程开关铺在首页）。
2. **首屏主区：「我的电脑」（重构 `device_book_section.dart`）**：
   - 单层分组列表（表面 `surface` + 内部 `1px` 细分割线，**彻底去掉卡片套卡片和亮蓝细边框**）；
   - 每台电脑一行，干净清晰：
     - 左侧：电脑图标 + `8dp` 在线状态圆点；
     - 中间：电脑名称（`15sp/600`）+ 一行简洁状态副文（如 `局域网在线` / `公网在线` / `离线 · 支持远程开机`，**不再把一长串 `ID: xxx · LAN xxx · Relay xxx · MAC xxx` 塞在列表里**）；
     - 右侧：仅 **1 个 `⋯` 更多按钮（`48×48dp`）**，点开底部菜单执行「传文件 / 远程开机 / 编辑 MAC / 查看详情 / 移除」；
     - **整行点击直接连接**（已有信任凭证秒连，未信任自动弹配对码/密码框），再也不用在一堆小图标里找按钮！
   - 当尚未保存任何电脑时，展示干净的空状态引导：「还没有连接过电脑」+ 居中主按钮「扫码或添加电脑」。
3. **次区：「附近在线电脑」（仅扫描到未保存的新电脑时自动出现）**：
   - 同样式单层列表，点一下直接连；没扫到时不占大块空白写长段 UDP 广播说明，只给轻量一行提示与「重新扫描」。
4. **底部悬浮主按钮（1 个清晰的 FAB：`+ 添加电脑`）**：
   - 点击打开简洁的「连接新电脑」底部抽屉（`showModalBottomSheet`），按用户真实意图分 3 个清晰入口（而不是按底层协议分）：
     1. **扫电脑二维码**（最简单，推荐）
     2. **粘贴分享口令 / 链接**（一键识别 `airdesk-relay://` 或局域网链接）
     3. **手动输入地址**（默认只露「地址 / 主机 ID」+「6 位配对码或固定密码」2 个框 + 1 个主按钮「连接」；USB 直连和高级中继/ICE 选项作为底部折叠项按需展开）。

### Phase A3｜远程控制会话页（`RemoteStagePage` + 右侧抽屉）清爽升级
1. **悬浮球与顶部条精简**：
   - 悬浮球保持轻透不挡画面；顶部 15 秒分辨率确认横幅（`stage_display_confirm_banner.dart`）和 UAC 安全桌面横幅统一使用中性炭黑高对比材质（去霓虹青发光边），按钮高度保持 `≥48dp`。
   - 诊断 HUD（`stage_telemetry_hud.dart`）改用等宽 `tabular-nums` 紧凑单行芯片（如 `60fps · 12ms · 8.4M`），点击展开详细编解码数据，不默认占满左上角一大块。
2. **右侧抽屉 `StageControlDrawer` 减负与可读性升级**：
   - 底部常驻的红色长条「断开连接并返回」改为顶部标题栏右侧的清晰「断开」文字/图标按钮（带确认防误触），释放抽屉底部空间；
   - **「画面」Tab**：
     - 第一区 **「电脑桌面大小」**（`stage_host_display_panel.dart`）：当前分辨率醒目展示 + 「适合触控 / 匹配手机」双卡去重边框 + 「选其他分辨率」列表入口 + 已改时高亮「恢复原分辨率」；
     - 第二区 **「画面清晰度」**：精简为 1 行横向分段选择（`省流 / 流畅 / 清晰 / 超清`），去掉 2×2 大方块对空间的占用；
     - 第三区 **「屏幕显示」**：合并「铺满比例」与「横/竖屏」，用原生分割列表排布。
   - **「操控」Tab**：
     - 顶部大号分段切换：**「直接触控」 | 「触控板」**（一眼看清当前手势模式）；
     - 下面清爽开关列表（快捷键条、剪贴板自动同步、防窥黑屏），把 `Pointer Capture`、`HEVC` 等低频项收进折叠「进阶设置」，字号统一提至 `14sp` 标题 + `12sp` 短说明（一行以内）。
   - **「工具」Tab**：
     - 高频 4 项（电脑声音、传文件、画中画、重连）用清爽轻卡片排布；实时链路状态精简为 2 行清晰指标。

---

## 4. 第二部分：Windows / Electron 桌面端 UI 升级方案（Phase D1 → D3）

> **核心约束（必须 100% 守住）**：
> - 严守 `docs/plan-v0.18.0-ui.md` 第 0.2 节实查的 **全部 10 条 `run-tests.mjs` 静态 DOM 契约**（保留所有现有 DOM `id`、`.tabs .tab-btn[data-tab]`、`.mode-btn`、`#tab-viewer` 在 `.app` 外部兄弟结构、关键区块先后顺序、35 行 popout 内联 `<style>`）；
> - 严守零构建原生 HTML/CSS/JS 与 CSP 合规，新增 JS 对象严禁使用 `type: '...'` 键名（避免触发 `verify-contracts.mjs` 误报）。

### Phase D1｜`theme.css` 材质与配色重塑（去蓝灰赛博感 + 去嵌套卡片）
1. **色板整体切换为 Neutral Obsidian / Clean Paper**：
   - 替换 `theme.css` 中 `[data-theme="dark"]` 与 `[data-theme="light"]` 的色值变量（彻底消除 `#0B0E14` / `#131822` / `#19202D` 的冷蓝灰底色，改为纯粹中性炭灰 `#0D0E10` / `#16171B` / `#1E2026` 与柔和纸白 `#F5F5F7` / `#FFFFFF`）；
   - 阴影与边框二选一（`craft-floor.md` 禁止 "ghost card"）：深色模式仅用 `1px solid var(--border-subtle)` 定义层级，浅色模式用极轻阴影或 `1px` 细边，不再叠多层重阴影；
   - 补齐 `@media (prefers-reduced-motion: reduce)`，关闭非必要过渡动画；
   - 清理 `index.html` `<title>` 与 `#appVersionBadge` 中写死的过期 `v0.18.1` 文案。
2. **可选 Windows 融合标题栏（`titleBarOverlay`）**：
   - 在 `electron/main.cjs` 启用 Electron 原生 `titleBarStyle: 'hidden'` + `titleBarOverlay`（随深/浅主题自动变色），消除 Windows 原生白色系统标题栏与深色工作台割裂的廉价感。

### Phase D2｜四大页面信息架构做减法与"人话"重写

1. **顶部命令栏 `.topbar` 瘦身**：
   - 现在的 `.topbar` 两行加起来放了 8 个按钮/胶囊（主状态 + 4 按钮 + 4 枚能力状态胶囊），视觉噪声极重；
   - **升级方案**：
     - 保留简洁单行主控制条：左侧状态指示（清晰文字 + 8px 圆点）+ 右侧仅展示当前状态有意义的按钮（未启动时突出 1 个主按钮 **「开始共享」**；共享中再展开「停止」「允许操控/仅观看」「防窥黑屏」）；
     - 原本常驻的第二行 `.status-strip` 4 枚能力胶囊（`#capPillStream` / `#capPillRelay` / `#capPillAgent` / `#capPillProxy`——保留 DOM ID 满足测试契约）收紧为**极低视觉权重的单行细状态条**（去圆角厚边框，改用纯净文字 + 小圆点，只有开启或告警时才着色高亮，平时呈静默弱灰）。
2. **「本机共享（`tab-overview`）」聚焦单主任务**：
   - **主区（Hero 共享台）**：
     - 左侧：超大 `44px` `tabular-nums` 6 位配对码（附一键复制图标）+ 精简 Host ID 行 + 最多 2 个高频开关（`同步电脑声音`、`允许异地组网`），删掉大段啰嗦括号说明；
     - 右侧：留白充足的纯白圆角二维码区（附紧凑切换标签，未启动时给出干净的 1 步提示「点右上角开始共享，即可扫码连接」）。
   - **次区减负**：
     - 「固定访问密码（`#unattendedPwCard`）」收紧为清爽的单行紧凑条（标题 + 开关徽章 + 输入框与按钮同行，不再占一大张高卡片）；
     - 「实时串流状态」：未连接时收起为 1 行轻量提示「等待设备连接…」，**真正建立串流后才展开 4 格 KPI（帧率 / 编码 / 延迟 / 码率）**，避免空闲时 4 个空 `--` 占满屏幕（直接呼应 `craft-floor.md` 禁止空装饰占位！）；
     - 「传文件」：精简为紧凑单行操作区 + 轻柔拖放区，去掉技术通道括号说明。
3. **「控制其他电脑（`tab-viewer`）」简化连接流**：
   - 优先展示 **已保存电脑 / 局域网发现的电脑列表**（直接点「连接」），把手动 IP/端口/中继地址/验证模式收拢为一个清晰的顶部表单；
   - 默认只显核心字段（直连填地址 / 中继填地址与主机 ID），把「无画面纯数据 (AI)」「独立窗口打开」等次要选项整理为干净的一行，不和主按钮「连接远程桌面」混排挤折行；
   - 将「本地 AI 代理服务（MCP）」视觉降权为紧凑折叠栏，避免普通用户以为必须启动它才能连电脑。
4. **「画质与网络（`tab-settings`）」与「设备与安全（`tab-devices`）」分清常用与高级**：
   - 统一采用 **设置行布局（左标题+简短一行副文，右控件对齐）**，替代现在一堆散乱的 `.toggle-chip` 复选框挤在一起；
   - 全部 12 处冗长括号说明重写为 ≤18 字的人话短句；
   - `代理冲突修复（Clash/Sing-box）`、`自建公网中继`、`Windows 后台提权服务`、`AI 远程代理` 统一使用安静的分割折叠列表，视觉整齐克制。

### Phase D3｜桌面端 Viewer 悬浮 HUD 瘦身与统一线性 SVG 图标
- **痛点**：当前 `#viewerHudBar`（`index.html:815-972`）一口气塞了 13+ 个控件且混用 `⚙` / `⌨` / `🔒` / `🌙` / `↻` 字符图标。
- **升级方案**（保留所有现有 DOM `id` 与事件绑定）：
  - 全部图标替换为统一 `15×15`、`stroke-width="1.75"` 线性 `<svg>`，**零 Emoji / Unicode 符号**；
  - 顶栏横向只保留 **6 组核心控制**：
    1. 状态指示 + 精简延迟/帧率（`60fps · 12ms`）
    2. 显示器切换（多屏时显示）
    3. **「画面与分辨率」** 弹层（合并画质预设、比例、远端物理分辨率切换，分为「快捷切换」与「详细参数」两段）
    4. **「快捷键与电源」** 弹层（组合键 + 锁屏/睡眠/重启，按钮用线性 SVG 替代 🔒/🌙）
    5. **「声音」** 弹层（音量滑块 + 静音）
    6. **「更多」** 轻菜单（收纳「发/取剪贴板」「锁定鼠标」「电脑黑屏」「固定顶栏」「独立窗口」——高频用户仍可用快捷键）+ **「全屏」** + 红色 **「断开」**。
  - 悬浮胶囊统一采用中性半透明炭黑（`rgba(16, 17, 20, 0.88)` + `backdrop-filter: blur(12px)`），无论主窗口在浅色还是深色主题、无论远端桌面是白底网页还是黑底 IDE，对比度始终清晰锐利。

---

## 5. 工程化防"AI 味回潮"门禁与可视化验收标准

借鉴 `aispin/ai-designer` 的 `lint-ui.mjs` 与 `impeccable` 的验证闭环，本次升级不只改画面，还立下防回潮机制：

### 5.1 新增静态 UI 品质自检脚本（`protocol/lint-ui.mjs`，零外部依赖）
纳入本地验收命令，自动拦截以下反模式：
1. **桌面端 HTML**：禁止在 `<button>` / 标题中混用装饰性 Emoji（`⚙`/`⌨`/`🔒`/`🌙` 等）替代 SVG 图标；检查 `theme.css` 存在 `@media (prefers-reduced-motion: reduce)`；检查无大面积散落硬编码旧 Slate 色值（`#0F172A` / `#1E293B`）混入 `host.js` / `viewer.js`。
2. **手机端 Dart**：检查新页面/核心组件不再新增未走 `AirDeskColors` / `Theme.of(context)` 的散落硬编码底色；检查不出现 `< 10.5` 的超小字号（排除徽章/角标特例外）。
3. **既有全量门禁零回归**：
   ```powershell
   node d:\GAME\desktop\protocol\verify-contracts.mjs
   node d:\GAME\desktop\protocol\lint-ui.mjs
   npm --prefix d:\GAME\desktop\airdesk-desktop-host test
   npm --prefix d:\GAME\desktop\airdesk-relay-server test
   cd d:\GAME\desktop\airdesk-android; flutter analyze; flutter test
   ```

### 5.2 真机 + 桌面可视化截图验收清单（眼见为实，拒绝盲交）
1. **桌面端（Electron 实跑截图）**：
   - 深色主题（`1120×760`）：4 个 Tab 逐屏核验——首屏一眼能定位「开始共享 + 配对码/二维码」，空闲时无空 KPI 占位，无横向滚动条、无文字截断；
   - 浅色主题（`1120×760`）：重启验证持久化，核验已信任设备、审计日志、历史主机、弹窗 HUD 均无低对比度；
   - 窄窗（`920×640`）与独立 Viewer 弹窗（`?viewerPopout=1`）：核验侧栏自动收窄为图标轨、弹窗 HUD 精简清晰无遮挡。
2. **Android 端（真机 APK + `adb exec-out screencap` 实拍）**：
   - 深色 + 浅色双主题首页对比：核验「我的电脑」单层列表、整行点击直连、`⋯` 菜单、`+ 添加电脑` 底部抽屉；
   - **大字号压力测试**（`adb shell settings put system font_scale 1.3` 后测完复原）：确认首页、连接弹层、遥控抽屉、15s 分辨率确认横幅均无文字截断或溢出；
   - **横屏 + 竖屏远程操控实测**：验证单手点触热区（≥48dp）舒适度、切分辨率与调节画质互不混淆、返回手势流畅不卡死。

---

## 6. 实施节奏（已拍板：先手机端，再桌面端，拆成 2 个独立 PR）

| 批次 | 范围 | 详细执行文档 | 预计验收方式 |
| :--- | :--- | :--- | :--- |
| **Batch 1（手机端 App UI 升级 · 已完成）** | `airdesk-android/lib/theme/` + `home_connect_page.dart` + `device_book_section.dart` + `connect_new_host_sheet.dart` + `home_settings_sheet.dart` + `stage_*.dart` + Widget 测试 | `docs/plan-v0.23.0-android-ui.md` | CI 4/4 全绿（`flutter analyze` 0 issues、`flutter test` 70/70）+ 真机深/浅主题与 1.3× 字体实测 |
| **Batch 2（桌面端 UI 升级 · 下一批）** | `airdesk-desktop-host/renderer/` + `main.cjs` + `protocol/lint-ui.mjs` + `test/run-tests.mjs` | `docs/plan-v0.23.0-desktop-ui.md` | 本地跑通全套 Node 测试 + 契约/UI 门禁 + 实跑 Electron 深/浅/窄窗/Popout 截图复核 |

---

## 7. 开工前需你拍板的 3 个小决定

1. **先做哪一端？** 推荐按 **Batch 1（桌面端）→ Batch 2（手机端）** 推进（桌面端本机即可直接拉起 Electron 实时看效果，最快闭环），还是你更想先做手机端？
2. **桌面端 Windows 融合标题栏（`titleBarOverlay`）**：是否顺手在 Batch 1 一起开启（消除顶部白/灰原生标题栏）？
3. **默认主题偏好**：桌面端保持「默认深色 + 支持一键切浅色」，手机端建议改为「**默认跟随系统深/浅色**（遥控画布恒定纯黑）」，符合你的日常使用习惯吗？
