<div align="center">

# AirDesk

**Zero-driver low-latency remote desktop with bidirectional Desktop & Android MCP servers for AI agents.**

Windows & macOS Host/Viewer · Android Phone/Tablet & Web PWA · Built-in or Self-Hosted Relay · 26 MCP Tools

[![Release](https://img.shields.io/github/v/release/andabaoyue/AirDesk?style=flat-square&color=2F6FEB)](https://github.com/andabaoyue/AirDesk/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/andabaoyue/AirDesk/ci.yml?style=flat-square&label=CI)](https://github.com/andabaoyue/AirDesk/actions/workflows/ci.yml)
![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Android%20%7C%20Web%20PWA-0EA5E9?style=flat-square)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E?style=flat-square)](LICENSE)
[![Downloads](https://img.shields.io/github/downloads/andabaoyue/AirDesk/total?style=flat-square&color=64748B)](https://github.com/andabaoyue/AirDesk/releases)

**English** · [简体中文](README.zh-CN.md) · [Download Latest](https://github.com/andabaoyue/AirDesk/releases/latest) · [Changelog](CHANGELOG.md) · [Architecture](docs/architecture.md) · [Self-Hosting](docs/self-hosting.md)

</div>

<p align="center">
  <img src="docs/assets/hero-showcase.png" alt="AirDesk v0.33.0 Desktop and Android Showcase" width="100%" />
</p>

AirDesk is an open-source remote desktop built for personal multi-device work and AI coding workflows.

Video streams over hardware-accelerated WebRTC (H.264 / H.265) or a native Windows C++20 sidecar with zero virtual display drivers and zero kernel drivers. Connect directly over LAN, phone hotspot, USB tethering, or Tailscale—no cloud account required. Both ends also ship physically isolated local MCP servers: let Cursor or Claude Code operate a remote desktop without SSH (`:47830`), or let a PC coding agent operate a connected Android phone/tablet in reverse (`:47831`).

## Why AirDesk?

| Feature | AirDesk | RustDesk | Parsec / Moonlight |
| :--- | :--- | :--- | :--- |
| Primary focus | Personal remote work + bidirectional Desktop & Android AI workflows | General remote support | Game streaming |
| Kernel drivers | **None** (no virtual display or kernel driver) | Optional drivers for some features | GPU / virtual display setup |
| Zero-server direct link | LAN, phone hotspot, USB (`:47820`), Tailscale | Relay or manual direct IP | LAN / VPN |
| Relay setup | Built-in managed relay (Tailscale Funnel + Cloudflare TURN GUI), or Docker | Self-hosted server stack | Cloud-managed / local |
| Mobile & tablet ergonomics | Split touchpad, shortcut bar, portrait keyboard avoidance, tablet two-pane + auto key remap | Basic touch controls | Landscape / gamepad focus |
| AI agent bridge | **Bidirectional local MCP** (Desktop `:47830` 10 tools + Android `:47831` 16 tools, with approval & E-Stop) | None | None |

## What It Does

### 1. Bidirectional AI MCP: Control Remote PCs, or Let Your PC Agent Control Android

Both local Streamable HTTP MCP servers run on separate loopback ports with independent 256-bit Bearer tokens, binding strictly to `127.0.0.1` and rejecting non-loopback `Host` headers or any `Origin` header.

- **Forward Desktop MCP (`127.0.0.1:47830` · `airdesk-remote` · 10 tools)**
  - Start it from the desktop viewer (or bridge via `airdesk-mcp-stdio.mjs`) so Cursor, Claude Code, or Claude Desktop can inspect system info, list directories, read/write/edit files, run commands/background jobs, and take on-demand screenshots (with `crop` region support to save vision tokens)—without setting up SSH.
  - **Headless `data_only` mode**: Keep an encrypted DataChannel open with zero video capture and no lock-screen restriction; upgrade to live video in place whenever you need to watch the screen.
  - **E2EE WSS fallback**: When strict networks block WebRTC UDP, MCP tool calls and single-frame screenshots fall back over end-to-end encrypted WebSocket (`X25519 + HKDF-SHA256 + AES-256-GCM`).
  - **Human-in-the-loop guardrails**: Full-text scrollable `confirm` dialogs with line-level diffs and high-risk command highlights, 4 workspace policy presets, shell command prefix allowlists (blocking `;`, `|`, `&&`, `$(` chaining), and automatic AI pause the moment you touch the physical mouse.

- **Reverse Mobile MCP (`127.0.0.1:47831` · `airdesk-mobile` · 16 `mobile_*` tools)**
  - Start it on the desktop host so your local PC coding agent can operate a connected Android phone or tablet over the existing encrypted `agent-rpc` DataChannel.
  - **Tier 1 App Sandbox (8 tools, no Accessibility required)**: device status, `Download/AirDesk` sandbox file listing/read/write (blocking `..` traversal and escaping symlinks), clipboard get/set, `http/https`-only URL opening, and local notifications.
  - **Tier 2 UI Automation (8 tools)**: compact `<60KB` Accessibility UI tree (password fields redacted), zero-prompt Android 11+ screenshots (blocking `FLAG_SECURE` screens with `ERR_SECURE_SURFACE`, with `MediaProjection` fallback on older versions), tap/long-press/swipe, Unicode `ACTION_SET_TEXT`, global nav keys, app launch, and launchable app inventory.
  - **Safety controls**: Defaults to `off` on Android and hard-locked `off` for `ephemeral` sessions; serialized 25-second `confirm` approval cards (overlay or Heads-up notification in background); all-window blocking of password managers, authenticators, system permission dialogs, and AirDesk itself; one-tap draggable E-Stop pill; and 30-minute auto-downgrade from `full` back to `confirm`.

### 2. Dual Streaming Engines: Cruise & Mach

Switch engines from the slash-split circle in Settings, or switch live mid-session in ~1s without re-authenticating.

- **Cruise — Low bandwidth, weak-network resilience, daily work**
  - Defaults to universal `H.264`, with a two-state toggle for `Prefer HEVC` (enabled only when both ends pass hardware codec checks).
  - Lightweight client GPU CAS sharpening (WebGL2 on desktop / Impeller on Android), 2s static-frame clarity boost with `<50ms` input wake, ABR resolution downscaling + two-stage jitter-buffer recovery, and a 4-stage latency HUD (network / encode / buffer / decode).
  - Real-device benchmark (RTX 5080, 2560×1600): `57–61fps` at `28–32ms` end-to-end latency.

- **Mach — 1:1 native resolution, high refresh rate, high bitrate**
  - Locks 1:1 native resolution with 60/90/120fps matching the host display, 20–100 Mbps bitrate presets, and cellular/TURN traffic guards.
  - Windows hosts ship a zero-driver C++20 native sidecar (DXGI Desktop Duplication + D3D11 + Media Foundation HW MFT) streaming over `mach-video` AMF1 to Desktop WebCodecs `<canvas>` or Android `MediaCodec`; any fault falls back transparently to WebRTC in `<1s`.

### 3. Three Ways to Connect

- **LAN, Phone Hotspot, or USB**: The desktop host runs built-in HTTP/WS/UDP signaling on `:47820`. Android enumerates `wlan2`, `ap0`, `rndis0`, and `adb reverse` directly so hotspots and USB tethering work with zero cellular data.
- **Tailscale / ZeroTier**: Automatically picks up `100.64.0.0/10` and `fd7a:115c:a1e0:*` addresses while filtering out local proxy virtual adapters.
- **Built-in Managed Relay or Self-Hosted Docker Relay**: Run the bundled relay inside the desktop app (`127.0.0.1:47821`, zero external Node setup) with built-in Tailscale Funnel (isolated `8443`/`10000` ports, never touching `443`), GUI Cloudflare Realtime TURN configuration (encrypted via Electron `safeStorage`), and `airdesk-relay://v1/` share links—or deploy `airdesk-relay-server` on your own VPS via Docker Compose.

### 4. Platform Ergonomics & Zero-Cloud Utilities

- **Windows Host**: Driverless physical resolution matching with a 15-second auto-rollback timer, fullscreen system-key capture (`Alt+Tab`, `Win+D`, `Ctrl+Shift+Esc`, `Ctrl+Alt+Del`), `Ctrl+Alt+Shift+1~9` display switching, mouse side buttons (`x1`/`x2`), Windows 10 2004+ Privacy Screen (`WDA_EXCLUDEFROMCAPTURE` with 6 automatic exit triggers), Wake-on-LAN, and true sleep (`SetSuspendState`). *(Note: `Ctrl+Alt+Del` and UAC prompts require the optional Windows `SYSTEM` input service.)*
- **macOS (Apple Silicon)**: Native `arm64` `.dmg`, theme-synced `hiddenInset` titlebar, live Screen Recording & Accessibility permission re-check without restart, independent left/right modifier tracking, ProMotion 120Hz + VideoToolbox hardware encoding, and experimental macOS 14.2+ desktop audio loopback.
- **Android Phone & Tablet**: Direct touch, split touchpad (Drag Lock, vertical scroll strip, left-handed toggle), floating shortcut bar, and portrait cursor avoidance above the soft keyboard. Tablets (`≥ 720dp`) switch to two-pane Home/Settings layouts and a `388dp` floating stage drawer (falling back cleanly in narrow split-screen), with external keyboard `Esc` protection, automatic `Cmd ↔ Ctrl` remapping based on `hostPlatform`, and Pointer Capture horizontal scroll/side buttons.
- **Everyday tools**: In-memory PNG image clipboard (8 MB cap, zero temp files on desktop), bidirectional file transfer (Android saves to `Download/AirDesk`), built-in GitHub Releases update checker, AES-256-GCM + scrypt encrypted config backup/migration, and one-click redacted diagnostics.

<details>
<summary><strong>Architecture diagram & real-device test record</strong></summary>

```mermaid
flowchart LR
    subgraph Client["Client (Desktop Viewer / Android Phone & Tablet / Web PWA)"]
        V_UI["Canvas · Touchpad · WebCodecs / MediaCodec"]
        V_MCP["Forward Desktop MCP (:47830 · 10 tools)"]
        M_EXEC["Android Reverse Executor (Tier 1 Sandbox + Tier 2 Accessibility)"]
    end

    subgraph Signaling["Signaling (Media & control stay end-to-end encrypted)"]
        LOCAL["Built-in Local Signaling (HTTP/WS/UDP :47820)"]
        RELAY["Built-in Managed Relay (:47821) / Docker Relay (WSS + ICE)"]
    end

    subgraph Host["Desktop Host (airdesk-desktop-host · Electron)"]
        CAP["Cruise WebRTC / Mach C++20 Native Sidecar"]
        MAIN["Main Process Policy & Desktop Agent Executor"]
        H_MCP["Reverse Mobile MCP (:47831 · 16 tools)"]
        HELPER["Win/Mac Native Input Helper (Optional SYSTEM Service)"]
    end

    Client <-->|"Pairing / SDP / ICE / E2EE WSS Fallback"| Signaling
    Signaling <-->|"Approval / SDP / ICE / E2EE WSS Fallback"| Host
    CAP -->|"DTLS-SRTP / mach-video AMF1"| V_UI
    V_MCP <-->|"agent-rpc (PC -> PC)"| MAIN
    H_MCP <-->|"agent-rpc (PC -> Android)"| M_EXEC
    V_UI <-->|"ctrl / input / file-transfer"| MAIN
    MAIN -->|"Validated Injection"| HELPER
```

**Verified on real hardware**:
- **Transport**: LAN Wi-Fi, phone hotspot, USB, Tailscale, and built-in managed relay across Windows desktop-to-desktop and Android phone/tablet.
- **Cruise & Mach (`v0.28.2` / `v0.32.0`)**: RTX 5080 2560×1600 Cruise measured at `57–61fps` and `28–32ms` E2E; Windows C++20 Mach Phase 2 sidecar frame delivery, HUD pipeline badges, and `<1s` fallback verified.
- **Bidirectional AI MCP (`v0.30.0` / `v0.33.0`)**: Forward Desktop MCP (`:47830`, diff approval, E2EE WSS fallback, `airdesk-mcp-stdio.mjs`) verified; Reverse Mobile MCP (`:47831`) passed `13/13` wireless E2E checks on Xiaomi 13 (Android 16 / SDK 36: `mobile_info` 23ms, file R/W 28–86ms, UI tree 230ms, zero-prompt screenshot 77ms, plus all 4 security blocks).
- **Automated CI gates**: Protocol v2 contract check (`protocol/verify-contracts.mjs`), cross-platform UI lint (`protocol/lint-ui.mjs`), Relay smoke tests (22/22), Desktop tests (20/20) + Win/macOS native helper builds, and Android `flutter analyze` + unit tests (123/123).

**Community testing welcome**:
- Self-hosted public relay (`airdesk-relay-server` + `coturn` / Cloudflare TURN) under symmetric NAT / CGNAT, plus broader GPU driver and Android device compatibility reports.

</details>

## Quick Start

### 1. Download Prebuilt Binaries

Grab the latest release from [GitHub Releases](https://github.com/andabaoyue/AirDesk/releases/latest):
- **Windows**: `AirDesk.Host.Setup.<version>.exe` (installer) or `AirDesk.Host-<version>-win.zip` (portable)
- **macOS (Apple Silicon)**: `AirDesk.Host-<version>-arm64.dmg`
- **Android**: `airdesk-v<version>-arm64-v8a.apk` (or open the host's built-in Web PWA from any mobile browser)

> **Windows Hotspot / LAN tip**: Windows treats phone hotspots as a Public Network. On first launch, click **Allow Port 47820** in the app (or allow TCP/UDP `47820` in Windows Defender Firewall).

### 2. Connect in Three Steps

1. Open AirDesk on the host PC and start hosting.
2. On another desktop or your Android phone, pick the discovered host on LAN/Tailscale (or import an `airdesk-relay://v1/` share link) and sign in with the 6-digit pairing code—or set an unattended password / 7-day trusted device for direct reconnection.
3. *(Optional)* Connect an AI coding agent:
   - **Control a remote PC**: Set MCP permission on the host (start with `confirm`), start the local MCP server in the desktop viewer (`:47830`), and paste the generated config into Cursor or Claude Code.
   - **Control a connected Android phone**: Enable **Reverse Mobile MCP** in Android AirDesk Settings (start with `confirm`; enable Accessibility for Tier 2 UI tools), start **Reverse Mobile MCP** on the desktop host (`:47831`), and paste the generated HTTP or stdio config into your local coding agent.

### 3. Build from Source or Self-Host the Relay

<details>
<summary><strong>Build Desktop Host / Android APK / Docker Relay from source</strong></summary>

**Desktop Host** (Node.js 18+; Windows needs built-in .NET 4.x `csc.exe`, macOS needs Xcode Command Line Tools `swiftc`):
```bash
cd airdesk-desktop-host
npm install
npm run prebuild:win   # macOS: npm run prebuild:mac
npm start

# Package standalone installer (Windows NSIS / macOS DMG)
npm run build:win      # macOS: npm run build:mac
```

**Android Client** (Flutter Stable + JDK 17 + Android SDK):
```bash
cd airdesk-android
flutter pub get
flutter build apk --release --split-per-abi --target-platform android-arm64
```

**Optional Self-Hosted Public Relay**:
```bash
cd airdesk-relay-server
cp .env.example .env
docker compose up -d --build
```
See [docs/self-hosting.md](docs/self-hosting.md) for Caddy/Nginx WSS reverse proxy and `coturn` setup.

</details>

## Repository Layout

| Directory / File | Description | Docs |
| :--- | :--- | :--- |
| [airdesk-desktop-host/](airdesk-desktop-host) | Electron desktop host & viewer, Win/Mac native helpers, C++20 Mach encoder sidecar, built-in signaling/relay & dual MCP | [Desktop README](airdesk-desktop-host/README.md) |
| [airdesk-android/](airdesk-android) | Flutter + native Kotlin Android phone/tablet client & Reverse Mobile MCP executor | [Android README](airdesk-android/README.md) |
| [airdesk-relay-server/](airdesk-relay-server) | Stateless WebSocket signaling and STUN/TURN credential server | [Relay README](airdesk-relay-server/README.md) |
| [docs/](docs) | Architecture, self-hosting guide, firewall & hardware codec troubleshooting | [Architecture](docs/architecture.md) · [Troubleshooting](docs/troubleshooting.md) |
| [SECURITY.md](SECURITY.md) | Threat model, UAC / Android sensitive-window boundaries, and private vulnerability reporting | [Security Policy](SECURITY.md) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contribution guide and local verification commands | [Contributing](CONTRIBUTING.md) |

## Feedback & Contributing

Real-world reports on public NAT traversal, GPU hardware encoders, and Android device compatibility are especially helpful:

- **Report a bug**: [Open a Bug Report](https://github.com/andabaoyue/AirDesk/issues/new?template=bug_report.yml) (include your OS/device model and a HUD telemetry screenshot if possible)
- **Request a feature**: [Open a Feature Request](https://github.com/andabaoyue/AirDesk/issues/new?template=feature_request.yml)
- **Questions & test results**: [GitHub Discussions](https://github.com/andabaoyue/AirDesk/discussions)
- **Security issues**: Please report privately following [SECURITY.md](SECURITY.md)

## License

Released under the [MIT License](LICENSE).

> **Character Portrait Assets Notice**: The bundled character portraits for **Chulan (初澜)** and **Hajimi (哈基米)** under `assets/modes/` are copyright-reserved by the author and are not covered by the MIT commercial redistribution grant (see `assets/modes/NOTICE.md`).
