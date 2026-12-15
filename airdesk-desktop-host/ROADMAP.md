# AirDesk 迭代更新路线图 (Roadmap)

| 阶段 | 版本目标 | 状态 | 核心内容 |
| --- | --- | --- | --- |
| **P0：底层加固** | `v0.2.x` | ✅ 已完成 | `asarUnpack`、多屏 DPI/Retina 坐标映射、WebRTC 资源释放与 ICE 队列、Win/Mac 原生输入 Helper |
| **P1：桌面效率与本地直连** | `v0.3.x ~ v0.4.x` | ✅ 已完成 | 6 组全局快捷键 + 系统托盘常驻 + 内置本地信令（`47820` 热点扫码直连） + 物理鼠标接管优先 |
| **P2：低延迟画质与安全闭环** | `v0.5.x` | ✅ 已完成 | `ZeroPlayoutDelay`、H.264/HEVC 协商、自适应 `contentHint`、双向文件传输、按需桌面音频、可选 SYSTEM 提权服务、串流期窗口动画抑制与安全审计加固 |
| **P3：Android 原生控制端** | `v0.7.x` | ✅ 已完成 | Flutter + Kotlin 真无边框全屏、`MediaCodec` 硬解与 120Hz 触控板准星、USB/热点网卡枚举、外接键鼠 `Pointer Capture`、调试 HUD 与文件安全落盘 |
| **P4：GitHub 开源公测与跨端体验基线** | `v0.9.0 ~ v0.12.x` | ✅ 已完成 | MIT 开源、CI/Release 流水线、双模（临时协助 / 信任设备）会话隔离、独立桌面 Viewer 窗口、信任重连与凭证加密持久化 |
| **P5：AI Agent Bridge 与本地 MCP 闭环** | `v0.13.0 ~ v0.14.x` | ✅ 已完成 | 远端只读/全权限 AI 工具执行器、E2EE 端到端加密通道、本地 MCP Server 接入、隐私幕布、局域网设备发现与 Wake-on-LAN |
| **P6：广域网穿透与内置托管中继** | `v0.15.0 ~ v0.16.0` | ✅ 已完成 | NAT 诊断与 E2EE WSS 回退、Cloudflare TURN 动态凭据、一键分享口令（`airdesk-relay://`）、Host 实时 AI 审计流水与熔断、本机 `47821` 托管中继 + Tailscale Funnel 端口隔离检测 |
| **P7：审批可控与运维自检** | `v0.17.0` | ✅ 已完成 | 托管中继 UI 加密配置 Cloudflare TURN、AI 代理通道 `confirm` 逐条交互审批档、一键导出脱敏诊断包与单测零抖动加固 |
| **P7.5：精密工作台重塑与双主题** | `v0.18.0` | ✅ 已完成 | Operate Shell 侧栏工作台、暖黑曜石/日光纸感双主题、Windows `titleBarOverlay` 融合标题栏、顶部 3 枚实时能力状态带与 4 格 KPI 遥测条 |
| **P8：双端深度操控闭环** | `v0.20.0 ~ v0.21.0` | ✅ 已完成 | Android `v0.20.0` 硬编保活/分体触控板/竖屏避让；Desktop `v0.21.0` 全屏系统键锁定、无驱动动态分辨率匹配、多屏热键与侧键、中继批量探活、远程电源（真睡眠/锁屏/重启）闭环、HUD 本地音量滑块与焦点剪贴板同步 |
| **P9：正式稳定版** | `v1.0.0` | 📋 规划中 | 基于社区实测完成多端兼容性打磨、公网中继大规模稳定性验证、正式签名发布与国际化（EN/ZH）完善 |

> 详细架构与排障说明见仓库文档：[docs/architecture.md](../docs/architecture.md) · [docs/self-hosting.md](../docs/self-hosting.md) · [docs/troubleshooting.md](../docs/troubleshooting.md)
