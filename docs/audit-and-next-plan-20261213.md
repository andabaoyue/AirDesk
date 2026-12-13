# AirDesk `v0.14.1` / `v0.15.0` 审核报告与下一阶段增补方案（2026-12-13）

> **审核对象**：基于 [plan-wan-compat-v0.14.1-v0.15.0.md](file:///d:/GAME/desktop/docs/plan-wan-compat-v0.14.1-v0.15.0.md) 完成的当前工作区改动（12 个修改文件 + 2 个新模块 `ice-diagnostics.mjs`、`agent-wss-e2ee.mjs`）。  
> **自动化测试现状**：`protocol/verify-contracts.mjs`、`airdesk-relay-server`（12/12）、`airdesk-desktop-host` 全部通过（退出码 `0`）。  
> **审核结论**：**核心架构与密码学主干实现质量较高，但存在 2 个 P0 级线上必现功能缺陷与 3 个 P1 级安全/边界问题，建议先按第二部分完成 `v0.15.1` 返修，再按第三部分推进 `v0.16.0`。**

---

## 一、代码审核报告（亮点与缺陷清单）

### ✅ 做得好的地方
1. **模块拆分清晰、零外部依赖**：`ice-diagnostics.mjs` 与 `agent-wss-e2ee.mjs` 均为纯 ESM 模块，易于单测与复用。
2. **E2EE 主干密码学选型规范**：ECDH P-256 + HKDF-SHA256 双向独立密钥（`host->viewer` 与 `viewer->host` 分离）+ AES-256-GCM + AAD 绑定 `hostId|direction|seq` + GCM 验签通过后才推进 `lastRecvSeq` 防重放，且虚拟 Channel 零侵入复用了 `createAgentRpcTransport`。
3. **Phase 1 主路径扎实**：`normalizeSignalingWsUrl` 的 `/ws/signaling` 自动补全、国内 STUN 池替换、`/health` 探测字段与协议契约同步到位。

---

### ❌ 审核发现的问题（按严重度分级）

#### [P0-1] 公网中继「免密重连 / 固定密码」路径全部漏发 `capabilities`，导致 MCP 与 E2EE WSS 降级失效
- **位置**：
  - [airdesk-relay-server/server.mjs](file:///d:/GAME/desktop/airdesk-relay-server/server.mjs#L750-L761)（旧版信任 Token 自动重连）
  - [airdesk-relay-server/server.mjs](file:///d:/GAME/desktop/airdesk-relay-server/server.mjs#L946-L957)（`host:password_verified` 固定密码登录）
  - [airdesk-relay-server/server.mjs](file:///d:/GAME/desktop/airdesk-relay-server/server.mjs#L1007-L1020)（`host:token_verified` 7 天免密重连）
  - [airdesk-desktop-host/renderer/host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L2075-L2080)（`host:client_reconnected` 分支）
- **根因**：本次仅在「手动点同意」路径（`server.mjs:1052`、`host.js:2792`）加入了 `capabilities.agentBridge` 和 `capabilities.agentWssFallback`；而日常最高频的 **7 天免密重连** 与 **无人值守固定密码** 路径发出的 `client:approved` 完全不含 `capabilities`！
- **后果**：控制端在 [viewer.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L1659-L1665) 读到的 `agentBridge` 恒为 `'off'`，**免密/密码重连后 AI MCP 和 E2EE WSS 降级全部静默失效**。

#### [P0-2] ICE 诊断横幅在默认「独立远程窗口」模式下被 CSS 强制隐藏，用户根本看不到
- **位置**：
  - [airdesk-desktop-host/renderer/index.html](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L487)
  - [airdesk-desktop-host/renderer/index.html](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/index.html#L1097-L1103)
- **根因**：`#vIceDiagBanner`（含「切换纯数据 AI 通道 (WSS)」按钮）被放在了 `#tab-viewer` 的第一个表单 `.card` 中，而独立弹窗模式（默认勾选 `vPopoutModeCheck`）存在样式规则：
  ```css
  body.viewer-popout-mode #tab-viewer > .card:not(#viewerStageCard) { display: none !important; }
  ```
- **后果**：绝大多数用户走独立远程桌面窗口连接公网失败时，**完全看不到 NAT/ICE 诊断提示卡，也点不到切换 WSS AI 通道的按钮**。

#### [P1-1] 物理急停（`Ctrl+Alt+Esc`）与动态关闭 AI 通道时，Host 侧未销毁 `hostAgentWssE2ee`（安全缺陷）
- **位置**：
  - [airdesk-desktop-host/renderer/host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L3133-L3148)（`onEmergencyStop`）
  - [airdesk-desktop-host/renderer/host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L3504-L3525)（`agentBridgeModeSelect.onchange`）
- **根因**：
  1. 被控端按下物理急停 `Ctrl+Alt+Esc` 时，仅依赖 Viewer 侧收到 `session:permission_updated` 自觉关闭 E2EE 通道，**Host 侧自己没有关闭 `hostAgentWssE2ee`、没有 `detachChannel`、也没有把 `activeSessionCapabilities.agentBridge` 置回 `'off'`**。若对端篡改客户端忽略急停通知，仍可持续通过已打开的 WSS E2EE 通道执行命令。
  2. Host 用户在会话中把 `agentBridgeModeSelect` 切回 `'off'` 时，也未主动关闭 `hostAgentWssE2ee` 与同步 `agentWssFallback = false`。

#### [P1-2] 服务端缺失 `agentWssFallback` 能力闸门 + 限流阈值会导致大截图/大文件分片丢包 + E2EE 允许重复 `handleInit` 覆写密钥
- **位置**：
  - [airdesk-relay-server/server.mjs](file:///d:/GAME/desktop/airdesk-relay-server/server.mjs#L1141-L1205)
  - [airdesk-desktop-host/electron/modules/lan-server.cjs](file:///d:/GAME/desktop/airdesk-desktop-host/electron/modules/lan-server.cjs#L1380-L1445)
  - [airdesk-desktop-host/renderer/modules/agent-wss-e2ee.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/agent-wss-e2ee.mjs#L197-L265)
- **问题详情**：
  1. **缺能力闸门**：服务端转发 `agent:e2ee_*` 时只检查了 `isApprovedPair` 与 `!activeSessionEphemeral`，未检查 `room.activeSessionCapabilities?.agentWssFallback === true`——即使 Host 未开启 AI 通道，已批准客户端仍可向中继与 Host 灌入 60×96KB/s 垃圾密文帧。
  2. **双向共用 60 帧/秒硬顶会打断大响应分片**：`agent-rpc` 的单分片上限是 `16KB`，单次 1MB 的 `remote_screenshot` 或 `read_file` 会在 1 秒内发出约 65 个分片，触发 `room.agentE2eeBucket > 60` 后直接被丢弃，导致整个 RPC 重组卡死超时！且当前没有做发送端节流或按方向独立计数。
  3. **已打开通道允许重复 `handleInit` 重置序列号**：`handleInit()` 在 `readyState === 'open'` 时仍允许二次调用，会直接把 `sendSeq = 0; lastRecvSeq = 0` 并覆写密钥，可能破坏防重放单调性并打断在途帧。

#### [P1-3] Viewer 忽略了 `activeAgentWssSupported` 能力协商标志，且 WebRTC 恢复后存在双通道竞态
- **位置**：
  - [airdesk-desktop-host/renderer/viewer.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L807-L810)
  - [airdesk-desktop-host/renderer/viewer.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/viewer.js#L1086-L1145)
  - [airdesk-desktop-host/renderer/host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L2485)
- **根因**：
  1. `viewer.js` 解析并赋值了 `activeAgentWssSupported`，但后续触发器（4 秒定时器、ICE failed、手动按钮）全都没判断 `activeAgentWssSupported`，导致连接老版本（`v0.13` / `v0.14.0`）Host 时也会盲目发送 `agent:e2ee_init`。
  2. 若 WSS E2EE 已建立并正在跑 MCP 请求，随后 WebRTC `agentDc` 才延迟 `open`，`host.js:2485` 会直接覆盖 `hostAgentRpc.attachChannel(dc)` 而未优雅排空或关闭 `hostAgentWssE2ee`，造成两端传输不一致。

#### [P2] 两处边界小缺陷
1. **`host.js` 重启共享未清空 `relayFatalErrorMsg`**：在 [host.js](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/host.js#L1706) `startHostInner()` 开头应显式重置 `relayFatalErrorMsg = ''`，否则用户修好错误密钥重连时若在 `host:created` 前出现闪断会被旧致命错误拦住。
2. **`buildRelayHealthUrl` 丢失反向代理子路径**：[signaling-client.mjs](file:///d:/GAME/desktop/airdesk-desktop-host/renderer/modules/signaling-client.mjs#L209-L229) 使用 `${parsed.origin}/health`，与 `normalizeSignalingWsUrl` 支持 `/custom/ws/signaling` 子路径不一致；应剥离末尾 `/ws/signaling` 后拼接 `/health`（例如 `https://a.com/airdesk/ws/signaling` → `https://a.com/airdesk/health`）。

---

## 二、`v0.15.1` 审核返修执行清单（优先落地，再发布 `v0.15.0`）

请按以下 6 条逐项返修并补齐回归单测：

1. **打通免密与固定密码重连的 `capabilities` 传递（修 P0-1）**
   - `host.js`：`host:token_verified`、`host:password_verified` 回包及 `host:client_reconnected` 处理均附带当前 `{ fileTransfer: true, clipboardSync: true, agentBridge, agentWssFallback: agentBridge !== 'off' }`；
   - `server.mjs`（L751、L946、L1007）：把上述 `capabilities` 透传进 `client:approved` 并写入 `room.activeSessionCapabilities`；
   - `smoke.mjs` 新增测试：验证免密重连与固定密码登录下 `client:approved.capabilities.agentWssFallback === true` 且 E2EE 帧可正常转发。
2. **让独立远程桌面窗口可见 ICE 诊断浮层（修 P0-2）**
   - 在 `index.html` 的 `#viewerStageCard` 内部增加诊断浮层（或允许 `#vIceDiagBanner` 在 `viewer-popout-mode` 下以顶部悬浮卡片定位显示在 `#viewerStage` 上方，带关闭按钮、根因说明和「切换纯数据 AI 通道 (WSS)」按钮）。
3. **补齐 Host 侧急停与动态关闭权限硬切断（修 P1-1）**
   - `host.js` `onEmergencyStop`：立即执行 `activeSessionCapabilities.agentBridge = 'off'; activeSessionCapabilities.agentWssFallback = false; syncSessionCapabilitiesToMain(); hostAgentRpc.detachChannel('emergency_stop');` 并关闭/置空 `hostAgentWssE2ee`；
   - `agentBridgeModeSelect.onchange`：切回 `'off'` 时立即关闭 `hostAgentWssE2ee`、更新 `agentWssFallback = false` 并通知主进程。
4. **加固 E2EE 防重初始化、服务端闸门与分片速率（修 P1-2）**
   - `agent-wss-e2ee.mjs`：`handleInit()` 若 `readyState === 'open'` 直接抛出 `E2EE_ALREADY_INITIALIZED`；`decryptFrame()` 增加校验 `iv` 末 8 字节与 `msg.seq` 一致；
   - `server.mjs` & `lan-server.cjs`：转发 `agent:e2ee_*` 前强制校验 `room.activeSessionCapabilities && room.activeSessionCapabilities.agentWssFallback === true`；限流改为**按方向独立令牌桶**（支持突发 `150` 帧 / 持续 `120` 帧/秒），确保 1MB+ 截图或文件读取不丢分片；
   - `host.js`：收到重复 `agent:e2ee_init` 时若当前 `hostAgentWssE2ee && hostAgentWssE2ee.isOpen()` 直接忽略拒绝。
5. **严格遵守 `activeAgentWssSupported` 与单一活跃传输（修 P1-3）**
   - `viewer.js` 所有触发 WSS 降级的入口（4s 定时器、`ice_failed`、手动按钮）均必须校验 `activeAgentWssSupported === true`；
   - 定义明确优先级：若 E2EE WSS 已 `open` 且正在运行，WebRTC `agentDc` 延迟 `open` 时保持当前单一活跃通道（或仅在无在途请求时原子切换并关闭旧通道），禁止两端通道错配。
6. **修复 2 处 P2 边界问题**
   - `host.js` `startHostInner()` 开头清空 `relayFatalErrorMsg = ''`；
   - `signaling-client.mjs` `buildRelayHealthUrl()` 保留反向代理子路径前缀（`/prefix/ws/signaling` → `/prefix/health`）。

---

## 三、`v0.16.0` 高价值增补方案（彻底解决跨公网“零门槛画面 + 透明排障”）

结合本次真实跨运营商实战经验，建议在 `v0.15.1` 稳定后，按以下优先级推进 5 项高 ROI 功能：

### 增补 1｜零门槛 TURN 中继原生支持（Cloudflare Realtime TURN 动态签发 + 静态/Coturn 探测）
- **解决痛点**：中国移动/校园网对称 NAT 下，纯 STUN 无法出视频流；自建 Linux VPS + coturn 对普通用户门槛过高。
- **方案设计**：
  1. `airdesk-relay-server` 新增环境变量：`CLOUDFLARE_TURN_KEY_ID`、`CLOUDFLARE_TURN_API_TOKEN`、`CLOUDFLARE_TURN_TTL_SEC`（默认 86400），自动调用 Cloudflare Realtime TURN API 签发免费 1TB/月、支持 **TCP 443 / TLS** 的短期 TURN 凭证并带内存缓存；
  2. 保留既有 `TURN_URLS` + `TURN_SECRET`（coturn HMAC-SHA1）与 `TURN_USERNAME/TURN_CREDENTIAL`（Metered 等静态 TURN）；
  3. 桌面端「测试连通」增加可选的 **「实测 TURN 中继可达性」**（起一个 3 秒临时 `RTCPeerConnection` 验证能否拿到 `typ relay` 候选）。

### 增补 2｜无画面时的「E2EE WSS 单帧截屏预览」模式（弱网可视化救场）
- **解决痛点**：今天实战中视频流被对称 NAT 挡住，但 HTTPS/WSS 通道畅通；很多远程排障场景并不需要 60fps 视频，只要能每隔几秒或手动点一下看一眼对方屏幕截图就足够解决问题！
- **方案设计**：
  - 当 E2EE WSS 降级通道已联通且视频流 `0fps` 时，在独立远程窗口的 ICE 诊断条上直接提供 **「抓取远端单帧截图」** 按钮（以及可选 0.5fps 静态刷新开关）；
  - 底层直接复用已有的 `remote_screenshot` MCP 原语（走 E2EE WSS 传回 JPEG），在 `#viewerStage` 上以静态预览图展示——**实现“无 TURN、双对称 NAT 也能看到对方屏幕”的极强降级体验**！

### 增补 3｜一键「公网中继分享口令」（`airdesk-relay://` 配置串导入/导出）
- **解决痛点**：跨网协助朋友时，需要让朋友手动选下拉框、粘贴 URL、再粘贴 `RELAY_ACCESS_KEY`，步骤繁琐容易漏填或敲错字符。
- **方案设计**：
  - 桌面端「画质与网络」新增 **「复制公网中继分享口令」** 与 **「粘贴导入配置」**（格式：`airdesk-relay://v1/<base64url({ url, key })>`）；
  - 朋友端粘贴一次即自动切到「自定义远程 WSS 信令」→ 填入地址与密钥 → 自动执行 `/health` 连通性预检，全程 1 步到位。

### 增补 4｜桌面端内置「一键托管本机公网中继 + Tailscale Funnel 端口隔离检测」
- **解决痛点**：今天第一步踩坑就是用户电脑的 `443` Funnel 指向了其他服务，且忘了启动独立 `airdesk-relay-server`（或误把 Funnel 指到桌面端内置 `47820`）。
- **方案设计**：
  - 桌面端可选提供「本机托管公网中继」卡片：自动在 `47821` 启动内置独立中继（不与 `47820` 冲突）、自动生成 `RELAY_ACCESS_KEY`；
  - 若检测到本机已登录 Tailscale，自动调用 `tailscale serve status --json` 检查端口占用，**严格避开已被占用的 `443`**，推荐并一键配置 `:8443` 或 `:10000`（且永远只操作指定端口 `--https=8443 off`，严禁 `reset`）。

### 增补 5｜被控端 AI 通道「实时透明操作流」UI
- **解决痛点**：今天朋友之所以放心跑临时协助脚本，是因为每条操作都实时显示在他眼前、随时能 `Ctrl+C` 断开。
- **方案设计**：
  - 在桌面端「设备与快捷键 → AI 远程代理通道」卡片下方增加一个折叠/可展开的 **「实时 AI 操作流水（最近 20 条）」**（展示时间、工具名、脱敏参数与耗时，复用现有 `agent-audit.cjs`），并配醒目「立即切断 AI 通道」按钮，让被控端对 AI 读了什么文件一目了然。

---

## 四、给 Gemini 的直接开工指令（醒来后直接复制即可）

> 请先阅读 `d:\GAME\desktop\docs\audit-and-next-plan-20261213.md` 的第一、第二部分，优先完成 **`v0.15.1` 全部 6 项审核返修**（含补齐 P0-1/P0-2/P1-1/P1-2/P1-3/P2 的回归单元测试），并跑通 `verify-contracts.mjs`、`airdesk-relay-server` 与 `airdesk-desktop-host` 全部测试。全部绿灯后再汇报结果，等我确认后继续做 `v0.16.0` 的增补项。
