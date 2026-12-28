# AirDesk Android Client (`airdesk-android` · v0.33.0)

AirDesk 的独立 Android 控制端（Flutter + 原生 Kotlin Platform Channel），配合 `airdesk-desktop-host` 与可选中继实现局域网 / 手机热点 / USB 有线 / Tailscale / 公网中继低延迟桌面串流与双向文件传输。

## 核心特性

- **双主题与横竖屏自适应**：内置中性深黑（Neutral Obsidian）与纯白浅色（Clean Paper）双主题（支持跟随系统）；默认跟随系统方向（尊重系统竖屏锁）并支持「跟随系统 / 横屏 / 竖屏」三档切换，兼顾横屏全屏沉浸式远控（`Edge-to-Edge` + `Immersive Sticky` + `SHORT_EDGES` 刘海屏适配）与**竖屏应急模式**（等比 `contain` 防拉伸、捏合缩放、弹出软键盘时自动抬升被遮挡光标）。
- **小屏触控专精与外设透传**：支持「直接触控」与「分体触控板（左键 / 拖拽锁 / 右键 / 中键 + 独立垂直滚轮条 + 左右手切换 + 本地准星校准）」，内置可自定义单行快捷组合键悬浮条（`StageShortcutBar`），并支持外接实体鼠标 `Pointer Capture` 与外接键盘直传。
- **无驱动动态分辨率与跨机工具**：手机端可直接枚举并切换被控端物理分辨率（带 15 秒倒计时自动回滚防黑屏）、开关 Windows 防窥隐私幕布、触发局域网唤醒（WoL）、双向收发纯内存 PNG 图片剪贴板（支持系统分享 `ACTION_SEND`），并支持 `airdesk-relay://v1/` 分享口令一键导入。
- **硬件解码优先 + 弱网自愈**：优先协商 H.264 / H.265 硬件解码，注入零缓冲 `playout-delay` 扩展并配合 `JitterBufferGuard` 两阶段膨胀自愈；悬浮遥测 HUD 实时展示双端帧率、抖动缓冲与 RTT。
- **热点 / USB / 异地组网直连**：原生 Kotlin 层直接枚举 OS 网络接口，兼容被 `ConnectivityManager` 忽略的 `wlan2` / `ap0` / `rndis0` 与 `adb reverse`，并在局域网直连时自动过滤无关虚拟网卡干扰。
- **双向文件传输**：支持 WebRTC `file-transfer` 通道与局域网 HTTP 快传，文件统一落盘至 `Download/AirDesk`。
- **反向手机 MCP 通道（`v0.33.0`）**：在手机远控电脑期间，可按需开启反向 AI 通道（默认 `off`，支持 `readonly` / `confirm` / `full` 与 30 分钟自动回落），通过电脑 Host `127.0.0.1:47831` 暴露 16 项结构化工具（Tier 1 沙盒读写/剪贴板/链接/通知 + Tier 2 无障碍控件树、Android 11+ 零弹窗截屏、点击/滑动/中文输入/导航键/应用启动），内置串行 25 秒审批、全窗口敏感应用与 `FLAG_SECURE` 防护、前台服务保活与后台悬浮一键熔断。

## 本地构建

环境要求：Flutter Stable（Dart SDK `>=3.8.0 <4.0.0`）、JDK 17、Android SDK。

```bash
flutter pub get
flutter analyze
flutter test
flutter build apk --release --split-per-abi --target-platform android-arm64
```

可选：如需使用自己的正式 Release 密钥签名，请复制 `android/key.properties.example` 为 `android/key.properties` 并填入本地 `.jks` 路径与口令（切勿将密钥或口令提交到 Git）。
