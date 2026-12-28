<div align="center">

# AirDesk

**Low-latency WebRTC remote desktop with a built-in MCP bridge for AI agents.**

Windows & macOS Host/Viewer · Android APK & Web PWA · Built-in or Self-Hosted Relay · Zero Kernel Drivers

[![Release](https://img.shields.io/github/v/release/andabaoyue/AirDesk?style=flat-square&color=2F6FEB)](https://github.com/andabaoyue/AirDesk/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/andabaoyue/AirDesk/ci.yml?style=flat-square&label=CI)](https://github.com/andabaoyue/AirDesk/actions/workflows/ci.yml)
![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Android%20%7C%20Web%20PWA-0EA5E9?style=flat-square)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E?style=flat-square)](LICENSE)
[![Downloads](https://img.shields.io/github/downloads/andabaoyue/AirDesk/total?style=flat-square&color=64748B)](https://github.com/andabaoyue/AirDesk/releases)

**English** · [简体中文](README.zh-CN.md) · [Download Latest](https://github.com/andabaoyue/AirDesk/releases/latest) · [Architecture](docs/architecture.md) · [Self-Hosting](docs/self-hosting.md)

</div>

<p align="center">
  <img src="docs/assets/hero-showcase.png" alt="AirDesk v0.33.0 Desktop and Android Showcase" width="100%" />
</p>

AirDesk is an open-source remote desktop built for personal machines and AI-assisted workflows. It streams your screen over hardware-accelerated WebRTC (H.264 / H.265) with zero kernel drivers, connects directly over LAN, phone hotspot, USB, or Tailscale without a cloud server, and exposes a local MCP server so tools like Claude Code and Cursor can operate your remote machine without SSH.

## Why AirDesk?

| Feature | AirDesk | RustDesk | Parsec / Moonlight |
| :--- | :--- | :--- | :--- |
| Primary focus | Personal remote work & AI agent workflows | General remote support | Game streaming |
| Kernel drivers | **None** (no virtual display or kernel driver) | Optional drivers for some features | GPU / virtual display setup |
| Zero-server direct link | LAN, phone hotspot, USB (`47820`), Tailscale | Relay or manual direct IP | LAN / VPN |
| Relay setup | Built-in managed relay (Tailscale Funnel + Cloudflare TURN GUI), or Docker | Self-hosted server stack | Cloud-managed / local |
| Mobile ergonomics | Split touchpad, shortcut bar, portrait cursor avoidance | Basic touch controls | Landscape / gamepad focus |
| AI agent bridge | **Local MCP Server + `confirm` approval + E2EE WSS fallback** | None | None |

## What It Does

### 1. Three Ways to Connect
- **LAN, Phone Hotspot, or USB**: The desktop host runs a built-in HTTP/WS/UDP signaling service on port `47820`. No internet connection or cloud account is required. Android enumerates interfaces directly (`wlan2`, `ap0`, `rndis0`, `adb reverse`) so hotspots and USB tethering work out of the box.
- **Tailscale / ZeroTier**: Detects `100.64.0.0/10` and `fd7a:115c:a1e0:*` addresses automatically while filtering out local proxy virtual adapters.
- **Built-in Managed Relay or Self-Hosted Docker Relay**: Run the bundled relay directly inside the desktop app (`127.0.0.1:47821`, zero external Node setup), paired with built-in Tailscale Funnel (isolated ports `8443`/`10000`, never touching `443`) or a reverse proxy to expose it externally. Includes GUI Cloudflare Realtime TURN setup (credentials encrypted via Electron `safeStorage`) and `airdesk-relay://v1/` one-click share links—or deploy `airdesk-relay-server` on your own server with Docker Compose.

### 2. Desktop-to-Desktop & Mobile Control
- **Dual-Mode Engines (`Cruise` / `Mach`)**: Switch between **Cruise** (bandwidth-saving weak-network engine with ABR downscaling, lightweight client GPU CAS sharpening on WebGL2/Impeller, 2s static-frame 1:1 clarity boost with `<50ms` input wake, and dual-end hardware-gated smart HEVC) and **Mach** (1:1 native resolution lock, up to 60/90/120fps matching host display refresh rate, 20–100 Mbps bitrate tuning, cellular/TURN traffic guard, and **Mach Phase 2 native pipeline**: Windows C++20 DXGI + D3D11 VideoProcessor + MF HW MFT 4:2:0 Sidecar over `mach-video` AMF1 DataChannel feeding Desktop WebCodecs `<canvas>` or Android `MediaCodec` + `SurfaceProducer`, with 4:4:4 protocol negotiation slots reserved, live HUD pipeline badges, and `<1s` transparent fallback to WebRTC) via the slash-split circle switcher in Settings, or switch live mid-session in ~1s without re-authenticating.
- **Low-latency video**: Hardware H.264/H.265 negotiation, zero-buffer `playout-delay` hints, ABR resolution downscaling + jitter-buffer self-healing on weak links, and automatic Windows animation suppression while streaming.
- **Driverless resolution matching**: Switch the host's physical display resolution from desktop or Android to match your client screen, backed by a 15-second auto-rollback safety timer and zero virtual display drivers.
- **Desktop shortcuts & peripherals**: Fullscreen system-key capture (`Alt+Tab`, `Win+D`, `Ctrl+Shift+Esc`, `Ctrl+Alt+Del`), multi-monitor hotkeys (`Ctrl+Alt+Shift+1~9`), and mouse side buttons (`x1`/`x2`). *(Note: `Ctrl+Alt+Del` and UAC prompts require the optional Windows `SYSTEM` input service.)*
- **Phone-first touch, tablet split-pane & peripherals**: Direct touch, split touchpad (Drag Lock, dedicated vertical scroll strip, left-handed toggle), customizable floating shortcut bar, portrait emergency mode (soft keyboard auto-shifts the cursor into view), and Neutral Obsidian / Clean Paper light & dark themes. On Android tablets (`≥ 720dp`), Home and Settings automatically switch to responsive two-pane layouts (falling back cleanly in narrow split-screen), the stage drawer floats on the right (`388dp`), Mach defaults to `60 Mbps` for new tablet installs, and external keyboards/mice support `KEYCODE_BACK → Escape`, cross-platform `Cmd ↔ Ctrl` remapping (auto-detected via `hostPlatform`), horizontal scroll (`AXIS_HSCROLL`), and Pointer Capture side buttons.
- **macOS Apple Silicon support**: Native `arm64` `.dmg` packaging, integrated `hiddenInset` titlebar synced with light/dark theme, in-app Screen Recording & Accessibility permission guide card with live re-check (`AXIsProcessTrusted` + `CGEventTap` recovery), independent left/right modifier key tracking with multi-display `CGDisplayBounds` clamping, ProMotion 120Hz & VideoToolbox H.264/HEVC encoding, and experimental macOS 14.2+ desktop audio loopback with graceful video-only fallback.

### 3. Built-in Bidirectional MCP Servers for AI Agents
- **Headless `data_only` mode**: Open an encrypted WebRTC DataChannel without starting video capture—minimal battery/bandwidth usage and unaffected by lock screens. Upgrade to live video in place at any time without dropping running tasks.
- **Forward Desktop MCP (`127.0.0.1:47830`, `airdesk-remote`)**: Start the viewer's local Streamable HTTP MCP server (or bridge via `airdesk-mcp-stdio.mjs`) to give Claude Code, Cursor, or Claude Desktop 10 structured remote desktop tools: system info, directory listing, paginated file read/write/edit, command execution, background jobs, and on-demand screenshots.
- **Reverse Mobile MCP (`127.0.0.1:47831`, `airdesk-mobile`, `v0.33.0`)**: Physically isolated from port `47830`, lets a PC coding agent operate a connected Android phone/tablet in reverse over the encrypted `agent-rpc` DataChannel via 16 structured `mobile_*` tools (Tier 1 `Download/AirDesk` sandbox, clipboard, URL, notifications + Tier 2 Accessibility UI tree, Android 11+ zero-prompt screenshots with `FLAG_SECURE` blocking, gestures, Unicode input, and app launch). Defaults to `off` on Android with serialized `confirm` approval cards, sensitive-window/authenticator blocking, background draggable E-Stop pill, and 30-minute `full` auto-downgrade.
- **E2EE WSS fallback**: When WebRTC UDP is blocked on strict networks, MCP tool calls and on-demand single-frame screenshots fall back over an end-to-end encrypted WebSocket channel (`X25519 + HKDF-SHA256 + AES-256-GCM`).
- **4-tier permissions & live kill switch**: Host and Android both default to `off` (`off` / `readonly` / `confirm` / `full`), with `ephemeral` sessions hard-locked to `off`. In `confirm` mode, reads auto-pass while writes/interactions trigger a 25-second approval card, backed by one-click emergency stop and redacted audit logs.

### 4. Everyday Utilities & Privacy
- **In-memory PNG clipboard**: Copy screenshots across desktop and Android over the DataChannel (8 MB cap, PNG header check, zero temp files on desktop).
- **Windows Privacy Screen**: Blank the physical host monitor on Windows 10 2004+ (`WDA_EXCLUDEFROMCAPTURE`) while keeping the remote stream clear, backed by 6 automatic exit triggers (moving the local mouse, `Ctrl+Alt+Esc`, UAC/lock screen, read-only switch, disconnect, or exit).
- **Wake-on-LAN & True Sleep**: Auth-gated MAC delivery (virtual NICs filtered out) paired with Windows `SetSuspendState` sleep and remote lock so WoL stays reliable.
- **Bidirectional file transfer & sanitized diagnostics**: Transfer files via WebRTC DataChannel or LAN HTTP (Android saves to `Download/AirDesk`), and export a one-click redacted diagnostic bundle when troubleshooting.

<details>
<summary><strong>Technical details, architecture diagram & current testing boundary</strong></summary>

```mermaid
flowchart LR
    subgraph Client["Client (Desktop Viewer / Android APK / Web PWA)"]
        UI["Canvas · Touchpad · Shortcuts · Local MCP"]
        RTC_C["WebRTC Receiver (H.264/HEVC · Playout=0)"]
    end

    subgraph Signaling["Signaling (Media stays end-to-end encrypted)"]
        LOCAL["Built-in Local Signaling (HTTP/WS/UDP :47820)"]
        RELAY["Built-in Managed Relay / airdesk-relay-server (WSS + ICE)"]
    end

    subgraph Host["Desktop Host (airdesk-desktop-host · Electron)"]
        CAP["desktopCapturer + Hardware Encoder"]
        MAIN["Main Process Auth, Path & Input Policy"]
        HELPER["Win/Mac Native Helper (Optional SYSTEM Service)"]
    end

    Client <-->|"Pairing / SDP / ICE / E2EE MCP Fallback"| Signaling
    Signaling <-->|"Approval / SDP / ICE / E2EE MCP Fallback"| Host
    CAP -->|"DTLS-SRTP Media"| RTC_C
    UI <-->|"SCTP ctrl / input / file-transfer"| MAIN
    MAIN -->|"Validated Injection"| HELPER
```

**Verified on real hardware**:
- LAN Wi-Fi, phone hotspot, and Tailscale connections across Windows desktop-to-desktop and Android (`v0.23.0`).
- Driverless resolution switching with 15s rollback, fullscreen system-key lock, privacy screen, in-memory image clipboard, headless `data_only` mode with in-place video upgrade, local MCP (`confirm` approval + E2EE WSS fallback + `airdesk-mcp-stdio.mjs`), and built-in managed relay.
- Protocol v2 contract checks, cross-platform UI static lint gate (`protocol/lint-ui.mjs`), desktop tests, and Flutter unit tests on CI.

**Community testing welcome**:
- Self-hosted public relay (`airdesk-relay-server` + `coturn` / Cloudflare TURN) passes automated protocol smoke tests and welcomes broader real-world symmetric NAT, CGNAT, GPU driver, and Android device reports.

</details>

## Quick Start

### 1. Download Prebuilt Binaries
Grab the latest release from [GitHub Releases](https://github.com/andabaoyue/AirDesk/releases/latest):
- **Windows**: `AirDesk.Host.Setup.<version>.exe` (installer) or `AirDesk.Host-<version>-win.zip` (portable)
- **macOS (Apple Silicon)**: `AirDesk.Host-<version>-arm64.dmg`
- **Android**: `airdesk-v<version>-arm64-v8a.apk` (or open the host's built-in Web PWA from any mobile browser)

> **Windows Hotspot / LAN tip**: Windows treats phone hotspots as a Public Network. On first launch, click **Allow Port 47820** in the app (or allow TCP/UDP `47820` in Windows Defender Firewall).

### 2. Connect in Under a Minute
1. Open AirDesk on the host PC and start hosting.
2. On another desktop or your Android phone, pick the discovered host on LAN/Tailscale (or import an `airdesk-relay://v1/` share link) and sign in with the 6-digit pairing code—or set an unattended password / 7-day trusted device for direct reconnection without re-entering codes.
3. *(Optional)* To connect an AI coding tool, set MCP permission on the host (`readonly`, `confirm`, or `full`), turn on the local MCP server in the desktop viewer, and point Cursor or Claude Code at the generated local URL or `airdesk-mcp-stdio.mjs`.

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
| [airdesk-desktop-host/](airdesk-desktop-host) | Electron desktop host & viewer, Win/Mac native helpers, built-in signaling, managed relay & MCP | [Desktop README](airdesk-desktop-host/README.md) |
| [airdesk-android/](airdesk-android) | Flutter + native Kotlin Android client | [Android README](airdesk-android/README.md) |
| [airdesk-relay-server/](airdesk-relay-server) | Stateless WebSocket signaling and STUN/TURN credential server | [Relay README](airdesk-relay-server/README.md) |
| [docs/](docs) | Architecture, self-hosting guide, firewall & hardware codec troubleshooting | [Architecture](docs/architecture.md) · [Troubleshooting](docs/troubleshooting.md) |
| [SECURITY.md](SECURITY.md) | Threat model, UAC boundaries, and private vulnerability reporting | [Security Policy](SECURITY.md) |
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
