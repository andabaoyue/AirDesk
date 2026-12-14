# AirDesk

<p align="left">
  <img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue.svg" />
  <img alt="Version: v0.18.0" src="https://img.shields.io/badge/Release-v0.18.0-emerald.svg" />
  <img alt="Desktop: Windows / macOS" src="https://img.shields.io/badge/Host-Windows%20%7C%20macOS-0EA5E9.svg" />
  <img alt="Client: Desktop / Android / Web PWA" src="https://img.shields.io/badge/Client-Desktop%20%7C%20Android%20%7C%20Web%20PWA-34D399.svg" />
</p>

**AirDesk** 是一款面向个人自用与开源社区的**超低延迟跨端屏幕串流、远程桌面控制与 AI 远程代理通道（Built-in MCP）工具**，基于 WebRTC（H.264 / H.265 硬编硬解协商、零缓冲 Playout 控制）与原生 OS 输入注入构建，支持**局域网 / 手机热点 / USB 有线 0 流量直连**、**Tailscale / ZeroTier 异地组网直连**与**自托管公网 WSS + STUN/TURN 中继穿透**。

> **当前版本与实测边界说明（诚实披露）**
> - **当前公测版本**：`v0.18.0`（Desktop Host/Viewer `v0.18.0` · Android APK `v0.12.1` · Relay Server `v1.0.0` · 协议 `protoVersion=2` 向后兼容）
> - **已真机实测**：局域网 Wi-Fi / 手机热点 / Tailscale 桌面端互连、独立远程窗口、无画面纯数据通道（`data_only`）+ 原地升轨音视频、内置本地 MCP 服务与 `airdesk-mcp-stdio` 转发链路，以及 v0.18.0 全量协议契约、自动化回归与深/浅双主题实机视觉验收均已通过。
> - **待社区共同验证**：自托管公网中继链路（`airdesk-relay-server` + Cloudflare Realtime TURN / `coturn`）已通过协议级 14 项自动化冒烟测试，尚未经过大规模公网真实 NAT 环境长时压测；**不引入虚拟显示器驱动（VDD）与内核级手柄驱动**，坚持零内核驱动安全底线。

---

## 核心特性

- **三种网络模式无缝切换**：
  1. **局域网 / 手机热点 / USB 有线直连**：桌面端内置 HTTP/WS/UDP（默认端口 `47820`）发现与信令服务，**0 蜂窝流量、无需公网服务器**；Android 原生绕过 `ConnectivityManager` 限制直接枚举系统网卡，支持热点 `wlan2` / `ap0` 与 USB `rndis0` / `adb reverse`。
  2. **异地组网直连（Tailscale / ZeroTier）**：精确识别 `100.64.0.0/10` / `fd7a:115c:a1e0:*` 隧道地址并隔离代理工具虚拟网卡，保持 P2P 低延迟直连。
  3. **自托管公网中继（WSS + STUN/TURN）**：零数据库轻量 Node.js 信令服务，支持访问口令门禁、`coturn` 动态短期 HMAC 凭证签发与 IP 限流防爆破。
- **超低延迟音视频与触控调优**：
  - 注入 `playout-delay` RTP 扩展头并配合 Chromium `WebRTC-ForceSendPlayoutDelay` 与 `WebRTC-VideoRateControl` 高突发 Pacer 压低抖动缓冲；
  - 优先协商 H.264 硬编 Profile（`640c` / `42001f` / `4d001f` / `6400` 优先，`42e01f` 兼容回退）与可选 H.265/HEVC 硬编硬解，自动探测硬编状态并避免误触发软编回退；
  - 串流期间自动抑制 Windows 窗口最大化/还原渐变动画（断开即恢复），避免大面积过渡动画导致的残影与瞬时丢帧；
  - 触控板模式提供本地即时视觉准星与电脑端鼠标坐标校验回传；直接触控支持零延迟落指、长按右键、拖拽与双指滚轮，另支持外接实体鼠标 `Pointer Capture` 锁定透传。
- **双向文件传输 & 实用控制能力**：
  - 支持基于 WebRTC `file-transfer` DataChannel（Android ↔ Host 16KB 分片 / 最高 500MB；桌面 Viewer 64KB 分片；内置 Web PWA 上限 100MB）与局域网 HTTP 快传（Android 端安全落盘 `Download/AirDesk`）；
  - 按需桌面音频同步（免密无缝重协商）、多显示器切换、剪贴板手动/自动同步、7 天免密可信设备管理与急停断权释放全按键。
- **跨机体验套件（v0.14.0 · 图片剪贴板 / 局域网唤醒 / 画面适配 / 隐私幕布）**：
  - **双向纯内存 PNG 图片剪贴板**：复用 `file-transfer` 通道 16KB 分片与通道互斥锁，接收端全程纯内存聚合（8MB 硬上限 + 8 字节 PNG 魔数校验，不落盘不建 `.part` 文件），旧版客户端自动向后兼容回落纯文本；
  - **局域网唤醒（Wake-on-LAN）**：仅在鉴权通过且非临时会话的 `client:approved` 下发物理网卡 MAC（自动过滤 Tailscale / Clash / Hyper-V / VMware 等虚拟网卡，无鉴权 UDP 发现广播不暴露 MAC），主进程严格限制仅向 `255.255.255.255` 或 RFC1918 私有网段发 102 字节魔术包；
  - **三档跨机画面比例适配**：Viewer 顶栏支持「完整适配（`contain`）」「铺满裁切（`cover`，附一键切回提示）」「1:1 原生像素（`native`，自动按 `devicePixelRatio` 渲染并支持滚动）」，三种模式含 21:9 / 9:16 极端比例与滚动负偏移全链路精确反算鼠标坐标；
  - **Windows 10 2004+ 隐私幕布（`WDA_EXCLUDEFROMCAPTURE`）**：被控端物理显示器纯黑防窥而远端画面完全穿透；默认关闭远端开启权限（Host 侧显式授权），并内置 6 层防锁死自动撤幕（动被控端实体鼠标秒撤、`Ctrl+Alt+Esc` 急停、进 UAC/锁屏安全桌面自动撤、切回只读、断连/临时/无画面会话拦截、退出与异常同步 `win.destroy()`）。
- **AI 远程代理通道（v0.13.0 · 内置 MCP + 无画面纯数据直连）**：
  - **无画面纯数据模式（Headless `data_only`）**：仅建立加密 WebRTC DataChannel，不拉起音视频编解码（极省电省流、无视锁屏采集限制），随时可一键**原地升轨开启画面**且不中断在途 AI 任务；
  - **开箱即用本地 MCP Server**：Viewer 端一键启动仅监听 `127.0.0.1` 的 Streamable HTTP MCP 服务（256-bit 随机 Bearer Token + DNS Rebinding 防护 + 多 `Mcp-Session-Id` 并发 + `airdesk-mcp-stdio.mjs` 薄转发器），Cursor / Claude Code / Claude Desktop 零配置 SSH 即可直接调用远端 10 项结构化工具（系统信息、列目录、分页读/写/改文件、命令执行、后台任务管理与按需单帧截屏）；
  - **严格纵深安全护栏**：Host 端默认关闭（`off` / `readonly` / `full` 三档），`ephemeral` 临时协助强制禁用；路径白名单留空默认仅放行用户主目录，任何模式下均强制屏蔽 `.ssh` / `.aws` / `.gnupg` 与 AirDesk 凭据目录；所有调用写入 5MB 轮转脱敏审计日志，并与 `Ctrl+Alt+Esc` 急停、断连及退出进程树强杀联动。
- **纵深安全边界**：
  - 6 位动态配对码（30 分钟过期 + 按 IP 限流防爆破；公网中继单房间连续 5 次鉴权失败自动轮换，局域网端采用按 IP 限流防止同网段错码 DoS 刷掉主人配对码）；
  - 可选 Windows `NT AUTHORITY\SYSTEM` 后台输入服务通过受限命名管道 + `pipe.secret` 随机密钥 + Console Session 校验访问（支持跨桌面/Ctrl+Alt+Del SAS，普通模式仍保持零管理员门槛）。

---

## 系统架构

```mermaid
flowchart LR
    subgraph Mobile["控制端 (Android APK / Web PWA)"]
        UI["全屏舞台 · 直接触控 / 触控板 / 外接键鼠"]
        RTC_M["WebRTC 接收端 (H.264/HEVC 硬解 · Playout=0)"]
    end

    subgraph Signaling["信令层 (二选一 · 端到端加密媒体不经过服务端)"]
        LOCAL["桌面内置本地信令 (HTTP/WS/UDP :47820)"]
        RELAY["airdesk-relay-server (自建公网 WSS + ICE 签发)"]
    end

    subgraph Host["桌面被控端 (airdesk-desktop-host · Electron)"]
        CAP["desktopCapturer + WebRTC 编码推流"]
        MAIN["主进程权威权限 & 路径/输入校验"]
        HELPER["Win/Mac 原生输入 Helper (或可选 SYSTEM 服务)"]
    end

    Mobile <-->|"配对 / SDP / ICE"| Signaling
    Signaling <-->|"配对审批 / SDP / ICE"| Host
    CAP -->|"DTLS-SRTP 音视频流"| RTC_M
    UI <-->|"SCTP ctrl-reliable / input-unreliable / file-transfer"| MAIN
    MAIN -->|"受控边界注入"| HELPER
```

---

## 连接模式对比

| 连接方式 | 是否需要公网服务器 | 典型端到端延迟 | 适用场景 |
| :--- | :---: | :---: | :--- |
| **局域网 / 手机热点 / USB 有线** | 不需要（内置 `47820`） | 极低（局域网/热点直连） | 同房间无线副屏、无外网环境、USB-C 线稳态操控 |
| **Tailscale / ZeroTier 异地直连** | 不需要中继自建 | 低～中（取决于 P2P 打洞） | 已搭建私人虚拟局域网的跨城远程访问 |
| **自托管公网 WSS + STUN/TURN** | 需要自部署 `airdesk-relay-server` | 低～中（P2P 直连或 TURN 兜底） | 无固定公网 IP 的 4G/5G 手机访问家里/公司电脑 |

---

## 快速上手

### 1. 桌面被控端（`airdesk-desktop-host`）

> 运行环境要求：Node.js 18+（Windows 需系统自带 .NET Framework 4.x `csc.exe`；macOS 需 Xcode Command Line Tools `swiftc`）。

```bash
cd airdesk-desktop-host
npm install
npm run prebuild:win   # macOS 请改为 npm run prebuild:mac
npm start
```

打包独立安装包（Windows NSIS / macOS DMG）：

```bash
cd airdesk-desktop-host
npm run build:win      # 或 macOS: npm run build:mac
```

> **Windows 局域网/热点直连必看**：首次开启内置 `47820` 服务时，Windows 防火墙若拦截了**「公用网络」**（手机个人热点默认被识别为公用网络），请点击界面上的「一键放行端口 47820」或在系统防火墙中放行 TCP/UDP `47820`。

### 2. Android 控制端（`airdesk-android`）

- 普通用户可直接前往 [Releases](https://github.com/andabaoyue/AirDesk/releases) 下载 `airdesk-v*-arm64-v8a.apk` 安装；也可以在手机浏览器直接访问桌面端提供的内置 PWA 网页作为兜底方案。
- 开发者本地构建（Flutter Stable + JDK 17 + Android SDK）：

```bash
cd airdesk-android
flutter pub get
flutter analyze
flutter build apk --release --split-per-abi --target-platform android-arm64
```

### 3. 自托管公网中继（`airdesk-relay-server`，可选）

```bash
cd airdesk-relay-server
cp .env.example .env   # 按需配置 RELAY_ACCESS_KEY / STUN / TURN
docker compose up -d --build
```

完整反代（Caddy/Nginx WSS）与 `coturn` 配置请见 [公网中继自建指南](docs/self-hosting.md)。

---

## 仓库目录结构

| 目录 / 文件 | 说明 | 文档 |
| :--- | :--- | :--- |
| [airdesk-desktop-host/](airdesk-desktop-host) | Electron 桌面被控端 + Win/Mac 原生输入 Helper + 内置本地信令 | [桌面端说明](airdesk-desktop-host/README.md) |
| [airdesk-android/](airdesk-android) | Flutter + 原生 Kotlin Android 客户端 | [Android 端说明](airdesk-android/README.md) |
| [airdesk-relay-server/](airdesk-relay-server) | 独立无数据库公网 WebSocket 信令与 STUN/TURN 凭证服务 | [中继端说明](airdesk-relay-server/README.md) |
| [docs/](docs) | 系统架构、自建中继部署、防火墙与硬件编解码排障指南 | [架构文档](docs/architecture.md) · [排查指南](docs/troubleshooting.md) |
| [SECURITY.md](SECURITY.md) | 安全架构、威胁模型、UAC 边界与漏洞上报方式 | [安全说明](SECURITY.md) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献规范与三端本地校验命令 | [贡献指南](CONTRIBUTING.md) |

---

## Bug 反馈与社区交流区

本项目当前处于公测阶段（特别是**公网中继与跨网 NAT 穿透**、**不同显卡驱动与 Android 机型的硬编硬解兼容**），非常欢迎提交真机测试结果与问题反馈：

* **Bug 提交（结构化反馈表）**：[提交 Bug Issue](https://github.com/andabaoyue/AirDesk/issues/new?template=bug_report.yml)（请尽可能附上手机端左上角 HUD 遥测截图、操作系统/手机型号与复现步骤）
* **功能建议与体验优化**：[提交 Feature Request](https://github.com/andabaoyue/AirDesk/issues/new?template=feature_request.yml)
* **使用答疑 / 实测成绩交流**：[GitHub Discussions](https://github.com/andabaoyue/AirDesk/discussions)
* **安全漏洞私密披露**：请勿直接发公开 Issue，请参阅 [SECURITY.md](SECURITY.md)

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
