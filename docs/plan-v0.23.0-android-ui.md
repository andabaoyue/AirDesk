# AirDesk `v0.23.0`（Batch 1）Android 手机端 UI 重构详细执行方案

> **目标读者**：本方案为可直接执行的工程实施蓝图（供 Coding Agent 按阶段逐文件落地）。  
> **执行顺序**：先完成 **Batch 1（Android 手机端）** 全部代码、单测、CI 与真机验收后，再单独启动 Batch 2（桌面端）。  
> **设计依据**：`docs/plan-v0.23.0-ui-redesign.md` + Google Drive `impeccable`（`android.md` / `distill.md` / `clarify.md` / `craft-floor.md` / `critique-rubric.md`）+ 反 AI 审美工程约束。

---

## 0. 必须死守的 6 条硬红线（动手前先读）

1. **Flutter 3.50 CI 特殊规则（必看，防 CI 挂 `flutter analyze`）**：
   - 凡是导入 `package:flutter/material.dart` 的新建或修改 `.dart` 文件（**包含 `test/*.dart`**），必须在 `import 'package:flutter/material.dart';` 正上方保留一行：
     ```dart
     // ignore: deprecated_member_use
     import 'package:flutter/material.dart';
     ```
2. **协议与底层逻辑零侵入**：
   - 本批**只改 `airdesk-android/`**（不碰 `protocol/`、`airdesk-desktop-host/`、`airdesk-relay-server/`，不改动 `webrtc_session_service.dart` 中的任何 DataChannel / WebSocket 协议收发逻辑）；
   - 如需微调 `webrtc_session_service.dart` 的 Toast 文案，严禁引入任何 `a:b` 格式字符串字面量（防 `verify-contracts.mjs` 报错）。
3. **功能 100% 零删减（只做信息架构重组与视觉降噪）**：
   - 必须完整保留以下全部既有能力并确保入口清晰可达：
     - 我的电脑设备簿（Smart Route USB/LAN/Relay 智能直连、在线探测、WoL 远程唤醒、MAC 地址编辑、局域网快传、移出）；
     - 附近局域网/热点自动发现 & 最近连接；
     - 扫码连接、USB 一键直连、粘贴链接 / `airdesk-relay://` 分享口令导入；
     - 手动直连（IP:端口 + 配对码）、Tailscale / 异地收藏主机（含添加/删除、本机 Tailscale 网卡状态刷新、自定义私网 TUN 开关）；
     - 公网中继连接（中继地址、6 位配对码 / 主机 ID + 固定密码、免密秒连、自定义 STUN/TURN、强制 TURN 开关）；
     - 电池优化白名单引导、默认清晰度 5 档 `ScenePreset`（`ScenePreset.values.length == 5` 不可改）、HEVC 开关；
     - 遥控会话页全部功能（动态分辨率切换与 15s 确认条、画质预设、铺满比例、横竖屏、直触/触控板/分体/左手、快捷键条、虚拟键盘、剪贴板推拉与 PNG 传图、隐私幕布、Pointer Capture、声音、画中画、双向文件传输、诊断 HUD、重连、断开）。
4. **反 "AI 味" 视觉禁用清单（硬性约束）**：
   - **禁止**在任何新建/重构首页和主题组件中使用旧 Tailwind Slate 蓝灰硬编码色（`0xFF05070A`、`0xFF0F172A`、`0xFF101622`、`0xFF141D2B`、`0xFF1E293B`、`0xFF090E16`、`0xFF172554`），一律从 `AirDeskColors` 与 `Theme.of(context).colorScheme` 取色；
   - **禁止**卡片套卡片（外层圆角卡里每行再套带亮蓝/亮绿边框的小圆角框）；列表组统一采用**单层表面 + 内部 `1px` 细分割线**；
   - **禁止**单行塞 4~5 个 `32×32` 迷你图标按钮——设备行最多保留右侧 **1 个 `48×48dp` 的 `⋯` 更多菜单按钮**，整行点击即直连；
   - **禁止**正文/副文使用 `< 11sp` 蚂蚁字（普通副文 `12–13sp`，正文 `14–15sp`，角标/徽章最小 `11sp`）；
   - **禁止**在一级主界面出现工程师括号说明书和协议缩写（如 `Smart Route:`、`UDP 广播`、`Pointer Capture`、`TUN 网段`、`STUN/TURN`），专业项统一收进「高级设置」。
5. **Android 原生交互底线（`impeccable/android.md`）**：
   - 所有可点控件最小触控热区 **`48×48dp`**，相邻热区间距 `≥ 8dp`；
   - 支持系统字体缩放 **`font_scale = 1.3`** 零溢出（使用 `Flexible`/`Expanded`/`Wrap`/可滚动容器，避免写死固定高度导致大字体裁切）；
   - 尊重系统返回手势（`Navigator` / BottomSheet 正常响应 Back）与 `MediaQuery.disableAnimationsOf(context)`；
   - **远程操控画布页 `RemoteStagePage` 强制包裹在深色 Theme 中**，即使首页选了浅色模式，远程画面底色与悬浮控制层也恒定为中性深炭黑，保证在亮色 Windows 桌面背景下依然清晰可读。
6. **既有测试契约清单（必须全绿）**：
   - `test/phase_a1_test.dart`：`ScenePreset.values.length == 5`、`SdpHelper`、`JitterBufferGuard`、`relay_share_token`（不动）；
   - `test/phase_a2_test.dart`：`StorageService`、`StageShortcutBar`、`computeStageVideoRectPure`（不动）；
   - `test/display_mode_selector_test.dart`：**必须保留以下精确测试文案**以保证零破坏通过：
     - `StageHostDisplayModePanel` 只读拦截文案包含 `'仅观看模式，无法修改电脑分辨率'`，快捷按钮标题为 `'适合手机触控'`、`'匹配手机比例'`；
     - `StageDisplayConfirmBanner` 展示 `1600×900 @ 60Hz`、包含 `'保留'` 与 `'立即还原'` 按钮；
   - `test/widget_test.dart`：第 13–17 行原断言 `expect(find.text('v0.20.0'), findsOneWidget)` 属于旧顶栏硬编码版本徽章，需同步更新为验证新首页结构（保留 `expect(find.text('AirDesk'), findsOneWidget)`）。

---

## 1. 视觉与组件规范：唯一真源（`lib/theme/airdesk_theme.dart`）

### 1.1 新建 `airdesk-android/lib/theme/airdesk_theme.dart`

定义 `AirDeskColors extends ThemeExtension<AirDeskColors>`，彻底告别冷蓝 Slate，使用**纯中性灰阶 + 单一克制品牌主色**：

| Token 字段 | Dark（Neutral Obsidian · 纯中性炭灰） | Light（Clean Paper · 柔和纸感灰白） | 用途 |
| :--- | :--- | :--- | :--- |
| `canvas` | `Color(0xFF0D0E10)` | `Color(0xFFF5F5F7)` | 页面画布底色 |
| `surface` | `Color(0xFF16171B)` | `Color(0xFFFFFFFF)` | 分组列表、底部抽屉、对话框表面 |
| `surfaceSubtle` | `Color(0xFF1E2026)` | `Color(0xFFEFEFF2)` | 输入框填充、次要按钮、选中项底、分组凹槽 |
| `surfaceHover` | `Color(0xFF262932)` | `Color(0xFFE5E6EB)` | 按压/高亮态 |
| `divider` | `Color(0x14FFFFFF)` | `Color(0x14000000)` | 1px 列表分割线与极轻描边 |
| `borderStrong` | `Color(0x26FFFFFF)` | `Color(0x24000000)` | 聚焦边框、描边按钮边框 |
| `textPrimary` | `Color(0xFFF4F4F6)` | `Color(0xFF111215)` | 标题、设备名、主操作文字 |
| `textSecondary` | `Color(0xFF9A9DA6)` | `Color(0xFF5E626E)` | 副标题、标签、简短说明 |
| `textTertiary` | `Color(0xFF686B75)` | `Color(0xFF8C909C)` | 占位符、次要元信息 |
| `accent` | `Color(0xFF2F6FEB)` | `Color(0xFF1F60D6)` | **每屏唯一主动作按钮、选中指示** |
| `accentSoft` | `Color(0x242F6FEB)` | `Color(0x1A1F60D6)` | 选中胶囊/标签轻底色 |
| `accentText` | `Color(0xFF6BA3FF)` | `Color(0xFF1F60D6)` | 强调文字/链接 |
| `ok` | `Color(0xFF22C55E)` | `Color(0xFF15803D)` | 在线圆点、已连接、已确认 |
| `okSoft` | `Color(0x1F22C55E)` | `Color(0x1615803D)` | 轻量成功提示底 |
| `warn` | `Color(0xFFEAB308)` | `Color(0xFFB45309)` | 等待、注意、电池提示、倒计时警告 |
| `warnSoft` | `Color(0x1FEAB308)` | `Color(0x16B45309)` | 轻量警告底 |
| `danger` | `Color(0xFFEF4444)` | `Color(0xFFDC2626)` | 断开、删除、错误 |
| `dangerSoft` | `Color(0x1FEF4444)` | `Color(0x14DC2626)` | 轻量错误底 |

补充提供静态常量与便捷访问器：
- `extension AirDeskThemeContext on BuildContext { AirDeskColors get adColors => ...; }`（带有 `dark` 回退，确保任意单元测试只包了默认 `MaterialApp` 时也不会抛空指针！**非常重要：防止现有 `display_mode_selector_test.dart` 用默认 `MaterialApp` 渲染时 `extension<AirDeskColors>()` 为 null 崩溃！**）。
- 提供 `ThemeData buildAirDeskLightTheme()` 和 `ThemeData buildAirDeskDarkTheme()`：
  - `useMaterial3: true`
  - 统一 `appBarTheme`（零阴影 `elevation: 0`、`scrolledUnderElevation: 0`、与 `canvas` 同色）
  - 统一 `inputDecorationTheme`（无粗边框，采用 `filled: true` + `surfaceSubtle` + `12px` 圆角 + 聚焦时 `1.5px` `accent` 边框）
  - 统一 `filledButtonTheme` / `outlinedButtonTheme`（最小高度 `48dp`、`12px` 圆角、`elevation: 0`）
  - 统一 `bottomSheetTheme`（`surface` 底色、`20px` 顶部圆角、`showDragHandle: true`）
  - 统一 `dividerTheme`（`1px`、`divider` 色、`space: 1`）
  - 统一 `snackBarTheme`（悬浮圆角 `12px`，高对比中性底色）。

### 1.2 主题持久化与热切换（`storage_service.dart` + `main.dart`）
- 在 `airdesk-android/lib/services/storage_service.dart` 新增：
  - `static const _kAppThemeMode = 'app_theme_mode';`
  - `Future<String> getAppThemeMode()`：返回 `'system'` | `'light'` | `'dark'`（默认 `'system'`，非法值回退 `'system'`）；
  - `Future<void> setAppThemeMode(String mode)`：持久化并做白名单校验。
- 在 `airdesk-android/lib/main.dart`：
  - 新增 `final ValueNotifier<ThemeMode> _themeMode = ValueNotifier<ThemeMode>(ThemeMode.system);`；
  - `initState` 异步加载 `_storage.getAppThemeMode()` 更新 `_themeMode.value`；
  - `MaterialApp` 绑定 `theme: buildAirDeskLightTheme()`, `darkTheme: buildAirDeskDarkTheme()`, `themeMode: mode`；
  - 将 `ValueNotifier<ThemeMode> themeModeNotifier` 传入 `HomeConnectPage`，用户在「设置」切主题时即时生效并同步写入 `StorageService`。

---

## 2. 分阶段实施清单（Phase A1 → A4）

### Phase A1｜设计系统底座与主题接入
**涉及文件**：
- 新建：`airdesk-android/lib/theme/airdesk_theme.dart`
- 修改：`airdesk-android/lib/services/storage_service.dart`
- 修改：`airdesk-android/lib/main.dart`

**关键要点**：
- `BuildContext.adColors` 扩展必须做到“即使未挂载自定义 `ThemeData`（如单独测试单个 Widget 的 `MaterialApp(home: ...)`），也按 `Theme.of(context).brightness` 自动返回 `AirDeskColors.dark` 或 `AirDeskColors.light`”，确保零测试崩溃。

---

### Phase A2｜手机端首页架构重塑（从"三协议调试页"变为"我的电脑"主视图）

> **核心改造**：把 2534 行的 `home_connect_page.dart` 拆清职责，同时把首页的认知负荷从 **15+ 控件** 降到 **≤ 4 项**！

#### A2.1 重写 `airdesk-android/lib/widgets/home/device_book_section.dart`
重构为干净的单层分组列表组件（可同时展示 `SavedHostProfile` 与收藏的异地主机 `SavedRemoteHost`）：
- **视觉结构**：
  - 顶部区域标题（无外框，直接在 `canvas` 上）：左侧 `我的电脑`（`13sp/600`、`textSecondary`），右侧 `48×48dp` 刷新按钮（刷新中转小圈）。
  - 内容容器：单个圆角 `16px`、`adColors.surface` 底色、`1px solid adColors.divider` 的干净卡片容器，内部条目之间用 **`Divider(height: 1, indent: 60)`** 分隔——**彻底消灭卡片套卡片和彩色细框**！
- **每台电脑条目（`InkWell` 整行点击直接连接，`minHeight: 68dp`）**：
  - 左侧：圆角 `12px` `40×40dp` 图标底槽（`surfaceSubtle`）+ `Icons.desktop_windows_rounded` + 右下角 `9dp` 在线状态圆点（带 `1.5px` 表面描边，绿=局域网/USB 在线，蓝=公网在线，琥珀=忙碌，灰=离线）；
  - 中间：
    - 第一行：电脑名称（`15sp/600`，`textPrimary`，`maxLines: 1, ellipsis`）
    - 第二行：一行人话状态副文（`13sp`，`textSecondary`，**绝不显示一长串 `ID: xxx · LAN xxx · Relay xxx · MAC xxx`**）：
      - USB 在线 → `USB 有线在线 · 点击直连`
      - 局域网在线 → `局域网在线 · 0 流量直连`
      - 公网在线 → `公网在线 · 点击连接`（忙碌则 `公网在线 · 正在使用中`）
      - 离线且有 MAC → `离线 · 点右侧菜单可远程开机`
      - 离线 → `离线`
  - 右侧：仅保留 **1 个 `48×48dp` 的 `⋯` 更多图标按钮**（`Icons.more_horiz_rounded`），点击弹出 Material 3 BottomSheet 菜单（每项 `ListTile`，高度 ≥ 52dp）：
    1. `连接这台电脑`（主操作）
    2. `传文件`（局域网/USB 在线时显示）
    3. `远程开机 (WoL)`（离线/公网且已配 MAC 时显示）
    4. `设置唤醒 MAC 地址`（副文显示当前 MAC 或「未设置」）
    5. `查看连接信息`（展开查看 Host ID、局域网 IP、中继地址，不污染主列表）
    6. `移出我的电脑`（危险红色文字，带二次确认或撤销提示）。

#### A2.2 新建 `airdesk-android/lib/widgets/home/connect_new_host_sheet.dart`
由首页唯一的底部悬浮主按钮 **`+ 连接电脑`** 唤起（`showModalBottomSheet`，`isScrollControlled: true`，自动适配软键盘 `viewInsets.bottom`）：
- **顶部标题**：「连接新电脑」+ 关闭按钮（`48×48dp`）。
- **上半区（2 个最直观快捷入口，单层分组列表）**：
  1. **扫电脑二维码**（带 `推荐` 轻标签，点击直接调 `_scanQrAndConnect`）
  2. **粘贴连接口令或链接**（自动识别 `airdesk-relay://`、局域网链接或 IP；如果剪贴板读取失败再展开手动粘贴输入框）
- **下半区（手动输入连接，干净的 2 段切换）**：
  - 使用简洁 `SegmentedButton` / 分段条切换：**`局域网 / 异地 IP`** vs **`公网中继`**（用户不必先背 Tailscale / Relay 协议名）：
  - **局域网 / 异地 IP 表单**：
    - `电脑 IP 地址` 输入框（可附 `:端口`）
    - `6 位配对码（选填，已信任可留空）` 输入框
    - 主按钮 `连接电脑`（唯一高饱和 `accent` 按钮，高度 `48dp`）
    - 次要按钮行：`USB 有线直连`、`局域网传文件`、`收藏到异地主机`（按需收纳）
  - **公网中继表单**：
    - `中继服务地址` 输入框
    - 验证方式分段：`6 位配对码` | `主机 ID + 密码`
    - 对应输入框
    - 底部可折叠 **`高级网络选项`**（默认收起）：收纳 `自定义 STUN/TURN 服务器` 与 `强制走中继兜底` 开关，彻底从常规视野隐藏！
    - 主按钮：有免密凭证时突出 `免密连接`，次按钮 `改用配对码 / 密码连接`。

#### A2.3 新建 `airdesk-android/lib/widgets/home/home_settings_sheet.dart`
由首页右上角设置图标（`Icons.settings_outlined`）打开，采用标准 Android 分组设置页风格（全屏/90% 高度可滚动 BottomSheet 或独立 `Navigator.push` 页面——**推荐独立二级设置页 `HomeSettingsPage`**，完整支持系统侧滑返回且大字体下空间充裕！）：
- **分组 1：外观**
  - `主题外观`：三段选择 `跟随系统` | `浅色` | `深色`（即时切换生效）
- **分组 2：默认画面**
  - `默认清晰度`：展示全部 5 档 `ScenePreset` 简洁单选列表（每项显示清晰标题 + 精炼一行副文，告别密密麻麻 2×2 卡片）
  - `优先使用 H.265 编码`：开关 + 一行短说明 `画质更清、省流量；不支持时自动回退 H.264`
- **分组 3：异地与网络**
  - `Tailscale / 异地组网状态`：显示本机异地 IP 与刷新按钮
  - `添加异地收藏主机`：保留原 `_showAddRemoteHostDialog` 入口
  - `自定义私网兼容（ZeroTier / WireGuard）`：开关（原 Tailscale Tab 的 `_allowOverlayTun`）
  - `默认公网中继与 ICE 设置`：查看/编辑已保存的中继地址、自定义 STUN/TURN、强制 TURN 开关
- **分组 4：运行与关于**
  - `后台防休眠（电池优化）`：已开启显示绿色「已就绪」，未开启点一下直达系统授权
  - `关于 AirDesk`：展示版本号 `v0.23.0`（不再在首页顶栏挂过时的蓝色小药丸）。

#### A2.4 重构 `airdesk-android/lib/pages/home_connect_page.dart`
首页视图彻底瘦身（**一屏只做一件事：选一台电脑点连接，或点右下角 `+ 连接电脑`**）：
1. **干净 `AppBar`**：
   - 左侧：`AirDesk`（`20sp/700`，无副标题、无蓝框版本徽章、无渐变发光方块图标）；
   - 右侧 2 个 `48×48dp` 图标按钮：`扫码连接`（`Icons.qr_code_scanner_rounded`）+ `设置`（`Icons.settings_outlined`）。
2. **页面主体（`RefreshIndicator` + `ListView`，左右边距 `16dp`）**：
   - **连接进度/错误条**（仅当 `phase != SessionPhase.idle` 时展示，中性表面 + 语义小图标 + `取消` 按钮，去粗亮边框）；
   - **电池优化轻提示**（仅当 `!_batteryExempt` 时展示为 1 行轻量卡片，右侧「去设置」）；
   - **首屏主区：「我的电脑」**（调用新版 `DeviceBookSection`，并将 `_remoteHosts` 也纳入统一呈现，避免用户找异地主机还要切 Tab）；
   - **首屏空状态**（仅当 `_hostProfiles.isEmpty && _remoteHosts.isEmpty && _discovered.isEmpty` 时展示）：
     - 居中简洁图标 + 标题 `还没有连接过电脑` + 副文 `在电脑上打开 AirDesk 并点击开始共享，再用手机扫码即可连接` + 主按钮 `扫电脑二维码` + 文字按钮 `手动输入地址`；
   - **「附近在线电脑」**（扫描到未保存在设备簿的新电脑时展示单层分组列表，整行点击连接；无新发现且已有保存电脑时仅底部显示一行轻量状态与「扫描附近电脑」文字按钮）；
   - **「最近连接」**（若有且未在上方列表，显示简洁横向 Chip）。
3. **唯一悬浮主按钮（`FloatingActionButton.extended`）**：
   - 图标 `Icons.add_rounded`，文案 `连接电脑`（高对比 `accent` 唯一主色），点击打开 `ConnectNewHostSheet`。
4. **人话 Toast 同步优化**：
   - `Smart Route: 命中 USB 有线直连 (...)` → `已通过 USB 有线连接`
   - `Smart Route: 命中局域网 0 流量直连 (...)` → `已通过局域网连接`
   - `Smart Route: 局域网未命中，走公网中继直连` → `已切换公网连接`

---

### Phase A3｜远程控制会话页（`RemoteStagePage` + 悬浮抽屉 + 顶部横幅）精修

> **原则**：远程操控页面处于纯黑视频画布之上，整个页面包裹 `Theme(data: buildAirDeskDarkTheme(), child: ...)`，所有悬浮面板统一采用 **Neutral Obsidian 半透明炭黑材质（`#141519`）+ 1px 细边**，彻底消除旧版蓝黑渐变与霓虹青边框。

#### A3.1 诊断 HUD 轻量化（`airdesk-android/lib/widgets/stage/stage_telemetry_hud.dart`）
- 改为 `StatefulWidget`，支持**轻点展开/收起**（移出 `IgnorePointer`，仅在需要时看全量编解码指标）：
  - **默认紧凑态（单行胶囊）**：`60fps · 12ms · 8.4M`（等宽 `fontFeatures: [FontFeature.tabularFigures()]`，左侧带 7dp 延迟健康圆点：`<40ms` 绿、`40~100ms` 琥珀、`>100ms` 红）；
  - **点击展开态**：显示完整 PC 编解码 + 手机解码 + 缓冲/掉帧两行信息，字号统一 `11.5sp`，中性半透明深底。

#### A3.2 顶部确认横幅与安全桌面横幅统一材质
- `airdesk-android/lib/widgets/stage/stage_display_confirm_banner.dart`：
  - 底色改为 `Color(0xF016171B)`，边框改为克制的 `1px solid Color(0x33FFFFFF)`（取消发光亮青框），左侧显示器图标用温和琥珀/主色点缀；
  - 按钮高度提升至 **`48dp`**，文案保持 `立即还原` 与 `保留 (${_remainSec}s)`（确保 `display_mode_selector_test.dart` 100% 通过）；
  - 倒计时数字加 `FontFeature.tabularFigures()` 防止每秒跳动抖宽。
- `airdesk-android/lib/widgets/stage/stage_secure_desktop_banner.dart`：
  - 统一 Neutral Obsidian 材质与 `44–48dp` 按钮高度，文案更精炼：`电脑正在等待系统确认（UAC）或已锁屏，画面暂停`。

#### A3.3 电脑分辨率面板去边框降噪（`airdesk-android/lib/widgets/stage/stage_host_display_panel.dart`）
- 保持所有对外 Props 和测试关键文案（`适合手机触控`、`匹配手机比例`、`仅观看模式，无法修改电脑分辨率`）完全不变；
- 视觉升级：
  - 分组标题改得更直白：`电脑桌面大小`（附一行 `11.5sp` 短副文 `直接改电脑分辨率，断开自动还原`）；
  - 去掉多层深蓝边框，改为 `surfaceSubtle` 轻容器 + 选中时 `accentSoft` 底色 + `1px accent` 边框；
  - 按钮与列表项高度提升至 `≥ 44–48dp`，字号下限提升至 `11.5–13sp`（消灭 `9px`/`9.5px`/`10px` 蚂蚁字）；
  - 手动分辨率列表（`StageManualDisplayModeList`）改用单层分组 + `1px` 分割线，`当前` / `原始默认` / `推荐` 标签简洁克制。

#### A3.4 右侧悬浮抽屉 `StageControlDrawer` 减负升级（`airdesk-android/lib/widgets/stage/stage_overlays.dart`）
1. **整体容器材质**：
   - 背景 `Color(0xEB141519)` + `1px solid Color(0x1FFFFFFF)` + `18px` 圆角；
   - 顶栏保留权限胶囊（`允许操控` / `仅观看`）+ 声音/HUD 快捷图标 + **紧凑红色文字/图标「断开」按钮** + 关闭按钮（把原来底部占位的整条大红按钮挪到顶部或收窄，给中间内容区多出 48dp 可视空间！）。
   - 3 个 Tab（`画面` / `操控` / `工具`）改用中性圆角分段条（选中态 `surfaceHover` + 白色粗体，不再用刺眼高饱和蓝条）。
2. **「画面」Tab 精简**：
   - 上半区：`StageHostDisplayModePanel`（电脑桌面大小）；
   - 中间区：`画面清晰度`（原 2×2 大方块改为紧凑单行/双行清晰胶囊选择，附一行短副文 `仅影响流畅度与流量，不改桌面大小`）；
   - 下半区：`画面显示`（将「自适应铺满 / 原比例 / 自由缩放」、填充度滑块、`横屏 / 竖屏` 与多屏选择器整齐收进统一分组，去重边框）。
3. **「操控」Tab 去工程腔 + 进阶折叠**：
   - 顶部大按钮双选：`直接触控`（指哪点哪） | `触控板`（像笔记本滑光标），高度 ≥ `52dp`；
   - 常用控制（单层分组 + 分割线）：分体触控板/左手模式（仅触控板模式下显）、快捷键悬浮条开关、打开虚拟键盘、剪贴板（拉取 / 发送 / 选图发送）、电脑防窥黑屏（隐私幕布）；
   - 底部折叠区 **`进阶操控与编码`**（默认收起）：收纳 `外接鼠标自由移动`（原 Pointer Capture）、`切回前台自动同步剪贴板`、`PC 画面压缩策略`（自动/锐利/文字）、`H.265 编码偏好`。普通用户点开「操控」再也不会被 10 个技术名词轰炸！
4. **「工具」Tab 清爽排布**：
   - 顶部 2×2 轻量工具块（电脑声音、性能悬浮条、画中画、重连会话），`minHeight: 64dp`，干净中性底色；
   - 双向文件互传区去嵌套深蓝框，用清爽表面 + 进度条；
   - 实时链路状态精简为清晰两行指标（`FontFeature.tabularFigures()`）。

---

### Phase A4｜测试补齐与全量门禁验收

#### A4.1 更新与新增测试
1. **更新 `airdesk-android/test/widget_test.dart`**：
   - 同步更新 `AirDeskApp renders home connect title`：保留 `expect(find.text('AirDesk'), findsOneWidget)`，将旧的 `v0.20.0` 徽章断言改为验证新版首页关键元素（例如 `连接电脑` 主按钮存在），并补一条 `StorageService` 主题模式 `getAppThemeMode` / `setAppThemeMode` 持久化单测（默认 `'system'`、合法值写入、非法值回退 `'system'`）。
2. **新建 `airdesk-android/test/android_ui_redesign_test.dart`**：
   - 验证 `buildAirDeskLightTheme()` 与 `buildAirDeskDarkTheme()` 均正确挂载 `AirDeskColors` 且主文字与画布底色对比度达标（计算相对亮度对比度 ≥ 7.0）；
   - 验证未挂载自定义 Theme 的裸 `MaterialApp` 中调用 `context.adColors` 不崩溃（向后兼容独立 Widget 测试）；
   - 验证 `DeviceBookSection`：整行点击触发 `onConnect`、点击 `⋯` 打开底部操作菜单（含 `远程开机` / `传文件` / `移出` 等操作），不再渲染拥挤多图标行；
   - 验证 `HomeConnectPage` 在窄屏 `360×640` + **`TextScaler.linear(1.3)`** 下零 RenderFlex overflow 报错；
   - 验证 `StageTelemetryHud` 默认紧凑态显示简洁指标，轻点后切换为展开详情态。
3. **保持 `test/display_mode_selector_test.dart`、`test/phase_a1_test.dart`、`test/phase_a2_test.dart`、`test/double_tap_snap_test.dart`、`test/direct_silent_reattach_test.dart`、`test/host_token_scope_test.dart` 全部零回归通过**。

#### A4.2 必过自动化门禁
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
cd d:\GAME\desktop\airdesk-android
flutter analyze
flutter test
```
（如本机无 Flutter SDK，提交推送后以 GitHub Actions `Android Analyze & Unit Tests` + 其余 3 个 Job **4/4 全绿** 为准。）

#### A4.3 真机可视化验收清单（出 APK 后实拍确认）
1. **浅色模式 + 深色模式首页**：核验纯中性灰与纸白质感、无卡片套卡片、无蓝灰赛博感；
2. **设备簿单手操作**：整行点连顺畅、`⋯` 菜单展开清晰、无误触；
3. **`+ 连接电脑` 底部抽屉**：扫码 / 粘贴口令 / 手动直连 / 公网中继（含高级网络折叠）完整走通；
4. **系统大字号（1.3×）压力测试**：首页、设置页、连接抽屉、横竖屏遥控抽屉、15s 分辨率确认条均无文字截断或溢出；
5. **浅色主题进入远程会话**：核验 `RemoteStagePage` 依然恒定纯黑画布 + 深炭黑悬浮抽屉与确认条，不会变成刺眼白框遮挡桌面。

---

## 3. 改动文件总览（Batch 1 · 仅限 `airdesk-android/`）

| 文件路径 | 类型 | 核心职责 |
| :--- | :--- | :--- |
| `airdesk-android/lib/theme/airdesk_theme.dart` | 新建 | `AirDeskColors` 双主题语义色盘、`buildAirDeskLightTheme/DarkTheme`、`BuildContext.adColors` 安全扩展 |
| `airdesk-android/lib/services/storage_service.dart` | 修改 | 新增 `getAppThemeMode` / `setAppThemeMode`（`system`/`light`/`dark`） |
| `airdesk-android/lib/main.dart` | 修改 | 接入双主题与 `ValueNotifier<ThemeMode>` 热切换 |
| `airdesk-android/lib/widgets/home/device_book_section.dart` | 重写 | 单层分组列表、整行直连、单 `⋯` 底部菜单、清爽人话状态 |
| `airdesk-android/lib/widgets/home/connect_new_host_sheet.dart` | 新建 | `+ 连接电脑` 底部抽屉（扫码 / 粘贴口令 / 手动局域网与公网中继 + 折叠高级网络） |
| `airdesk-android/lib/widgets/home/home_settings_sheet.dart` | 新建 | 二级「设置」页（主题外观 / 默认画质 / HEVC / Tailscale 与自定义私网 / 默认中继与 ICE / 电池优化 / 版本） |
| `airdesk-android/lib/pages/home_connect_page.dart` | 重构 | 去协议三 Tab，聚焦「我的电脑」+「附近在线」+ 单一 FAB `+ 连接电脑`，人话 Toast |
| `airdesk-android/lib/widgets/stage/stage_telemetry_hud.dart` | 重构 | 默认紧凑单行健康芯片 + 点击展开详细编解码指标 |
| `airdesk-android/lib/widgets/stage/stage_display_confirm_banner.dart` | 精修 | Neutral Obsidian 材质、48dp 按钮、`tabularFigures` 防抖动 |
| `airdesk-android/lib/widgets/stage/stage_secure_desktop_banner.dart` | 精修 | 统一 Neutral Obsidian 材质与人话文案 |
| `airdesk-android/lib/widgets/stage/stage_host_display_panel.dart` | 精修 | 去多层重边框、人话标题「电脑桌面大小」、消灭蚂蚁字、保留全部测试契约 |
| `airdesk-android/lib/widgets/stage/stage_overlays.dart` | 精修 | 右侧抽屉材质统一、顶部紧凑断开、操控 Tab 折叠「进阶操控与编码」 |
| `airdesk-android/lib/pages/remote_stage_page.dart` | 微调 | 强制深色 Theme 包裹画布与抽屉、接入交互式 `StageTelemetryHud` |
| `airdesk-android/test/widget_test.dart` | 修改 | 更新首页冒烟断言 + `themeMode` 持久化单测 |
| `airdesk-android/test/android_ui_redesign_test.dart` | 新建 | 对比度检查、设备簿交互、1.3× 大字体窄屏无溢出、HUD 展开切换单测 |
