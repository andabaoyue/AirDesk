<div align="center">

# AirDesk

**零内核驱动的跨端低延迟远程桌面，自带桌面与 Android 双向 AI MCP 通道。**

Windows / macOS 主控与被控 · Android 手机/平板 & Web PWA · 本机托管或自建中继 · 26 项跨端 MCP 工具

[![Release](https://img.shields.io/github/v/release/andabaoyue/AirDesk?style=flat-square&color=2F6FEB)](https://github.com/andabaoyue/AirDesk/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/andabaoyue/AirDesk/ci.yml?style=flat-square&label=CI)](https://github.com/andabaoyue/AirDesk/actions/workflows/ci.yml)
![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Android%20%7C%20Web%20PWA-0EA5E9?style=flat-square)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E?style=flat-square)](LICENSE)
[![Downloads](https://img.shields.io/github/downloads/andabaoyue/AirDesk/total?style=flat-square&color=64748B)](https://github.com/andabaoyue/AirDesk/releases)

[English](README.md) · **简体中文** · [下载最新版](https://github.com/andabaoyue/AirDesk/releases/latest) · [更新日志](CHANGELOG.md) · [架构文档](docs/architecture.md) · [自建中继](docs/self-hosting.md)

</div>

<p align="center">
  <img src="docs/assets/hero-showcase.png" alt="AirDesk v0.33.0 桌面端与 Android 端实机界面" width="100%" />
</p>

AirDesk 是给个人多设备自控和 AI 编程工作流做的开源远控工具。

画面走硬件加速 WebRTC（H.264 / H.265）或 Windows 原生 C++20 编码 Sidecar，全程不装虚拟显卡和内核驱动。局域网、手机热点、USB 有线、Tailscale 打开就能连，不需要账号，也不依赖第三方云中继。两端还各带一个物理隔离的本地 MCP 服务：既可以让 Cursor / Claude Code 零 SSH 操作另一台电脑（`:47830`），也可以让电脑上的 AI 反向操作手边的 Android 手机（`:47831`）。

## 和常见远控有什么区别？

| 维度 | AirDesk | RustDesk | Parsec / Moonlight |
| :--- | :--- | :--- | :--- |
| 主要场景 | 个人跨端控屏 + 桌面/手机双向 AI 工作流 | 通用远程协助 | 游戏串流 |
| 内核驱动 | **无**（不装虚拟显示器或内核驱动） | 部分功能需要 | 依赖显卡 / 虚拟屏 |
| 零服务器直连 | 局域网 / 手机热点 / USB（`:47820`）/ Tailscale | 依赖中继或手动输 IP | 局域网 / VPN |
| 跨网中继 | 桌面端内置托管中继（Tailscale Funnel + Cloudflare TURN 图形配置），或自建 Docker | 需单独部署服务端 | 云托管 / 局域网 |
| 手机与平板手感 | 分体触控板、快捷悬浮条、竖屏避让软键盘、平板双栏 + 键鼠自动映射 | 基础触控 | 偏横屏与手柄 |
| AI Agent 通道 | **双向本地 MCP**（桌面 `:47830` 10 项 + 手机 `:47831` 16 项，带人工审批与急停） | 无 | 无 |

## 核心功能

### 1. 双向 AI MCP：电脑控电脑，电脑也能控手机

两套本地 Streamable HTTP MCP 服务物理分端口运行，各自生成独立 256-bit Bearer Token，仅监听 `127.0.0.1` 并拦截非回环 `Host` 和任意 `Origin` 头。

- **正向桌面 MCP（`127.0.0.1:47830` · `airdesk-remote` · 10 项工具）**
  - 在桌面 Viewer 启动后（附带 `airdesk-mcp-stdio.mjs` 转发脚本），Cursor、Claude Code、Claude Desktop 无需配置 SSH，即可调用系统信息、列目录、分页读写与精准编辑文件、同步/后台命令执行和按需单帧截屏（支持 `crop` 区域裁剪省 Token）。
  - 支持无画面纯数据模式（`data_only`）：不拉起视频采集、不受锁屏限制，需要盯屏时可一键原地升轨开画面，不断开在途任务。
  - 跨网阻断 UDP 时自动降级走端到端加密 WebSocket（`X25519 + HKDF-SHA256 + AES-256-GCM`）。
  - `confirm` 审批弹窗支持全文滚动、行级 Diff 预览与高风险命令标红；支持 4 档工作区权限模板、命令前缀白名单（拦断 `;` / `|` / `&&` / `$(` 串联），以及实体鼠标一动就自动暂停 AI。

- **反向手机 MCP（`127.0.0.1:47831` · `airdesk-mobile` · 16 项 `mobile_*` 工具）**
  - 在桌面 Host 启动后，本机 Coding Agent 复用已连接的加密 `agent-rpc` DataChannel 反向操作 Android 手机或平板。
  - **Tier 1 App 沙盒（8 项，无需无障碍）**：设备状态、`Download/AirDesk` 沙盒目录列举与文件读写（拦截 `..` 穿越与逃逸软链）、剪贴板读写、打开 `http/https` 链接、发本地通知。
  - **Tier 2 界面自动化（8 项）**：无障碍语义控件树（`<60KB`，密码框自动脱敏）、Android 11+ 零弹窗单帧截屏（遇到 `FLAG_SECURE` 银行/密码页直接拦截并返回 `ERR_SECURE_SURFACE`，低版本回退 `MediaProjection`）、点击/长按/滑动、中文 `ACTION_SET_TEXT` 输入、全局导航键、启动应用与列举已装应用。
  - **安全护栏**：手机端默认 `off`，临时协助会话（`ephemeral`）硬锁 `off`；`confirm` 模式下写/交互操作串行排队并弹出 25 秒确认浮卡（后台退为 Heads-up 通知或悬浮卡）；全窗口拦截密码管理器、认证器、系统权限页和 AirDesk 自身界面；串流内与后台常驻一键「熔断」胶囊；`full` 模式默认 30 分钟后自动回落 `confirm`。

### 2. 双模式串流引擎：巡航（Cruise）与音爆（Mach）

在设置页点击斜线分割大圆即可切换，串流途中也能约 1 秒免重鉴权热切。

- **巡航（Cruise）—— 省流、抗弱网、日常办公主力**
  - 默认采用 `H.264 通用`，提供双段开关按需切「优先 HEVC」（双端真硬编/真硬解才放行，避开软件退化）。
  - 客户端内置轻量 GPU CAS 锐化（桌面 WebGL2 / Android Impeller），静帧停留 2 秒自动拉满清晰度，键鼠一动 `<50ms` 唤醒；弱网下 ABR 动态降分辨率 + JitterBuffer 两阶段自愈，HUD 拆出网络 / 编码 / 缓冲 / 解码四段延迟明账。
  - RTX 5080 双机 2560×1600 实测：`57–61fps`，端到端延迟 `28–32ms`。

- **音爆（Mach）—— 1:1 原生分辨率、高刷高码率**
  - 锁定宿主机原生分辨率，按显示器刷新率开放 `60 / 90 / 120fps` 和 `20–100 Mbps` 码率档位，附带蜂窝流量与 TURN 高流量警卫。
  - Windows 被控端内置 C++20 零驱动原生 Sidecar（DXGI Desktop Duplication + D3D11 + Media Foundation 硬件 MFT），经 `mach-video` AMF1 非可靠分片通道直连桌面 WebCodecs `<canvas>` 或 Android `MediaCodec` 硬解纹理；任意异常 `<1s` 无感回退 WebRTC，不黑屏不断连。

### 3. 三种连接方式，能直连绝不绕路

- **局域网 / 手机热点 / USB 有线**：桌面端内置 `:47820` 信令与 UDP 发现服务，Android 原生枚举 `wlan2`、`ap0`、`rndis0` 与 `adb reverse`。出门开个手机热点或插根数据线，零蜂窝流量直连。
- **Tailscale / ZeroTier**：自动识别 `100.64.0.0/10` 与 `fd7a:115c:a1e0:*` 网段，自动避开本地代理虚拟网卡。
- **内置托管中继 / 自建 Docker 中继**：桌面端自带托管中继（`127.0.0.1:47821`，不要求装 Node），配合 Tailscale Funnel（隔离使用 `8443`/`10000` 端口，不碰 `443`）与图形化 Cloudflare Realtime TURN 配置即可对外暴露，支持 `airdesk-relay://v1/` 一键分享口令；也可以在自己的 VPS 上用 Docker Compose 跑独立 `airdesk-relay-server`。

### 4. 全平台操控细节与零云端工具

- **Windows 被控端**：无驱动物理分辨率匹配（15 秒未确认自动回滚防黑屏）、全屏系统键锁定（`Alt+Tab` / `Win+D` / `Ctrl+Shift+Esc` / `Ctrl+Alt+Del`）、`Ctrl+Alt+Shift+1~9` 多屏切换、鼠标侧键 `x1`/`x2` 透传、防窥隐私幕布（Win10 2004+ `WDA_EXCLUDEFROMCAPTURE`，6 种触发条件自动撤幕防锁死）、局域网唤醒（WoL）与 `SetSuspendState` 真睡眠。*（注：`Ctrl+Alt+Del` 与 UAC 界面操作需安装可选 Windows `SYSTEM` 输入服务。）*
- **macOS（Apple Silicon）**：原生 `arm64` `.dmg`、随深浅主题切换的 `hiddenInset` 标题栏、屏幕录制与辅助功能免重启热检、左右修饰键独立追踪、ProMotion 120Hz + VideoToolbox 硬编，以及 macOS 14.2+ 实验性桌面音频回环。
- **Android 手机与平板**：直接触控、分体触控板（拖拽锁 + 独立滚轮条 + 左右手切换）、可自定义快捷悬浮条、竖屏弹出软键盘自动抬升光标。`≥ 720dp` 平板自动切首页/设置双栏与右侧 `388dp` 浮层抽屉，窄分屏平滑回退单栏；外接键鼠支持 `Esc` 防误退、按远端系统自动切换 `Cmd ↔ Ctrl` 映射、失焦防粘键与 Pointer Capture 横向滚轮/侧键。
- **日常小工具**：纯内存 PNG 跨端图片剪贴板（8 MB 上限，桌面端不写临时文件）、双向文件快传（Android 存至 `Download/AirDesk`）、零云端 GitHub Releases 更新检查、AES-256-GCM + scrypt 本地加密配置备份迁移、一键导出脱敏诊断包。

<details>
<summary><strong>展开查看：系统架构图与真机实测记录</strong></summary>

```mermaid
flowchart LR
    subgraph Client["客户端 (桌面 Viewer / Android 手机平板 / Web PWA)"]
        V_UI["远控画布 · 触控板 · WebCodecs / MediaCodec"]
        V_MCP["正向桌面 MCP (:47830 · 10 项工具)"]
        M_EXEC["Android 反向执行器 (Tier 1 沙盒 + Tier 2 无障碍)"]
    end

    subgraph Signaling["信令层 (音视频与控制通道均端到端加密)"]
        LOCAL["内置本地信令 (HTTP/WS/UDP :47820)"]
        RELAY["内置托管中继 (:47821) / Docker Relay (WSS + ICE)"]
    end

    subgraph Host["桌面被控端 (airdesk-desktop-host · Electron)"]
        CAP["Cruise WebRTC / Mach C++20 原生 Sidecar"]
        MAIN["主进程权限门禁 & 桌面 Agent 执行器"]
        H_MCP["反向手机 MCP (:47831 · 16 项工具)"]
        HELPER["Win/Mac 原生输入 Helper (可选 SYSTEM 服务)"]
    end

    Client <-->|"配对 / SDP / ICE / E2EE WSS 降级"| Signaling
    Signaling <-->|"审批 / SDP / ICE / E2EE WSS 降级"| Host
    CAP -->|"DTLS-SRTP / mach-video AMF1"| V_UI
    V_MCP <-->|"agent-rpc (正向控电脑)"| MAIN
    H_MCP <-->|"agent-rpc (反向控手机)"| M_EXEC
    V_UI <-->|"ctrl / input / file-transfer"| MAIN
    MAIN -->|"校验后注入"| HELPER
```

**已真机实测通过**：
- **连接与基础链路**：局域网 Wi-Fi、手机热点、USB 与 Tailscale 下的桌面互控、Android 手机/平板控电脑，以及内置托管中继。
- **巡航 & 音爆实测（`v0.28.2` / `v0.32.0`）**：RTX 5080 双机 2560×1600 巡航 `57–61fps` / 端到端 `28–32ms`；Windows C++20 音爆二期原生 Sidecar 真机出帧、HUD 管线徽章与回退回归通过。
- **双向 AI MCP 实测（`v0.30.0` / `v0.33.0`）**：正向桌面 MCP（`:47830`、`confirm` Diff 审批、E2EE WSS 降级、`airdesk-mcp-stdio.mjs`）实测通过；反向手机 MCP（`:47831`）在小米 13（Android 16 / SDK 36）无线完成 `13/13` E2E 实测（`mobile_info` 23ms、文件读写 28–86ms、控件树 230ms、零弹窗截屏 77ms，4 项敏感/越权拦截全部生效）。
- **自动化 CI 门禁**：协议 v2 契约校验（`protocol/verify-contracts.mjs`）、跨端 UI 静态检查（`protocol/lint-ui.mjs`）、中继冒烟（22/22）、桌面端单测（20/20）与 Win/macOS 原生 Helper 编译、Android `flutter analyze` + 单元测试（123/123）全绿。

**欢迎社区继续补充实测**：
- 自托管公网中继（`airdesk-relay-server` + `coturn` / Cloudflare TURN）在复杂对称型 NAT / CGNAT 下的表现，以及更多 GPU 驱动和 Android 机型的兼容反馈。

</details>

## 快速上手

### 1. 下载预编译安装包

前往 [GitHub Releases](https://github.com/andabaoyue/AirDesk/releases/latest) 下载：
- **Windows**：`AirDesk.Host.Setup.<版本>.exe`（安装版）或 `AirDesk.Host-<版本>-win.zip`（便携版）
- **macOS（Apple Silicon）**：`AirDesk.Host-<版本>-arm64.dmg`
- **Android**：`airdesk-v<版本>-arm64-v8a.apk`（也可直接用手机浏览器打开被控端内置的 Web PWA）

> **Windows 局域网 / 手机热点提示**：Windows 默认把手机热点划为「公用网络」。首次启动 `:47820` 本地服务时，点界面里的「一键放行端口 47820」或在防火墙放行 TCP/UDP `47820`。

### 2. 三步连上设备

1. 在被控电脑打开 AirDesk 并启动服务。
2. 在另一台电脑或 Android 手机上点选局域网 / Tailscale 自动发现的主机（或导入 `airdesk-relay://v1/` 口令），输入 6 位动态配对码连接；个人自用可设无人值守密码或 7 天可信设备免密重连。
3. **（可选）接入 AI 编程工具**：
   - **让 AI 控远端电脑**：在被控端设置 MCP 权限（建议先用 `confirm`），在桌面 Viewer 启动本地 MCP（`:47830`），复制配置到 Cursor / Claude Code。
   - **让本机 AI 控手边 Android 手机**：在手机端 AirDesk 设置页开启「反向 AI 通道（Mobile MCP）」（建议 `confirm` 档，按需开无障碍权限），在电脑 Host 启动「反向手机 MCP」（`:47831`），复制生成的 HTTP 或 stdio 配置即可。

### 3. 从源码构建或自建中继

<details>
<summary><strong>展开查看：桌面端、Android 端与 Docker 中继构建命令</strong></summary>

**桌面被控端 / Viewer**（Node.js 18+；Windows 需系统自带 .NET 4.x `csc.exe`，macOS 需 Xcode Command Line Tools `swiftc`）：
```bash
cd airdesk-desktop-host
npm install
npm run prebuild:win   # macOS 改为 npm run prebuild:mac
npm start

# 打包安装包（Windows NSIS / macOS DMG）
npm run build:win      # macOS 改为 npm run build:mac
```

**Android 客户端**（Flutter Stable + JDK 17 + Android SDK）：
```bash
cd airdesk-android
flutter pub get
flutter build apk --release --split-per-abi --target-platform android-arm64
```

**自建公网中继（可选）**：
```bash
cd airdesk-relay-server
cp .env.example .env
docker compose up -d --build
```
完整的 Caddy / Nginx WSS 反代与 `coturn` 配置见 [docs/self-hosting.md](docs/self-hosting.md)。

</details>

## 仓库目录

| 目录 / 文件 | 说明 | 文档 |
| :--- | :--- | :--- |
| [airdesk-desktop-host/](airdesk-desktop-host) | Electron 桌面主控/被控端、Win/Mac 原生 Helper、C++20 音爆编码 Sidecar、内置信令/中继与双端口 MCP | [桌面端说明](airdesk-desktop-host/README.md) |
| [airdesk-android/](airdesk-android) | Flutter + 原生 Kotlin Android 手机/平板客户端与反向 Mobile MCP 执行器 | [Android 端说明](airdesk-android/README.md) |
| [airdesk-relay-server/](airdesk-relay-server) | 无数据库公网 WSS 信令与 STUN/TURN 凭证服务 | [中继端说明](airdesk-relay-server/README.md) |
| [docs/](docs) | 系统架构、公网中继部署、防火墙与硬编硬解排障 | [架构文档](docs/architecture.md) · [排查指南](docs/troubleshooting.md) |
| [SECURITY.md](SECURITY.md) | 威胁模型、UAC / Android 敏感窗边界与漏洞私密上报方式 | [安全说明](SECURITY.md) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献规范与三端本地校验命令 | [贡献指南](CONTRIBUTING.md) |

## 反馈与参与

遇到显卡编码异常、Android 机型兼容问题或公网 NAT 穿透失败，欢迎直接带信息反馈：

- **提 Bug**：[新建 Bug Issue](https://github.com/andabaoyue/AirDesk/issues/new?template=bug_report.yml)（附上系统/机型和 HUD 遥测截图更好排查）
- **提建议**：[新建 Feature Request](https://github.com/andabaoyue/AirDesk/issues/new?template=feature_request.yml)
- **交流与实测**：[GitHub Discussions](https://github.com/andabaoyue/AirDesk/discussions)
- **安全漏洞**：请勿发公开 Issue，按 [SECURITY.md](SECURITY.md) 私密披露

## 开源协议

基于 [MIT License](LICENSE) 开源。

> **角色立绘资产声明**：内置于 `assets/modes/` 的 **初澜（Chulan）** 与 **哈基米（Hajimi）** 角色立绘资产版权归原作者/项目方保留，仅用于 AirDesk 官方双模式界面展示，不随源代码自动授予 MIT 商业再分发授权（详见 `assets/modes/NOTICE.md`）。
