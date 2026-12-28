<div align="center">

# AirDesk

**超低延迟跨端 WebRTC 远程桌面，内置面向 AI Agent 的本地 MCP 通道。**

Windows / macOS 双端主控与被控 · Android 原生客户端 & Web PWA · 本机托管或自建中继 · 零内核驱动

[![Release](https://img.shields.io/github/v/release/andabaoyue/AirDesk?style=flat-square&color=2F6FEB)](https://github.com/andabaoyue/AirDesk/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/andabaoyue/AirDesk/ci.yml?style=flat-square&label=CI)](https://github.com/andabaoyue/AirDesk/actions/workflows/ci.yml)
![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Android%20%7C%20Web%20PWA-0EA5E9?style=flat-square)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E?style=flat-square)](LICENSE)
[![Downloads](https://img.shields.io/github/downloads/andabaoyue/AirDesk/total?style=flat-square&color=64748B)](https://github.com/andabaoyue/AirDesk/releases)

[English](README.md) · **简体中文** · [下载最新版](https://github.com/andabaoyue/AirDesk/releases/latest) · [架构文档](docs/architecture.md) · [自建中继指南](docs/self-hosting.md)

</div>

<p align="center">
  <img src="docs/assets/hero-showcase.png" alt="AirDesk v0.33.0 桌面端与 Android 端实机界面" width="100%" />
</p>

AirDesk 是一款面向个人自控与 AI 远程工作流的开源远控工具。它用硬件加速 WebRTC（H.264 / H.265）传输画面，坚持零内核驱动，支持局域网、手机热点、USB 与 Tailscale 零服务器直连；同时内置本地 MCP Server，让 Claude Code、Cursor 等工具无需配置 SSH 就能安全操作你的远端电脑。

## 为什么做 AirDesk？

| 维度 | AirDesk | RustDesk | Parsec / Moonlight |
| :--- | :--- | :--- | :--- |
| 核心定位 | 个人跨端控屏 + AI 远程工作流 | 通用远程协助 | 游戏串流为主 |
| 内核驱动依赖 | **零内核驱动**（不装虚拟显卡/内核驱动） | 部分功能需额外驱动 | 依赖显卡/虚拟屏配合 |
| 无服务器直连 | 局域网 / 手机热点 / USB（`47820`）/ Tailscale | 依赖中继或手动直连 | 局域网 / 虚拟组网为主 |
| 中继部署门槛 | 桌面端内置托管中继（Tailscale Funnel + Cloudflare TURN 图形配置），或 Docker | 需独立部署服务端 | 云托管 / 局域网 |
| 手机控电脑手感 | 分体触控板、快捷悬浮条、竖屏光标自动避让 | 基础触控 | 偏横屏与手柄 |
| AI Agent 控机 | **内置 MCP Server + `confirm` 交互审批 + E2EE WSS 降级** | 无 | 无 |

## 核心能力

### 1. 三种连接方式，按场景切换
- **局域网 / 手机热点 / USB 有线直连**：桌面端内置 `47820` 端口信令与发现服务，0 蜂窝流量、不需要公网服务器。Android 端原生枚举 `wlan2`、`ap0`、`rndis0` 与 `adb reverse`，手机开热点或插根线就能连。
- **Tailscale / ZeroTier 异地直连**：自动识别 `100.64.0.0/10` 与 `fd7a:115c:a1e0:*` 虚拟网段，并过滤本地代理虚拟网卡，保持 P2P 低延迟。
- **本机内置托管中继 / 自建 Docker 中继**：桌面端主进程内置托管中继（`127.0.0.1:47821`，零外部 Node 依赖），配合内置 Tailscale Funnel（`8443`/`10000` 隔离端口，不碰 `443`）或反代即可对外暴露；支持图形化配置 Cloudflare Realtime TURN（凭据经 Electron `safeStorage` 加密落盘）与双端 `airdesk-relay://v1/` 一键导入分享口令，也可在公网服务器用 Docker Compose 部署独立 `airdesk-relay-server`。

### 2. 电脑控电脑 & 手机控电脑
- **巡航（Cruise）/ 音爆（Mach）双模式引擎**：在设置页「斜线分割大圆」一键切换两套物理隔离架构——**巡航**专注省流抗弱网与长续航，内置客户端轻量 GPU CAS 锐化（桌面 WebGL2 / Android Impeller）、主机 2s 静帧清晰度增强（`<50ms` 键鼠唤醒）与双端真硬编/真硬解智能 HEVC 省流优先；**音爆**锁定 1:1 原生分辨率、按宿主机刷新率开放 60/90/120fps 与 20–100 Mbps 码率档位、蜂窝/TURN 高流量警卫，并集成 **音爆二期原生管线**（Windows C++20 DXGI + D3D11 VideoProcessor + MF 硬件 MFT 4:2:0 零驱动 Sidecar + `mach-video` AMF1 非可靠分片通道 + 桌面 WebCodecs `<canvas>` / Android `MediaCodec` + `SurfaceProducer` 硬解插槽，预留 4:4:4 协商能力、支持 HUD 实时管线徽章与异常 `<1s` 无感回退 WebRTC），串流中亦可免重鉴权约 1 秒切换引擎。
- **低延迟硬编与弱网自愈**：优先协商 H.264 / H.265 硬件编码，注入零缓冲 `playout-delay` 提示，弱网下支持 ABR 动态分辨率降采样与 JitterBuffer 膨胀两阶段自愈，串流期间自动抑制 Windows 窗口过渡动画（断开即恢复）。
- **无驱动动态分辨率匹配**：桌面端和 Android 端都能一键把被控端物理分辨率切到与自己屏幕匹配，内置 15 秒倒计时自动回滚防黑屏，不装任何虚拟显示器驱动。
- **桌面级快捷键与外设**：全屏系统键锁定（支持 `Alt+Tab`、`Win+D`、`Ctrl+Shift+Esc`、`Ctrl+Alt+Del`）、`Ctrl+Alt+Shift+1~9` 多屏秒切、鼠标侧键 `x1`/`x2` 完整透传。*（注：`Ctrl+Alt+Del` 与 UAC 弹窗操作需启用可选的 Windows `SYSTEM` 输入服务。）*
- **手机与 Android 平板大屏深度适配**：支持直接触控、分体触控板（左键/拖拽锁/右键/中键 + 独立垂直滚轮条 + 左右手切换）、可自定义快捷组合键悬浮条、竖屏应急模式（弹出软键盘自动抬升被遮挡光标），以及中性深黑（Neutral Obsidian）与纯白浅色（Clean Paper）双主题。平板宽屏（`≥ 720dp`）自动切换首页与设置页双栏布局（50/50 窄分屏平滑回退单栏）、远控抽屉升级为右侧 `388dp` 浮层、全新平板音爆默认上限提升至 `60 Mbps`，并加固外接键鼠体验（磁吸键盘 `Esc` 防误退、基于 `hostPlatform` 自动识别的跨平台 `Cmd ↔ Ctrl` 映射、失焦自动防粘键、Pointer Capture 纵横滚轮与侧键透传）。
- **macOS（Apple Silicon）双模式闭环**：提供原生 `arm64` `.dmg` 安装包、随深浅主题联动的 `hiddenInset` 融合标题栏、内置屏幕录制/辅助功能权限引导卡与免重启热检服务、`mac-input-helper` 独立左右修饰键与多屏边界夹紧、ProMotion 120Hz 与 VideoToolbox H.264/HEVC 硬编，以及 macOS 14.2+ 实验性桌面音频回环（未就绪时优雅降级纯画面）。

### 3. 内置双向 MCP Server（给 AI 用的跨端远程通道）
- **无画面纯数据模式（`data_only`）**：只建加密 WebRTC DataChannel，不拉起音视频采集，省电省流且不受锁屏采集限制；需要盯屏时可随时一键原地升轨开画面，不中断在途任务。
- **正向桌面 MCP（`127.0.0.1:47830` · `airdesk-remote`）**：在桌面 Viewer 里一键启动本地 Streamable HTTP MCP 服务（附 `airdesk-mcp-stdio.mjs` 转发器），Cursor、Claude Code、Claude Desktop 零 SSH 即可调用 10 项远端桌面工具（系统信息、列目录、分页读写改文件、命令执行、后台任务管理、按需单帧截屏）。
- **反向手机 MCP（`127.0.0.1:47831` · `airdesk-mobile` · `v0.33.0`）**：与 `47830` 物理隔离的 Host 侧本地 MCP 服务，让电脑上的 Coding Agent 通过当前已连接的加密 `agent-rpc` 通道反向操作 Android 手机/平板，提供 16 项 `mobile_*` 结构化工具（Tier 1 沙盒文件/剪贴板/链接/通知 + Tier 2 无障碍控件树、Android 11+ 零弹窗截屏、点击/滑动/中文输入/系统键/应用启停）。手机端默认 `off`，提供串行 25 秒审批卡、敏感窗口与认证器防护、串流内快捷胶囊、后台悬浮熔断与 `full` 模式 30 分钟自动回落。
- **E2EE WSS 降级通道**：当跨网环境阻断 WebRTC UDP 时，MCP 工具调用与按需单帧截屏自动降级走端到端加密 WebSocket 通道（`X25519 + HKDF-SHA256 + AES-256-GCM`），照常救场。
- **四档权限与实时熔断**：桌面与手机均默认关闭（`off` / `readonly` / `confirm` / `full`），临时会话强制锁死 `off`。在 `confirm` 交互审批档下，写入与界面交互需 25 秒内人工批准，配套一键熔断与脱敏审计日志。

### 4. 日常高频工具与隐私保护
- **纯内存 PNG 图片剪贴板**：桌面与 Android 跨机直接粘贴截图，8 MB 上限 + PNG 魔数校验，桌面接收端全程纯内存聚合不落盘。
- **Windows 防窥隐私幕布**：Windows 10 2004+ 支持物理屏纯黑而远端画面正常显示（`WDA_EXCLUDEFROMCAPTURE`），默认需被控端显式授权，并内置 6 层防锁死自动撤幕（动本地鼠标、`Ctrl+Alt+Esc` 急停、进入 UAC/锁屏、切只读、断连或退出均自动撤幕）。
- **局域网唤醒（WoL）、远程锁屏与真睡眠**：仅在鉴权通过后下发物理网卡 MAC（自动过滤虚拟网卡），配合 Windows `SetSuspendState` 真睡眠避免误进休眠导致无法唤醒。
- **双向文件传输与脱敏诊断包**：支持 WebRTC DataChannel 与局域网 HTTP 快传（Android 统一落盘至 `Download/AirDesk`），并支持一键导出自动剥离密钥/Token 的脱敏诊断包方便排障。

<details>
<summary><strong>展开查看：系统架构图与当前实测边界</strong></summary>

```mermaid
flowchart LR
    subgraph Client["控制端 (桌面 Viewer / Android APK / Web PWA)"]
        UI["远控画布 · 触控板 · 快捷键 · 本地 MCP"]
        RTC_C["WebRTC 接收端 (H.264/HEVC 硬解 · Playout=0)"]
    end

    subgraph Signaling["信令层 (音视频端到端加密，不经过中继明文)"]
        LOCAL["桌面内置本地信令 (HTTP/WS/UDP :47820)"]
        RELAY["本机托管中继 / airdesk-relay-server (WSS + ICE)"]
    end

    subgraph Host["桌面被控端 (airdesk-desktop-host · Electron)"]
        CAP["desktopCapturer + 硬件编码推流"]
        MAIN["主进程权威权限 & 路径/输入校验"]
        HELPER["Win/Mac 原生输入 Helper (可选 SYSTEM 服务)"]
    end

    Client <-->|"配对 / SDP / ICE / E2EE MCP 降级"| Signaling
    Signaling <-->|"配对审批 / SDP / ICE / E2EE MCP 降级"| Host
    CAP -->|"DTLS-SRTP 音视频流"| RTC_C
    UI <-->|"SCTP ctrl / input / file-transfer"| MAIN
    MAIN -->|"受控边界注入"| HELPER
```

**已真机实测通过**：
- 局域网 Wi-Fi、手机热点与 Tailscale 下的桌面互控、Android 控电脑（`v0.23.0`）。
- 无驱动动态分辨率切换与 15 秒回滚、全屏系统键锁定、隐私幕布、纯内存图片剪贴板、无画面 `data_only` 模式与原地升轨、本地 MCP（`confirm` 审批 + E2EE WSS 降级 + `airdesk-mcp-stdio.mjs`）与本机内置托管中继。
- 协议 v2 契约校验、跨端 UI 静态门禁（`protocol/lint-ui.mjs`）、桌面端回归测试与 Android Flutter 单元测试全部在 CI 中通过。

**欢迎社区共同验证**：
- 自托管公网中继（`airdesk-relay-server` + `coturn` / Cloudflare TURN）已通过自动化协议冒烟测试，欢迎补充更多真实对称型 NAT、运营商 NAT 与不同显卡/Android 机型的实测反馈。

</details>

## 快速上手

### 1. 直接下载安装包
前往 [GitHub Releases](https://github.com/andabaoyue/AirDesk/releases/latest) 获取最新版本：
- **Windows**：`AirDesk.Host.Setup.<版本>.exe`（安装版）或 `AirDesk.Host-<版本>-win.zip`（绿色便携版）
- **macOS（Apple Silicon）**：`AirDesk.Host-<版本>-arm64.dmg`
- **Android**：`airdesk-v<版本>-arm64-v8a.apk`（也可直接在手机浏览器访问被控端内置的 Web PWA）

> **Windows 局域网 / 手机热点必看**：Windows 默认会把手机热点识别为「公用网络」。首次开启 `47820` 本地服务时，点击界面内的「一键放行端口 47820」或在系统防火墙放行 TCP/UDP `47820`。

### 2. 一分钟内完成连接
1. 在被控电脑打开 AirDesk 并启动服务。
2. 在另一台电脑或 Android 手机上选择局域网 / Tailscale 自动发现的设备（或导入 `airdesk-relay://v1/` 分享口令），输入 6 位动态配对码即可连接；个人自用可开启局域网/中继无人值守密码或 7 天可信设备免密直连。
3. *（可选）* 给 AI 编程工具接入远端电脑：在被控端将 MCP 权限设为 `readonly`、`confirm` 或 `full`，在桌面 Viewer 开启本地 MCP 服务，把生成的本机地址或 `airdesk-mcp-stdio.mjs` 填进 Cursor / Claude Code 即可。

### 3. 从源码运行或自建公网中继

<details>
<summary><strong>展开查看：桌面端、Android 端源码构建与 Docker 中继部署命令</strong></summary>

**桌面被控端 / Viewer**（Node.js 18+；Windows 需系统自带 .NET 4.x `csc.exe`，macOS 需 Xcode Command Line Tools `swiftc`）：
```bash
cd airdesk-desktop-host
npm install
npm run prebuild:win   # macOS 改为 npm run prebuild:mac
npm start

# 打包独立安装包（Windows NSIS / macOS DMG）
npm run build:win      # macOS 改为 npm run build:mac
```

**Android 控制端**（Flutter Stable + JDK 17 + Android SDK）：
```bash
cd airdesk-android
flutter pub get
flutter build apk --release --split-per-abi --target-platform android-arm64
```

**自托管公网中继（可选）**：
```bash
cd airdesk-relay-server
cp .env.example .env
docker compose up -d --build
```
完整的 Caddy/Nginx WSS 反代与 `coturn` 配置见 [自建中继指南](docs/self-hosting.md)。

</details>

## 仓库目录

| 目录 / 文件 | 说明 | 文档 |
| :--- | :--- | :--- |
| [airdesk-desktop-host/](airdesk-desktop-host) | Electron 桌面主控/被控端、Win/Mac 原生 Helper、内置信令、托管中继与 MCP | [桌面端说明](airdesk-desktop-host/README.md) |
| [airdesk-android/](airdesk-android) | Flutter + 原生 Kotlin Android 客户端 | [Android 端说明](airdesk-android/README.md) |
| [airdesk-relay-server/](airdesk-relay-server) | 独立无数据库公网 WSS 信令与 STUN/TURN 凭证服务 | [中继端说明](airdesk-relay-server/README.md) |
| [docs/](docs) | 系统架构、公网中继部署、防火墙与硬编硬解排障 | [架构文档](docs/architecture.md) · [排查指南](docs/troubleshooting.md) |
| [SECURITY.md](SECURITY.md) | 威胁模型、UAC 权限边界与安全漏洞私密上报方式 | [安全说明](SECURITY.md) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献规范与三端本地校验命令 | [贡献指南](CONTRIBUTING.md) |

## 问题反馈与交流

欢迎提交不同显卡驱动、Android 机型与跨网 NAT 穿透的真实测试结果：

- **提交 Bug**：[新建 Bug Issue](https://github.com/andabaoyue/AirDesk/issues/new?template=bug_report.yml)（建议附上系统/机型信息与 HUD 遥测截图）
- **功能建议**：[新建 Feature Request](https://github.com/andabaoyue/AirDesk/issues/new?template=feature_request.yml)
- **使用答疑与实测交流**：[GitHub Discussions](https://github.com/andabaoyue/AirDesk/discussions)
- **安全漏洞**：请勿发公开 Issue，按 [SECURITY.md](SECURITY.md) 私密披露

## 开源协议

基于 [MIT License](LICENSE) 开源。

> **角色立绘资产声明**：内置于 `assets/modes/` 的 **初澜（Chulan）** 与 **哈基米（Hajimi）** 角色立绘资产版权归原作者/项目方保留，仅用于 AirDesk 官方双模式界面展示，不随源代码自动授予 MIT 商业再分发授权（详见 `assets/modes/NOTICE.md`）。
