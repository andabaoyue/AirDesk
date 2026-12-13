# AirDesk 首次跨公网远程实战复盘与后续版本兼容规划（2026-12-13）

> **背景**：本次为 AirDesk (`v0.14.0`) 首次真实跨运营商公网远程实战（主控端：中国移动宽带 + Clash Verge 代理环境；被控端：异地家用宽带 Windows 10，无公网 IPv6、无 Google 代理环境）。  
> **结果**：公网信令（Tailscale Funnel + 独立 `airdesk-relay-server`）、配对审批、7 天免密凭证与 SDP 协商全部打通；WebRTC 媒体面受限于「运营商对称 NAT + 无 TURN 中继」未能直连出画面；最终通过复用已畅通的公网 HTTPS/WSS 通道完成远程诊断与磁盘清理，验证了 **WSS 降级通道用于 AI 远程排障** 的极高实战价值。

---

## 一、实战链路复盘：哪些通了，卡在哪里？

```mermaid
flowchart LR
    A["1. 公网 WSS 信令\nTailscale Funnel :8443\n-> airdesk-relay-server"]
    B["2. 6位配对码 / 审批\n+ 7天免密凭证持久化"]
    C["3. WebRTC SDP 协商\n+ 画面轨建立"]
    D["4. WebRTC UDP ICE 打洞\n移动对称 NAT vs 家用 NAT\n(无 TURN / 无双端 IPv6)"]
    E["5. 复用已通 HTTPS/WSS 通道\n完成远程文件读取与系统排障"]

    A -- "✅ 畅通" --> B -- "✅ 畅通" --> C -- "❌ 卡在 0fps / 重建通道" --> D
    A -. "✅ 实战验证可用" .-> E
```

---

## 二、本次实战暴露的 7 个真实问题（按严重度分级）

### P0｜代码级 Bug（下个补丁版 `v0.14.1` 必须立即修复）

#### 1. 控制端「公网中继地址」未自动补全 `/ws/signaling`
- **现象**：被控端在 [host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L1708) 填写 `https://relay.example.com:8443` 时，程序会自动拼接 `/ws/signaling`；但控制端 [viewer-protocol.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/viewer-protocol.mjs#L77-L85) 的 `normalizeSignalingWsUrl()` 在 `mode === 'relay'` 时仅将 `https://` 转为 `wss://`，**未补全 `/ws/signaling` 路径**。导致用户按文档或同一格式填写后，服务端直接拒连，控制端报错「无法连接到目标电脑信令端口」。
- **兼容/修复方案**：
  - 在 `normalizeSignalingWsUrl()` 的 `relay` 分支解析 `URL`：当 `pathname` 为空或 `/` 时自动补齐 `/ws/signaling`；已有自定义路径（如反向代理子路径 `/airdesk/ws/signaling`）则保持原样。
  - 在 `airdesk-desktop-host/test/` 中补充 `https://host:8443`、`wss://host:8443/`、`wss://host:8443/ws/signaling` 等回归测试用例。

#### 2. 独立远程窗口在「公网中继」模式下残留上次直连 IP 标题
- **现象**：[viewer.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L1786-L1802) 弹出独立远程窗口时，仍读取隐藏输入框 `#vHostIpInput` 中的历史直连 IP，且窗口标题按 `hostname || ip || hostId` 优先级拼接，导致在公网中继模式下，状态栏与窗口标题错误显示为上次的直连 IP（极易误导排障）。
- **兼容/修复方案**：
  - `mode === 'relay'` 时不透传 `ip`（置空），匹配历史主机仅按 `hostId` 或 `relayUrl + hostId`；
  - 窗口标题初始显示 `hostLabel || hostId || '公网中继连接中'`，收到 `client:approved` 后即时刷新为远端真实主机名。

---

### P1｜跨公网架构与穿透核心短板（`v0.15.0` 重点攻克）

#### 3. 中国移动等对称 NAT + 代理 TUN 虚拟网卡下，无 TURN 必然黑屏 `0fps` 且缺乏诊断提示
- **现象**：实测本机同一 UDP 端口访问 3 个国内 STUN 服务器映射到 3 个完全不同的公网端口（典型运营商级对称 NAT）；且开启 Clash/Mihomo TUN（`198.18.0.1` Fake-IP）时，Electron 收集到的 `srflx` 候选全部挂载在虚拟网卡上。在未配置 TURN 时，双方信令与审批均成功，但画面长期停在 `0fps` 并仅显示模糊提示「检测到网络波动，正在尝试无缝重建通道 (1/2)...」。
- **兼容/修复方案**：
  - **内置 NAT & ICE 自检诊断器**：
    - 建连超时（例如 `iceConnectionState` 超过 6 秒停在 `checking` / `failed`）时，自动汇总本地与远端候选类型（`host` / `srflx` / `relay`、是否含公网 IPv6、是否检测到 `198.18.x.x` 代理 Fake-IP 网卡、是否检测到对称 NAT），直接弹出明确排障提示（例如：「检测到本机为对称 NAT 且中继未配置 TURN，建议配置 TURN 中继或启用双方 IPv6」）。
  - **TURN 中继零门槛配置体验**：
    - 在 `airdesk-relay-server` 与桌面端「画质与网络」提供主流免费/低成本 TURN 的模板化接入说明与配置校验（支持 **Cloudflare Realtime TURN**、**Metered TURN**、自建 **coturn**，优先支持 `turn:...:443?transport=tcp` 与 `turns:` 以穿透对称 NAT 及代理 TUN）。
  - **代理 TUN 环境兼容提示**：检测到系统存在 `198.18.0.0/15` TUN 网卡且 P2P 失败时，提示用户检查代理 UDP 规则或使用系统代理/TURN。

#### 4. AI 远程代理通道（MCP / `agent-rpc`）强绑定 WebRTC DataChannel，无法降级走已通的 WSS
- **现象**：本次实战在画面打洞受阻后，尝试放弃视频、仅用 AirDesk 原生 MCP 读取远端文件排障；但由于 [agent-rpc.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/agent-rpc.mjs#L1-L15) 底层强依赖 WebRTC SCTP DataChannel，同样被 NAT 阻断。而随后复用已畅通的 `:8443` HTTPS/WSS 通道搭建临时只读/协助桥，全程毫秒级响应并顺利完成了文件排查与系统修复。
- **兼容/修复方案（`v0.15.0` 核心亮点）**：
  - **为 `agent-rpc` 增加端到端加密的 WSS Fallback 传输层**：
    - 在 `data_only` 模式下，或当 WebRTC ICE 失败/超时时，允许已信任的会话自动（或手动一键）降级为 **WSS 隧道转发 `agent-rpc` 帧**；
    - **隐私底线不降级**：Host 与 Viewer 在信令握手时通过 ECDH 协商会话密钥，所有 `agent-rpc` 负载使用 AES-256-GCM 端到端加密后再经 `airdesk-relay-server` 转发，中继服务器仅转发密文，无法窥探文件内容或命令输出；
    - 这样即使在最严苛的「双端对称 NAT + 无 TURN + 代理 TUN」环境下，**AI 远程读文件、查日志、执行受控诊断、抓单帧截屏（`remote_screenshot`）仍可 100% 稳定工作**。

#### 5. 内置本地信令（`lan-server`）与独立公网中继（`airdesk-relay-server`）混淆 & 报错不透明
- **现象**：
  - 用户易将公网反代（如 Tailscale Funnel）误指向其他本地服务或桌面端内置 `47820`（[lan-server.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/lan-server.cjs#L1024-L1039) 禁止非回环宿主注册）；
  - 当公网地址返回 `401`/`404`/`502` 或 `Forbidden` 时，Host 端仅反复显示「公网信令连接断开，N 秒后自动重连」，用户难以定位是地址填错、服务未启动还是密钥错误。
- **兼容/修复方案**：
  - **信令连通性一键预检**：在「信令服务地址」旁新增「测试连接」按钮，自动请求 `<url>/health`，回显服务类型（确认是 `airdesk-relay-server` 而非别的服务）、`requiresAccessKey`、`hasTurn` 及往返延迟；
  - **精细化错误反馈**：解析服务端 `error` 消息与 HTTP 握手状态码，对 `401/403`（密钥错）、`404`（非 AirDesk 服务）、`502`（后端中继未运行）立即停止无意义重连并给出中文修复指引；
  - **国内友好默认 STUN 池**：调整 [server.mjs](file:///d:/GAME/desktop/airdesk-relay-server/server.mjs#L6-L9) 默认 `DEFAULT_STUN_URLS`，优先配置国内可达节点（如 `stun:stun.miwifi.com:3478`、`stun:stun.chat.bilibili.com:3478`、`stun:stun.hitv.com:3478`），避免国内无代理被控端在 `stun.l.google.com:19302` 上白白等待超时。

---

### P2｜交互体验与首次跨网引导优化（`v0.15.x` / `v0.16.0`）

#### 6. 中继访问密钥输入框藏得太深
- **现象**：[index.html](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L923-L932) 中 `relayAccessKey` 隐藏在折叠抽屉「高级 NAT 穿透与双模网络」内，被控端首次配置极易找不到或漏填。
- **改进方案**：
  - 切换为「自定义远程 WSS 信令」时，将 `中继访问密钥 (RELAY_ACCESS_KEY)` 直接显示在「信令服务地址」正下方；
  - 若 `/health` 预检返回 `requiresAccessKey: true` 且密钥框为空，自动标黄提示必填。

#### 7. 首次跨网连接引导 & 一键分享配置
- **现象**：控制端默认验证方式是「自动免密」，首次连接陌生主机必先报错「尚未保存免密凭证」再手动改选「6 位配对码」；同时朋友端配置地址+密钥+放行防火墙步骤较多。
- **改进方案**：
  - 控制端检测到所选 `hostId` 本地无有效免密凭证时，自动将验证方式切换为「6 位配对码（配对并信任）」；
  - 中继服务侧/主控端支持生成**一键配置口令（如 `airdesk-relay://...` 文本串）**，朋友复制粘贴一次即可自动填好「自定义远程 WSS 信令 + 地址 + 密钥」并触发连接；
  - 桌面端可选集成「一键托管独立中继模式」（自动挑空闲端口如 `47821` 避免与本地 `47820` 冲突，并自动检测本机 Tailscale Funnel 可用端口 `8443` / `10000`，避免误碰 `443` 端口上的其他服务）。

---

## 三、建议版本迭代路线图

| 版本 | 主题 | 核心交付项 | 对应痛点 |
|---|---|---|---|
| **`v0.14.1`**（热修） | 跨公网连接体验止血 | 1. 修复 `normalizeSignalingWsUrl` 漏补 `/ws/signaling`<br>2. 修复中继模式独立窗口标题残留直连 IP<br>3. `DEFAULT_STUN_URLS` 替换为国内多节点池<br>4. 将 `relayAccessKey` 移出折叠抽屉直出显示 | #1, #2, #5, #6 |
| **`v0.15.0`**（重点） | 弱网可诊断 + AI MCP 永不失联 | 1. **AI MCP (`agent-rpc`) 支持 E2EE WSS 降级通道**（无 TURN/对称 NAT 下照常读文件、查日志、单帧截屏）<br>2. **信令 `/health` 一键测试 + 精确错误码指引**<br>3. **WebRTC ICE / NAT 诊断面板**（自动识别对称 NAT、Fake-IP TUN、缺 TURN、缺 IPv6）<br>4. 首次连接无凭证时自动默认「6 位配对码」 | #3, #4, #5, #7 |
| **`v0.16.0`**（进阶） | 零门槛公网部署与 TURN 集成 | 1. TURN 一键接入向导（Cloudflare Realtime / Metered / 自建 coturn，优先 TCP 443）<br>2. 桌面端内置「一键本机公网中继 + Tailscale Funnel 端口隔离检测」<br>3. 一键复制/导入「公网中继配置口令」 | #3, #5, #7 |

---

## 四、附：本次实战的附带环境经验（写入 `troubleshooting.md` 参考）

1. **Clash Verge 开启系统代理报 `0x80070057（参数错误）`**：Windows WinINET 的 `ProxyOverride` 不允许斜杠 CIDR 写法（如 `100.64.0.0/10`），仅支持通配符（如 `100.*`）；清理绕过列表中的 CIDR 项即可恢复。
2. **Tailscale Funnel 多服务端口隔离**：若 `443` 已被本机其他服务占用，可通过 `tailscale funnel --bg --https=8443 http://127.0.0.1:47821` 独立暴露 AirDesk 中继，切忌使用 `tailscale funnel reset`。
3. **精简版 Windows 10 无法安装 Microsoft Store 应用（如 OpenAI Codex 桌面端）**：若出现 `找不到适用的应用许可证` 且商店/`winget` 卡死，优先检查 `DoSvc` / `BITS` 服务是否被精简删毁、`EnableLUA` 是否为 `0`，以及系统区域与 UWP 本地代理回环豁免。
