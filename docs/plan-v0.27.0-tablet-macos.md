# AirDesk `v0.27.0`（P12：全平台拓展 — Android 平板大屏深度适配 + macOS Apple Silicon 双模式闭环）详细执行方案

> **前置基线**：`main` 分支 `8357879`（`v0.26.1`，5/5 AirDesk CI 全绿：巡航/音爆双模式隔离架构 + 初澜/哈基米 56° 无缝整圆立绘 + 巡航 GPU CAS / 静帧增强 / 双端硬编硬解智能 HEVC + 全档位甜点调优）。  
> **版本定位**：在不触碰底层原生编解码重写（留给 `v0.28.0` 音爆二期）的前提下，将 `v0.24.0–v0.26.1` 已打磨成熟的双模式体验，完整拓展到 **Android 平板大屏/折叠屏/外接键鼠生产力场景** 与 **macOS Apple Silicon（ProMotion 120Hz + VideoToolbox + Retina + 权限/输入闭环）**。  
> **适用平台**：Android Flutter 原生端（`airdesk-android`）+ Electron 33 桌面端（`airdesk-desktop-host`，覆盖 Windows 零回归与 macOS Apple Silicon 深度闭环）+ 协议与中继透传（`protocol/`、`airdesk-relay-server/`）。

---

## 0. 架构红线与不变量（必须死守的 8 条红线）

1. **手机端既有布局与 `v0.26.1` 双模式预设绝对零回归**：
   - `HomeConnectPage`、`HomeSettingsPage`、`RemoteStagePage` 在手机宽度（`useTwoPane == false`）下必须 100% 保持既有单栏结构与触控体验，`android_ui_redesign_test.dart`（360×640 + 1.3x 字体缩放）与 `phase_a1_test.dart`（5 档 `ScenePreset`）零回归；
   - Android `MachConfig` 平板默认档位（`60 Mbps`）**仅在用户尚未手动保存过自定义 `MachConfig`（`_kMachConfigJson == null`）且判定为平板时生效**，严禁覆盖老用户已保存配置，且仍严格服从本机硬解能力（`decoderCaps`）、中继硬顶（`relayMaxBitrateKbps`）及蜂窝/TURN 流量警卫。
2. **Windows 现有链路绝对零回归**：
   - 严禁破坏 `native/win-input-helper.cs`、`native/win-elevated-service.cs`、`electron/modules/native-helper.cjs` 的 Windows 紧凑指针协议与 Elevated Pipe、以及 Windows `titleBarOverlay`；
   - 严禁违背 Electron 33 Windows MF NVENC 硬编红线：所有巡航/音爆预设与轨道不得使用 `contentHint = 'motion'`；`engines/mach/` 核心策略继续保持物理隔离。
3. **协议契约扫描器红线（`protocol/verify-contracts.mjs`）**：
   - 新增的可选信令字段（`hostPlatform`）必须在 [protocol/airdesk-protocol.v2.json](file:///d:/GAME/desktop/protocol/airdesk-protocol.v2.json) 显式登记，并由 [airdesk-relay-server/server.mjs](file:///d:/GAME/desktop/airdesk-relay-server/server.mjs) 与 [airdesk-desktop-host/electron/modules/lan-server.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/lan-server.cjs) 严格白名单归一化（`'win32' | 'darwin' | 'linux'`），旧主机省略时透明兼容；
   - **严禁**在 `host.js`、`viewer.js`、`viewer-protocol.mjs`、`signaling-client.mjs`、`lan-server.cjs`、`server.mjs` 中编写非信令用途的 `type: '...'` 对象字面量，防止触发 `verify-contracts.mjs` 误报。
4. **跨端 UI 静态门禁红线（`protocol/lint-ui.mjs`）**：
   - 每个导入 `package:flutter/material.dart` 的 `.dart` 文件（含新建文件与新建测试文件），导入行上一行**必须**紧贴 `// ignore: deprecated_member_use`；
   - Android UI 文件严禁引入旧 Slate 冷蓝十六进制色值（`0xFF05070A` / `0xFF0F172A` / `0xFF101622` / `0xFF141D2B` / `0xFF1E293B` / `0xFF090E16` / `0xFF172554`），统一使用 `context.adColors`（Neutral Obsidian `#0D0E10` / Clean Paper `#F5F5F7`）；
   - 桌面端 `index.html` 按钮、卡片标题、Tab 与 Peek Handle 严禁出现 Emoji/Unicode 字符图标（`⚙ ⌨ 🔒 🌙 ↻ ▾ ▴ 🔥 ✨ 🚀`），统一使用内联 SVG。
5. **跨平台 `Cmd ↔ Ctrl` 映射防粘键铁律**：
   - 无论桌面 Viewer 还是 Android 端，在会话中途切换「`Cmd ↔ Ctrl` 映射模式」或触发巡航 ↔ 音爆 1 秒热切前，**必须先发送 `k:release_all`** 释放已按下修饰键，杜绝 `Meta` / `Control` 永久卡死。
6. **初澜像素立绘 Retina 2x 零模糊铁律**：
   - 桌面端 `#imgModeChulan` 保留 `.slash-portrait-pixel { image-rendering: crisp-edges; image-rendering: pixelated; }` 并补齐 SVG 原生属性 `image-rendering="pixelated"`；Android 端 `EngineModeSlashCircle` 保持 `FilterQuality.none`，平板放大直径（`248dp`）时严格复用 56° 过圆心几何与 `6dp` 中缝死区。
7. **真实平台边界与诚实验证红线（拒绝纸上谈兵）**：
   - **CI 可自动验证（`ubuntu-latest` + `windows-latest` + 新增 `macos-latest`）**：协议契约、UI Lint、Relay 烟测、Desktop 语法与单测、`win-input-helper.cs` 编译、`mac-input-helper.swift` 的 `swiftc -O` Apple Silicon 编译、Android `flutter analyze && flutter test`（含平板 1280×800 / 768×1024 / 420×800 分屏 Widget 测试）；
   - **仅真机 Apple Silicon / 真机 Android 平板可验证（必须在真机验收表留档，不可用模拟推断冒充通过）**：ProMotion 120Hz 实测帧率、VideoToolbox H.265 硬编硬解功耗与编码耗时、macOS Screen Recording / Accessibility 系统弹窗与权限生效、macOS 13+ ScreenCaptureKit 桌面音频回环、以及小米/三星/华为平板磁吸键盘 `Alt+Tab` 与 `Pointer Capture` 系统级拦截差异。
8. **严禁破坏 `mac-input-helper.swift` 左右修饰键区分**：
   - 修复现有 [mac-input-helper.swift](file:///d:/GAME/desktop/airdesk-desktop-host/native/mac-input-helper.swift#L124-L127) 将左右 `Shift/Alt/Control/Meta` 映射到同一 `CGKeyCode` 与单一扁平 `activeModifierFlags` 的缺陷，改为按独立左右键码集合实时派生 `CGEventFlags`。

---

## 1. 源码实查基线与关键缺口清单

| 领域 | 源码锚点 | 现状实查结论 | `v0.27.0` 精准补齐点 |
| :--- | :--- | :--- | :--- |
| **Android 响应式布局** | [home_connect_page.dart:1941-2121](file:///d:/GAME/desktop/airdesk-android/lib/pages/home_connect_page.dart#L1941-L2121)、[home_settings_sheet.dart:250-739](file:///d:/GAME/desktop/airdesk-android/lib/widgets/home/home_settings_sheet.dart#L250-L739) | 两页均为纯单栏 `ListView`，无断点判定；另 [home_settings_sheet.dart:727](file:///d:/GAME/desktop/airdesk-android/lib/widgets/home/home_settings_sheet.dart#L727) 关于版本号仍硬编码旧的 `v0.23.0` | 新建 `lib/services/tablet_layout.dart` 统一动态断点；两页宽屏切换双栏布局，顺手把关于版本号同步至 `v0.27.0` |
| **Android 斜线大圆** | [engine_mode_slash_circle.dart:58-62](file:///d:/GAME/desktop/airdesk-android/lib/widgets/home/engine_mode_slash_circle.dart#L58-L62) | 直径硬编码 `screenW < 360 ? 204.0 : 220.0` | 增加可选 `diameterOverride`（平板右栏中枢用 `248.0`），保持 56° + `6dp` 死区与既有单测 100% 兼容 |
| **Android 舞台抽屉与分屏** | [remote_stage_page.dart:1421-1429](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart#L1421-L1429)、[MainActivity.kt:584-606](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt#L584-L606)、[AndroidManifest.xml:21-30](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/AndroidManifest.xml#L21-L30) | 抽屉宽 `min(350, w*0.46)` 未对大屏做浮层边距/阴影/独立圆角优化；`enterFullscreenMode` 在分屏多窗口下仍强写 `requestedOrientation` 可能与系统分屏冲突 | 大屏（`width >= 720`）抽屉升级为右侧固定 `380dp` 独立浮层卡；`MainActivity.kt` 检测 `isInMultiWindowMode` 时跳过强锁方向与系统栏硬隐藏；显式声明 `android:resizeableActivity="true"` |
| **Android 外接键鼠 & 触控板** | [MainActivity.kt:1254-1461](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt#L1254-L1461)、[remote_stage_page.dart:149-162](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart#L149-L162)、[remote_stage_page.dart:749-783](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart#L749-L783) | ① 外接键盘按 `Esc` 在部分 OEM ROM 上发 `KEYCODE_BACK`，目前仅拦截鼠标 `KEYCODE_BACK` 会误触发返回；② Pointer Capture 漏掉横向滚轮 `AXIS_HSCROLL` 与 `SOURCE_MOUSE_RELATIVE` 触控板；③ 失焦时仅释放鼠标键未释放外接键盘键；④ 无 `Cmd ↔ Ctrl` 映射；⑤ 触控板增益未按平板大屏宽度自适应 | 补齐外接键盘 `KEYCODE_BACK→Escape` + 失焦自动释放修饰键；Pointer Capture 补齐 `AXIS_HSCROLL` 与 `AXIS_RELATIVE_X/Y` 兜底；增加跨平台 `Cmd ↔ Ctrl` 映射开关（`auto / off / swap`）；平板触控板按舞台宽度自适应比例 + 物理鼠标非捕获态跳过 430ms 长按计时 |
| **Android 平板音爆默认档** | [airdesk_models.dart:371-385](file:///d:/GAME/desktop/airdesk-android/lib/models/airdesk_models.dart#L371-L385)、[storage_service.dart:675-690](file:///d:/GAME/desktop/airdesk-android/lib/services/storage_service.dart#L675-L690) | 无论手机或平板，未保存过配置时一律默认 `40 Mbps / start 15M` | 新增 `MachConfig.defaultForDevice({ required bool isTablet })`（手机 `40M/15M/8M`，平板 `60M/20M/8M`），仅在无已保存自定义 JSON 时生效 |
| **macOS 标题栏与深浅主题** | [main.cjs:885-895](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L885-L895)、[main.cjs:1696-1719](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L1696-L1719)、[theme.css:543-550](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/theme.css#L543-L550) | `createWindow` 仅对 `win32` 设 `titleBarStyle: 'hidden'`；`darwin` 用默认灰标题栏且未同步 `nativeTheme.themeSource`；`.sidebar-brand` 未为 macOS 红绿灯留顶距 | `darwin` 启用 `titleBarStyle: 'hiddenInset'` + `trafficLightPosition: { x: 14, y: 12 }`；`set-titlebar-theme` 同步 `nativeTheme.themeSource`；渲染层打标 `body[data-platform="darwin"]` 给 `.sidebar-brand` 留 `padding-top: 38px` 避让红绿灯 |
| **macOS 权限检测与引导** | [main.cjs:1-16, 1105-1133](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L1105-L1133)、[native-helper.cjs:337-345](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/native-helper.cjs#L337-L345) | 未引入 `systemPreferences`；无屏幕录制/辅助功能权限状态自检与一键跳系统设置；授权后需重启整个应用才会重新生效 | `main.cjs` 接入 `systemPreferences.getMediaAccessStatus('screen')` 与 `isTrustedAccessibilityClient(false)`，新增 `airdesk:get-mac-permissions` / `airdesk:open-mac-privacy-settings` / `airdesk:restart-input-helper`；Host 首页在 `darwin` 缺权限时渲染极简权限引导卡 |
| **macOS ProMotion 120Hz & VideoToolbox & SCK 音频** | [main.cjs:115-131, 1349-1373](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L1349-L1373)、[media-capture.mjs:123-174, 200-246](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/media-capture.mjs#L123-L174)、[host.js:196-207, 636](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L196-L207) | `displayFrequency`（120Hz）与 `getEffectiveCaptureMaxFps` 已打通；但 macOS 下 `chromeMediaSource: 'desktop'` 音频采集必报错且无 SCK 回环适配，且 VideoToolbox HEVC 探测缺少 macOS 专项遥测标记与诊断 | 在 `main.cjs` 针对 macOS 13+ 注册 `setDisplayMediaRequestHandler` 尝试 ScreenCaptureKit 桌面音频回环（不支持/无权限时优雅降级纯画面并给明确提示，不再报生硬异常）；补齐 macOS ProMotion 刷新率变更事件广播与热切刷新；保留现有 `PlatformHEVCEncoderSupport` + `WebRtcAllowH265Send/Receive` |
| **macOS 原生输入 & 跨平台快捷键** | [mac-input-helper.swift:124-232](file:///d:/GAME/desktop/airdesk-desktop-host/native/mac-input-helper.swift#L124-L232)、[input-router.cjs:194-212](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/input-router.cjs#L194-L212)、[viewer.js:3828-3844](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L3828-L3844) | 左右修饰键冲突；`m:rel` 未填 `mouseEventDeltaX/Y` 且未夹紧屏幕联合边界；`native-helper.cjs` 未对 mac 预编译二进制做 mtime 鲜度校验；缺少 `Cmd ↔ Ctrl` 跨平台映射开关；引擎 1s 热切未主动 `releaseAllInputs` | 修复 `mac-input-helper.swift` 独立左右修饰键码 + `CGDisplayBounds` 边界夹紧 + raw delta 字段 + `sys:check_permission`；双端控制端新增 `Cmd ↔ Ctrl` 映射（默认 `auto`：根据 `hostPlatform` 自动判定，支持 `关闭 / 强制互换`）；`host.js` 切换引擎前主动释放键鼠 |
| **CI & `.dmg` 打包** | [.github/workflows/ci.yml](file:///d:/GAME/desktop/.github/workflows/ci.yml)、[.github/workflows/release.yml:38-43](file:///d:/GAME/desktop/.github/workflows/release.yml#L38-L43)、[package.json:22-23, 67-75](file:///d:/GAME/desktop/airdesk-desktop-host/package.json#L67-L75) | `ci.yml` 仅跑 `windows-latest`，每次 PR 不会验证 `swiftc` 编译 `mac-input-helper.swift`；`package.json` `mac` 缺少 `hardenedRuntime: false` / 明确 `arch: ["arm64"]` 与 `NSAudioCaptureUsageDescription` 说明 | `ci.yml` 新增 `desktop-mac-check`（`macos-latest` 跑 `npm test` + `npm run prebuild:mac` + `file native/airdesk-mac-helper` 校验 arm64 Mach-O）；完善 `package.json` `build.mac` 配置与 `chmod +x` 护栏 |

---

## 2. 模块一｜Android 平板大屏与外设深度适配设计

### 2.1 响应式断点引擎（`airdesk-android/lib/services/tablet_layout.dart`）
避免仅凭 `shortestSide >= 600` 或 `Orientation.landscape` 硬编码假定，统一抽象纯函数模型，全面兼容**平板横屏、平板竖屏、折叠屏展开、50/50 分屏多窗口（Multi-Window）**：

```dart
enum AirDeskWindowClass { compact, medium, expanded }

class AirDeskLayoutMetrics {
  final Size size;
  final AirDeskWindowClass windowClass;
  final bool isTabletDevice;       // size.shortestSide >= 600
  final bool useTwoPane;           // size.width >= 720 && size.shortestSide >= 520
  final bool isSplitScreenNarrow;  // size.width < 600 && size.height > 600
  final double leftPaneWidth;      // clamp(width * 0.42, 340, 440)
  final double settingsNavWidth;   // clamp(width * 0.32, 268, 320)
  final double slashCircleDiameter;// expanded: 248, compact <360: 204, else: 220
  final double stageDrawerWidth;   // width >= 720 ? min(388, width * 0.42) : (width < 520 ? min(340, width * 0.84) : min(350, width * 0.46))
  final bool stageDrawerFloating;  // width >= 720 (右侧固定浮层卡，不铺满高度/全屏)
  final double touchpadGainScale;  // 大屏触控板比例自适应: clamp(width / 800, 0.9, 1.45)

  static AirDeskLayoutMetrics fromSize(Size size);
}
```

- **动态折叠/分屏保障**：平板全屏（如 1280×800 / 1100×720 / 768×1024）进入 `useTwoPane = true`；一旦用户拖入 50/50 竖向分屏（如 420×800）或画中画，立刻平滑退回单栏布局，杜绝任何 `RenderFlex overflow`。

### 2.2 `HomeConnectPage` 与 `HomeSettingsPage` 平板双栏布局
1. **`HomeConnectPage`（[home_connect_page.dart](file:///d:/GAME/desktop/airdesk-android/lib/pages/home_connect_page.dart)）**：
   - `useTwoPane == false`：100% 保持原单栏 `ListView`；
   - `useTwoPane == true`：拆分为 `Row` 双栏（中间 1dp `c.divider` 竖线隔离）：
     - **左栏（`leftPaneWidth`，可下拉刷新）**：状态 Banner、电池优化 Banner、`DeviceBookSection`、局域网附近电脑、最近连接；
     - **右栏（`Expanded`，独立滚动居中 `maxWidth: 520`）**：**平板中枢台（Command Deck）**——顶部直接展示 `248dp` 放大版 `EngineModeSlashCircle`（初澜像素保持 `FilterQuality.none`、哈基米高清），下方联动展示当前引擎核心参数摘要卡片（巡航显示当前预设 + CAS 锐化 + 智能 HEVC 状态；音爆显示 `1:1 原生 · fps · Mbps · 本机硬解` + 一键调参），底部提供「连接新电脑 / 扫码连接 / 全部设置」快捷按钮；深浅双主题（Neutral Obsidian / Clean Paper）均使用 `context.adColors` token。
2. **`HomeSettingsPage`（[home_settings_sheet.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/home/home_settings_sheet.dart)）**：
   - `useTwoPane == false`：保持原单栏 `ListView`；
   - `useTwoPane == true`：
     - **左导航栏（`settingsNavWidth`）**：顶部常驻紧凑版 `EngineModeSlashCircle`（`208dp`），下方 4 项分类导航（`引擎与画质`、`外设与交互`、`异地与网络`、`运行与关于`）；
     - **右详情区（`Expanded`，`ConstrainedBox(maxWidth: 680)`）**：展示当前选中分类的分组卡片，新增「外接键盘 `Cmd ↔ Ctrl` 映射（自动 / 关闭 / 强制互换）」设置项；「关于 AirDesk」版本号从遗留 `v0.23.0` 更新为 `v0.27.0`。

### 2.3 远控舞台大屏抽屉 & 物理外设深化
1. **右侧固定宽度浮层抽屉（[remote_stage_page.dart:1421-1429](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart#L1421-L1429) & [stage_overlays.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/stage/stage_overlays.dart)）**：
   - 当 `layout.stageDrawerFloating == true`（`width >= 720dp`）：抽屉变为右侧固定 `388dp` 浮层面板（`right: 16, top: 16, bottom: 16`，最大高度不超过 `min(stageHeight - 32, 680)`，居中或靠右上悬浮），带独立圆角 `18dp`、细描边与柔和阴影，不遮挡左侧主画面，且顶部 Tab 支持外接键盘快速切页与点左侧空白区域点击收起。
2. **物理蓝牙/磁吸键盘组合键透传加固（[MainActivity.kt:1254-1283](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt#L1254-L1283) + [remote_stage_page.dart:149-162](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart#L149-L162)）**：
   - **外接键盘判定升级**：`isExternalKeyboard` 识别 `(source & SOURCE_KEYBOARD) != 0 && deviceId > 0 && device?.isVirtual == false`；
   - **`Esc` / `Back` 防误退**：当 `isExternalKeyboard` 发送 `KEYCODE_BACK`（小米/三星/华为多款磁吸键盘将物理 `Esc` 映射为 `KEYCODE_BACK`）时，转换为 WebCode `"Escape"` 透传远端并直接消费事件（`return true`），不再触发 Android 系统返回；
   - **`Tab` / `Alt+Tab` / 方向键 / 功能键 F1–F12 / `Meta`**：在 `MainActivity.dispatchKeyEvent` 阶段优先截获并直接走 `eventSink` 发送 `k:down` / `k:up`，避免被 Flutter `FocusManager` 吃掉作为控件焦点切换；同时记录 `activeExternalKeyCodes: MutableSet<String>`，在 `onWindowFocusChanged(false)` 或退出串流时自动补发 `k:up`；
   - **OEM 系统级 `Alt+Tab` 诚实兜底**：Android 12–15 部分 OEM ROM 会在 SystemUI 拦截 `Alt+Tab` 不下发给 Activity，因此在 `StageShortcutBar` 与舞台快捷工具栏中保留一键 `Alt+Tab` / `Win` / `Cmd+Space` 按钮作为硬兜底。
   - **跨平台 `Cmd ↔ Ctrl` 映射器（新建纯 Dart 工具 `lib/services/keyboard_remap.dart`）**：
     ```dart
     enum KeyRemapMode { auto, off, swapCmdCtrl }
     String remapWebKeyCode(
       String code, {
       required KeyRemapMode mode,
       required String remoteHostPlatform, // 'win32' | 'darwin' | 'linux' | ''
     });
     ```
     - `auto` 规则：Android 端连接 `darwin`（macOS Host）时，自动将物理键盘 `ControlLeft/Right ↔ MetaLeft/Right` 互换（让习惯 Windows/Android 键盘的 `Ctrl+C/V/A/Z/W` 自然变为 macOS 的 `Cmd+C/V/A/Z/W`）；连接 `win32`/`linux` 时保持 1:1 透传；用户可在设置页与舞台抽屉手动切 `关闭` 或 `强制互换`（切换瞬间调用 `k:release_all` 防粘键）。
3. **外接鼠标 `Pointer Capture` 与触控板比例（[MainActivity.kt:1329-1398](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt#L1329-L1398) + [remote_stage_page.dart:749-783](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart#L749-L783)）**：
   - `handleCapturedPointerEvent` 补齐：
     - 横向滚轮 `MotionEvent.AXIS_HSCROLL`（与 `AXIS_VSCROLL` 合并发送 `m:whl` `{ dx, dy }`，且 `remote_stage_page.dart:159` 同步透传 `dx`）；
     - 兼容 Android 14+ 蓝牙触控板 `SOURCE_MOUSE_RELATIVE`（若 `AXIS_X/Y == 0` 则回退读取 `AXIS_RELATIVE_X` / `AXIS_RELATIVE_Y`）；
     - 补齐鼠标前进侧键 `MotionEvent.BUTTON_FORWARD → x2`；
   - 非 Pointer Capture 模式下，[remote_stage_page.dart](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart#L728-L747) 检测到 `ev.kind == PointerDeviceKind.mouse` 时跳过 430ms 触屏长按右键计时器（直接响应原生右键），触控板模式按 `layout.touchpadGainScale` 平滑校正大屏移动比例；
   - `MainActivity.kt:584` `applyStreamOrientation` 增加 `if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInMultiWindowMode) return`，防止分屏平板强锁横竖屏报错或闪退。
4. **平板音爆默认上限策略（[airdesk_models.dart:371-410](file:///d:/GAME/desktop/airdesk-android/lib/models/airdesk_models.dart#L371-L410) + [storage_service.dart:675-695](file:///d:/GAME/desktop/airdesk-android/lib/services/storage_service.dart#L675-L695)）**：
   - `MachConfig.defaultForDevice({ required bool isTablet })`：平板返回 `MachConfig(targetFps: 60, maxBitrateKbps: 60000, startBitrateKbps: 20000, minBitrateKbps: 8000)`，手机保持 `40000 / 15000 / 8000`；
   - `StorageService.getMachConfig({ bool isTablet = false })`：仅当 `prefs.getString(_kMachConfigJson)` 为空时按 `isTablet` 返回对应默认值，一旦用户保存过配置永远尊重用户选择；连接时 `MachStreamEngine.resolveEffectiveCaps` 仍按 `min(cfg, decoderCaps.maxBitrateKbps, relayMaxBitrateKbps)` 严控上限并触发蜂窝/TURN 流量警卫。

---

## 3. 模块二｜macOS（Apple Silicon）双模式与 ProMotion 120Hz 闭环设计

### 3.1 ProMotion 120Hz 与 ScreenCaptureKit / VideoToolbox 链路补齐
1. **ProMotion 120Hz 刷新率探测与热变更同步**：
   - 已有链路：`main.cjs:1367` 与 `input-router.cjs:91` 已读取 `display.displayFrequency`，`main.cjs:1026` 已监听 `display-metrics-changed`，`host.js:636` 已将 `getEffectiveCaptureMaxFps` 接入 `media-capture.mjs`；
   - 补齐缺口：
     - `host.js` 收到 `airdesk:displays-changed` 时，同步刷新 `displaysMeta` / `screenSources` 的 `refreshRateHz`；若当前处于音爆模式且 `hostDisplayFrequency` 发生变化（如 MacBook 插拔外接 144Hz 屏或切低电量 60Hz），主动更新主界面音爆 Hz 角标并通过既有 `displays:list` 通知客户端；
     - `media-capture.mjs:224-230` 保持 Retina 2x 物理分辨率计算（如 14" MacBook Pro `1512×982 @ 2x → 3024×1964`）并确保宽高向下取偶数（防 VideoToolbox NV12 奇数行报错）；
2. **Apple VideoToolbox（H.264 / HEVC）与 macOS 桌面音频**：
   - **编码器开关**：[main.cjs:115-131](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L115-L131) 已开启 `PlatformHEVCDecoderSupport,PlatformHEVCEncoderSupport,WebRtcAllowH265Send,WebRtcAllowH265Receive` 与 `WebRTC-Video-H26xPacketBuffer/Enabled/`，[codec-capability-probe.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/engines/cruise/codec-capability-probe.mjs) 在 Apple Silicon 上通过 `RTCRtpSender.getCapabilities('video')` + `mediaCapabilities.encodingInfo` 精确判定 VideoToolbox 真硬编，不支持或单帧编码 `> 28ms` 连续 6s 时透明回退 H.264；
   - **macOS 13+ ScreenCaptureKit 桌面音频回环适配（[main.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs) + [media-capture.mjs:123-174](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/media-capture.mjs#L123-L174)）**：
     - 在 `main.cjs` 仅当 `process.platform === 'darwin'` 时通过 `session.defaultSession.setDisplayMediaRequestHandler` 拦截 `getDisplayMedia`，回调 `callback({ video: targetScreen, audio: 'loopback' })`（由 IPC `airdesk:set-active-display` 锁定当前选定屏幕源，不弹系统丑陋选择器）；
     - `media-capture.mjs` 的 `ensureDesktopAudioTrack()` 在 `platform === 'darwin'` 时优先走 `navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })`（取音轨后立刻停掉冗余视频轨），若系统低于 macOS 13 或未授权则静默降级为纯画面并提示安装 BlackHole / 升级 macOS 13+，不再出现 Windows 专属 `chromeMediaSource: 'desktop'` 音频报错。

### 3.2 `mac-input-helper.swift` 与 `input-router.cjs` 加固（Retina HiDPI + 热切 + `Cmd ↔ Ctrl`）
1. **修复 [mac-input-helper.swift](file:///d:/GAME/desktop/airdesk-desktop-host/native/mac-input-helper.swift) 4 处真实缺陷**：
   - **独立左右修饰键码 & 动态派生 `CGEventFlags`**：
     - `MetaLeft = 55`, `MetaRight = 54`；`ShiftLeft = 56`, `ShiftRight = 60`；`AltLeft = 58`, `AltRight = 61`；`ControlLeft = 59`, `ControlRight = 62`；
     - 新增 `computeModifierFlags(from activeKeyCodes: Set<CGKeyCode>) -> CGEventFlags`，彻底消除「同时按左右 Shift 松开一个导致全部 Shift 失效」的 Bug；
   - **`m:rel` 联合显示边界夹紧 + raw delta 字段**：
     - 辅助函数 `clampToActiveDisplays(_ pt: CGPoint) -> CGPoint` 遍历 `CGGetActiveDisplayList` + `CGDisplayBounds`，把相对移动后的坐标夹紧在最近显示器矩形内；同时设置 `evt.setIntegerValueField(.mouseEventDeltaX, value: Int64(dx.rounded()))` 与 `.mouseEventDeltaY`，让 macOS 全屏应用/游戏也能正确读取相对位移；
   - **`m:abs` Retina 逻辑点位校验**：保留现有 `input-router.cjs:207` 直接传 Electron DIP 坐标（不乘 `scaleFactor`），补充对负坐标多屏（副屏在主屏左/上方）的单测断言；
   - **热检权限命令 `sys:check_permission`**：收到后重新调用 `AXIsProcessTrusted()` 并回传 `{"event":"permission_status","accessibility":true/false}`，用户授权后点击「重新检测」即可生效无需重启主应用。
2. **1 秒热切防粘键（[host.js:2615](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L2615)）**：
   - `session:engine_switch` 销毁旧 `PeerConnection` 前显式调用 `window.airdeskAPI.injectInput({ t: 'k:release_all', reason: 'engine_switch' })`（或主进程 `set-session-active` 触发），确保巡航 ↔ 音爆 1 秒热切下 macOS/Windows 均零粘键。
3. **跨平台 `Cmd ↔ Ctrl` 快捷键映射模块（桌面端新建 `renderer/modules/key-remap.mjs`）**：
   - 导出纯函数：
     ```js
     export const KEY_REMAP_MODES = Object.freeze({ AUTO: 'auto', OFF: 'off', SWAP: 'swap_cmd_ctrl' });
     export function shouldSwapCmdCtrl({ mode = 'auto', clientPlatform = '', hostPlatform = '' } = {});
     export function remapKeyCode(code, { swapCmdCtrl = false } = {});
     ```
   - `auto` 逻辑：`(clientPlatform === 'darwin') !== (hostPlatform === 'darwin')` 且 `hostPlatform` 非空时自动互换 `ControlLeft ↔ MetaLeft`、`ControlRight ↔ MetaRight`；同系统直通 1:1；
   - 接入 [viewer.js:3828-3844, 4155-4161](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L3828-L3844) 与 HUD 菜单新增 `#vHudKeyRemapSelect`（`自动跨平台 / 关闭 / 强制互换 Cmd↔Ctrl`），切换瞬间调用 `sendReliable({ t: 'k:release_all', reason: 'key_remap_changed' })`。

### 3.3 macOS 系统融合标题栏、权限引导、Retina 立绘与 `.dmg` 打包
1. **系统融合标题栏（[main.cjs:878-905, 1696-1719](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs#L878-L905) + [theme.css](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/theme.css) + [host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js)）**：
   - `main.cjs`：`process.platform === 'darwin'` 时给 `mainWindow` 传 `{ titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 12 } }`，并在 `airdesk:set-titlebar-theme` 中设置 `nativeTheme.themeSource = normalized`（同步系统亮暗外观与窗口阴影）；
   - `host.js` 初始化拿到 `systemInfo.platform` 后写入 `document.body.dataset.platform = systemInfo.platform`；
   - `theme.css` 增加 `body[data-platform="darwin"] .sidebar-brand { padding-top: 38px; }` 与 `body[data-platform="darwin"] .page-header { padding-top: 10px; -webkit-app-region: drag; }`，让红绿灯自然落在左侧栏顶部留白内，不压盖 Logo 与版本徽章。
2. **macOS 权限引导卡（屏幕录制 + 辅助功能）**：
   - `main.cjs` 新增 3 个受 `validateIpcSender(event, 'host')` 保护的 IPC：
     - `airdesk:get-mac-permissions` → 返回 `{ supported: platform === 'darwin', screen: systemPreferences.getMediaAccessStatus('screen'), accessibility: systemPreferences.isTrustedAccessibilityClient(false) }`；
     - `airdesk:open-mac-privacy-settings(pane)` → 白名单 `'screen' | 'accessibility'` 映射 `shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture' | 'Privacy_Accessibility')`；
     - `airdesk:restart-input-helper` → 安全重启 `mac-input-helper` 并重检 `AXIsProcessTrusted()`；
   - `index.html` + `host.js`：在 `overview` 顶部新增 `#macPermissionCard`（默认 `hidden`，仅 `platform === 'darwin'` 且任一权限未授权时展示，含两项状态徽章 +「打开系统设置」+「重新检测」，零 Emoji 全 SVG 图标）。
3. **Retina 2x 斜线大圆像素护栏**：
   - `index.html` `#imgModeChulan` 增补 `image-rendering="pixelated"` 属性，确保 macOS Retina 2x SVG 合成层仍采用最近邻放大。
4. **`native-helper.cjs`、`package.json` 与 CI/Release 闭环**：
   - `native-helper.cjs:337-345`：对 `airdesk-mac-helper` 启动前做 `isPrebuiltExeFresh(prebuiltMac, swiftFile)` 检查（开发态改了 `.swift` 自动走 `swift` 或重编译），打包态若缺执行位先 `fs.chmodSync(prebuiltMac, 0o755)`；
   - `package.json:67-75`：`build.mac` 增补 `extendInfo.NSAudioCaptureUsageDescription`（SCK 桌面音频回环说明）及明确 `"target": [{ "target": "dmg", "arch": ["arm64"] }]`；
   - `.github/workflows/ci.yml` 新增第 5 个 Job `desktop-mac-check`（`runs-on: macos-latest`：`npm ci` + relay deps + `npm test` + `npm run prebuild:mac` + `test -x native/airdesk-mac-helper`），让每次推送都自动守护 Swift 编译！

---

## 4. 分批实施蓝图（Batch 0 → Batch 1 → Batch 2 → Batch 3）

### Batch 0｜协议可选字段扩展（`hostPlatform`）与跨端契约校验

#### 精确改动文件列表（5 个）
1. [protocol/airdesk-protocol.v2.json](file:///d:/GAME/desktop/protocol/airdesk-protocol.v2.json)：在 `host:create`、`host:approval_decision`、`client:approved`、`session:engine_ready`、`host:token_verified`、`host:password_verified` 的 `optionalFields` 新增 `"hostPlatform"`。
2. [airdesk-relay-server/server.mjs](file:///d:/GAME/desktop/airdesk-relay-server/server.mjs)：新增 `normalizeHostPlatform(raw)`（仅允许 `'win32' | 'darwin' | 'linux'`），在房间注册与审批/令牌/密码/引擎就绪转发路径透传 `hostPlatform`。
3. [airdesk-desktop-host/electron/modules/lan-server.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/lan-server.cjs)：同步 `normalizeHostPlatform(raw)` 并在局域网审批/令牌/引擎就绪转发透传 `hostPlatform`。
4. [airdesk-desktop-host/renderer/host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js)：在 `host:create`、`host:approval_decision`、`host:token_verified`、`host:password_verified`、`session:engine_ready` 附带 `hostPlatform: cachedHostPlatform`（取自 `systemInfo.platform`）。
5. [airdesk-relay-server/test/smoke.mjs](file:///d:/GAME/desktop/airdesk-relay-server/test/smoke.mjs)：新增 **Check 20**（验证 `hostPlatform: 'darwin'` 透传、非法值过滤、以及旧主机省略时零回归）。

#### Batch 0 验收门禁命令（PowerShell 5.1）
```powershell
node protocol/verify-contracts.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node airdesk-relay-server/test/smoke.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node airdesk-desktop-host/test/run-tests.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

---

### Batch 1｜macOS（Apple Silicon）双模式、输入、标题栏与 CI 闭环

#### 精确新建/改动文件列表（11 个）
1. **新建** `airdesk-desktop-host/renderer/modules/key-remap.mjs`（`KEY_REMAP_MODES`、`shouldSwapCmdCtrl`、`remapKeyCode`）。
2. [airdesk-desktop-host/native/mac-input-helper.swift](file:///d:/GAME/desktop/airdesk-desktop-host/native/mac-input-helper.swift)：独立左右修饰键码 + 动态派生 `CGEventFlags` + `m:rel` 显示边界夹紧与 `mouseEventDeltaX/Y` + `sys:check_permission`。
3. [airdesk-desktop-host/electron/modules/native-helper.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/native-helper.cjs)：`airdesk-mac-helper` 鲜度/执行位校验、透传 `permission_status` 事件、提供 `restartHelper()`。
4. [airdesk-desktop-host/electron/main.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/main.cjs)：导入 `systemPreferences` / `nativeTheme`；`darwin` `hiddenInset` 融合标题栏 + `nativeTheme.themeSource`；macOS 权限检测/系统设置跳转/Helper 重启 IPC；macOS 13+ ScreenCaptureKit `setDisplayMediaRequestHandler` 桌面音频回环；`get-system-info` 附带 `macPermissions`。
5. [airdesk-desktop-host/electron/preload.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/preload.cjs)：暴露 `getMacPermissions`、`openMacPrivacySettings`、`restartInputHelper`、`onMacPermissionStatus`。
6. [airdesk-desktop-host/renderer/modules/media-capture.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/media-capture.mjs)：`ensureDesktopAudioTrack` 适配 macOS SCK 音频回环与无音频优雅降级；`native` 采集宽高偶数对齐护栏。
7. [airdesk-desktop-host/renderer/host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js)：写入 `body.dataset.platform`；macOS 权限引导卡渲染与刷新；`session:engine_switch` 切换前 `k:release_all`；`displays-changed` 同步刷新 `refreshRateHz`。
8. [airdesk-desktop-host/renderer/viewer.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js)：解析 `client:approved` / `session:engine_ready` 的 `hostPlatform`；接入 `key-remap.mjs` 与 `#vHudKeyRemapSelect`（切换时自动 `k:release_all`）。
9. [airdesk-desktop-host/renderer/index.html](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html) & [airdesk-desktop-host/renderer/theme.css](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/theme.css)：新增 `#macPermissionCard`、`#vHudKeyRemapSelect`、`#imgModeChulan` 增补 `image-rendering="pixelated"`、`body[data-platform="darwin"]` 红绿灯顶距避让。
10. [airdesk-desktop-host/package.json](file:///d:/GAME/desktop/airdesk-desktop-host/package.json) & [.github/workflows/ci.yml](file:///d:/GAME/desktop/.github/workflows/ci.yml)：完善 `build.mac`（arm64 `.dmg` + `NSAudioCaptureUsageDescription`）；`ci.yml` 新增 `desktop-mac-check`（`macos-latest` 跑 `npm test` + `npm run prebuild:mac`）。
11. [airdesk-desktop-host/test/run-tests.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/test/run-tests.mjs)：新增 `runV027TabletAndMacOsTests()`（测试 `key-remap.mjs` 全组合矩阵、`input-router.cjs` macOS 负坐标多屏 DIP 映射、`media-capture.mjs` Retina 3024×1964 偶数边界、以及 `mac-input-helper.swift` / `main.cjs` / `theme.css` 源码静态契约）。

#### Batch 1 验收门禁命令（PowerShell 5.1）
```powershell
node protocol/verify-contracts.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node protocol/lint-ui.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node airdesk-desktop-host/test/run-tests.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node airdesk-relay-server/test/smoke.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

---

### Batch 2｜Android 平板大屏双栏、分屏、外设增强与音爆默认策略

#### 精确新建/改动文件列表（13 个）
1. **新建** `airdesk-android/lib/services/tablet_layout.dart`（`AirDeskWindowClass`、`AirDeskLayoutMetrics.fromSize`）。
2. **新建** `airdesk-android/lib/services/keyboard_remap.dart`（`KeyRemapMode`、`remapWebKeyCode`）。
3. [airdesk-android/lib/models/airdesk_models.dart](file:///d:/GAME/desktop/airdesk-android/lib/models/airdesk_models.dart)：`MachConfig.defaultForDevice({ required bool isTablet })`（平板 60M / 手机 40M）；保持 `const MachConfig()` 40M 默认构造函数零破坏。
4. [airdesk-android/lib/services/storage_service.dart](file:///d:/GAME/desktop/airdesk-android/lib/services/storage_service.dart)：`getMachConfig({ bool isTablet = false })`、`getKeyRemapMode()` / `setKeyRemapMode()`。
5. [airdesk-android/lib/services/webrtc_session_service.dart](file:///d:/GAME/desktop/airdesk-android/lib/services/webrtc_session_service.dart)：解析并暴露 `remoteHostPlatform`（来自 `client:approved` / `session:engine_ready`）；在未自定义配置时按平板标记解析 `MachConfig`；`sendPointerFast` `m:whl` 支持 `dx` 与 `dy`。
6. [airdesk-android/lib/widgets/home/engine_mode_slash_circle.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/home/engine_mode_slash_circle.dart)：新增可选 `double? diameterOverride`，保留 `56°` + `6dp` 死区与 `FilterQuality.none`。
7. [airdesk-android/lib/pages/home_connect_page.dart](file:///d:/GAME/desktop/airdesk-android/lib/pages/home_connect_page.dart)：接入 `AirDeskLayoutMetrics`，宽屏渲染「左设备簿 + 右 248dp 斜线大圆中枢台」双栏布局；窄屏/分屏保持原单栏零回归；初始化时按 `shortestSide >= 600` 加载平板默认 `MachConfig`。
8. [airdesk-android/lib/widgets/home/home_settings_sheet.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/home/home_settings_sheet.dart)：宽屏切换为 Master-Detail 双栏设置页；新增「外接键盘 `Cmd ↔ Ctrl` 映射」选项；「关于 AirDesk」版本号更新为 `v0.27.0`。
9. [airdesk-android/lib/pages/remote_stage_page.dart](file:///d:/GAME/desktop/airdesk-android/lib/pages/remote_stage_page.dart) & [airdesk-android/lib/widgets/stage/stage_overlays.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/stage/stage_overlays.dart)：大屏抽屉升级为右侧 `388dp` 固定浮层卡；外接键盘事件经 `remapWebKeyCode` 处理（切换时 `k:release_all`）；触控板增益接入 `layout.touchpadGainScale`；鼠标事件跳过 430ms 长按计时；横向滚轮 `dx` 透传；抽屉内增加 `Cmd ↔ Ctrl` 快捷切换。
10. [airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt) & [AndroidManifest.xml](file:///d:/GAME/desktop/airdesk-android/android/app/src/main/AndroidManifest.xml)：外接键盘 `KEYCODE_BACK → Escape` 拦截与失焦自动释放修饰键；Pointer Capture 补齐 `AXIS_HSCROLL`、`AXIS_RELATIVE_X/Y` 与 `BUTTON_FORWARD → x2`；`isInMultiWindowMode` 分屏方向保护；Manifest 显式 `android:resizeableActivity="true"`。
11. **新建** `airdesk-android/test/v027_tablet_macos_test.dart`（严格遵循 `// ignore: deprecated_member_use` 护栏），覆盖：
    - `AirDeskLayoutMetrics` 断点矩阵（手机 360×640、折叠分屏 420×800、竖屏平板 768×1024、横屏平板 1280×800）；
    - `HomeConnectPage` 与 `HomeSettingsPage` 在 `1280×800` 双栏 & `420×800` 分屏 & 深浅双主题无溢出渲染；
    - `EngineModeSlashCircle` 在 `diameterOverride: 248` 下 56° 热区与 6dp 死区单测；
    - `KeyRemapMode`（`auto` 连 macOS/Windows、`off`、`swapCmdCtrl`）全量单测；
    - `MachConfig.defaultForDevice(isTablet: true/false)` 与 `StorageService` 不覆写已保存配置单测。

#### 既有需确认/保护的单测锚点
- [airdesk-android/test/android_ui_redesign_test.dart:140-174](file:///d:/GAME/desktop/airdesk-android/test/android_ui_redesign_test.dart#L140-L174)：`360×640` + `1.3x` 字体无溢出（必须保持零改动通过）；
- [airdesk-android/test/dual_mode_engine_test.dart:206-240](file:///d:/GAME/desktop/airdesk-android/test/dual_mode_engine_test.dart#L206-L240)：`EngineModeSlashCircle.hitTestSector` 192/220 几何断言（必须保持零改动通过）；
- [airdesk-android/test/phase_a1_test.dart:12-36](file:///d:/GAME/desktop/airdesk-android/test/phase_a1_test.dart#L12-L36)：`ScenePreset` 5 档与 `v0.26.1` 甜点断言（必须保持零改动通过）。

---

### Batch 3｜三端版本号对齐 `v0.27.0`、文档更新与 6/6 CI 收口

#### 精确改动文件列表（6 个）
1. [airdesk-desktop-host/package.json](file:///d:/GAME/desktop/airdesk-desktop-host/package.json#L3)：`"version": "0.27.0"`
2. [airdesk-desktop-host/renderer/index.html](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L74)：`<span id="appVersionBadge" class="badge-ver">v0.27.0</span>`
3. [airdesk-android/pubspec.yaml](file:///d:/GAME/desktop/airdesk-android/pubspec.yaml#L7)：`version: 0.27.0+2700`
4. [airdesk-android/lib/widgets/home/home_settings_sheet.dart](file:///d:/GAME/desktop/airdesk-android/lib/widgets/home/home_settings_sheet.dart#L727)：关于版本号 `v0.27.0`
5. [CHANGELOG.md](file:///d:/GAME/desktop/CHANGELOG.md)：新增 `## [v0.27.0]` 完整变更记录
6. [README.md](file:///d:/GAME/desktop/README.md) & [README.zh-CN.md](file:///d:/GAME/desktop/README.zh-CN.md)：同步 Android 平板大屏/外设与 macOS Apple Silicon 双模式特性说明与权限指引

#### 全量自动化门禁命令（PowerShell 5.1 + 远程/CI）
```powershell
node protocol/verify-contracts.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node protocol/lint-ui.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node airdesk-desktop-host/test/run-tests.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node airdesk-relay-server/test/smoke.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```
> 另由 `desk-ts` / GitHub Actions `AirDesk CI` 执行第 5、6 项：
> - `android-check`（`ubuntu-latest`）：`flutter pub get && flutter analyze && flutter test`
> - `desktop-mac-check`（`macos-latest`）：`npm test && npm run prebuild:mac`（实编 Apple Silicon `airdesk-mac-helper`）

---

## 5. CI 与真机验收矩阵（诚实划分验证边界）

| # | 验收项 | 验证载体 | 通过标准 |
| :---: | :--- | :---: | :--- |
| 1 | 协议契约、UI Lint、Relay 20 项烟测、Desktop 单测、Win Helper 编译 | **CI（ubuntu + windows）** | 全绿退出码 `0`；`hostPlatform` 透传与旧端省略兼容 |
| 2 | Android `flutter analyze` + 全量单测（含 `v027_tablet_macos_test.dart`） | **CI（ubuntu）** | 0 warning / 0 error；1280×800 双栏、768×1024、420×800 分屏与 360×640 手机全绿 |
| 3 | macOS `mac-input-helper.swift` Apple Silicon 编译与桌面单测 | **CI（macos-latest）** | `swiftc -O` 0 error 生成 `arm64` 可执行文件；tag 触发 `release.yml` 产出 `.dmg` |
| 4 | Android 平板真机双栏 + 分屏 + 外接键鼠 | **Android 平板真机** | 横竖屏与 50/50 分屏无缝切换无裁切；远控抽屉为右侧 `388dp` 浮层；磁吸键盘 `Esc` 不退出舞台、方向键/F1–F12/`Cmd↔Ctrl` 正常；外接鼠标 Pointer Capture 支持纵横滚轮与拖拽；全新安装平板音爆默认 `60M` 且受硬解/中继/蜂窝护栏约束 |
| 5 | macOS Apple Silicon 双模式 + ProMotion 120Hz + VideoToolbox | **M1–M4 MacBook 真机** | 120Hz 屏正确上报 `hostDisplayFrequency: 120`；巡航/音爆 1s 热切零断流、零粘键；VideoToolbox H.264/HEVC 硬编低占用；macOS 13+ 桌面音频回环可用（不支持时优雅降级不弹报错） |
| 6 | macOS 融合标题栏、权限引导、Retina 2x 立绘与 HiDPI 输入 | **M1–M4 MacBook 真机** | 深浅主题切换标题栏/红绿灯无缝融合不遮挡 Logo；缺权限时引导卡准确跳转系统设置、授权后「重新检测」免重启生效；Retina 2x 下初澜像素清晰无模糊；多屏/Retina 下 `m:abs`/`m:rel` 指针精准无漂移 |
