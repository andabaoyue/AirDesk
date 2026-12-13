# AirDesk v0.16.0 更新计划：零门槛公网画面穿透与透明协作套件

> 前置基线：`main` 已完成 `v0.14.1`–`v0.15.1`（提交 `cb1f86b`、`b2d6ea5`、`302673f`），覆盖公网 `/health` 预检、NAT/ICE 诊断浮层与 E2EE WSS AI 降级通道。
> 版本目标：在不破坏 `protoVersion = 2` 向后兼容与既有安全红线的前提下，彻底打通跨运营商/对称 NAT 下的 **“零门槛 TURN 出画面 + 无 TURN 截屏救场 + 一键配置分享 + 被控端操作透明化”**。

---

## 一、版本红线与约束（全阶段强制）

1. **协议向后兼容**：保持 `protocol/airdesk-protocol.v2.json` `protoVersion = 2`，不改动现有信令字段语义；新增能力优先复用现有 `capabilities`、`host:update_config` 与 `agent-rpc` 原语。
2. **一次性会话隔离**：`ephemeral === true` 时严格禁用 `agentBridge`、`agentWssFallback` 与 E2EE WSS 单帧截屏预览。
3. **凭据与密钥保护**：
   - Cloudflare TURN API Token、`RELAY_ACCESS_KEY` 与含密钥的 `airdesk-relay://` 分享口令严禁写入普通日志或明文广播；
   - `/health` 绝不返回 TURN 凭据，仅返回 `turnProvider` 状态枚举；
   - `airdesk-relay://` 导入必须严格校验 URL Scheme（仅允许 `wss://` / `https://` 或显式环回/局域网调试）与 payload 大小上限。
4. **Electron CSP 兼容**：`renderer/index.html` 的 CSP 为 `img-src 'self' data:;`（不含 `blob:`），静态截屏预览必须校验 `mimeType` 与 Base64 后直接使用 `data:image/jpeg;base64,...`（严禁 `URL.createObjectURL`）。
5. **Tailscale 端口隔离铁律**：涉及 `tailscale funnel` / `tailscale serve` 时，**严禁执行 `reset`**，严禁覆盖已占用的 `443` 端口；关闭端口前强制二次校验该端口仍指向 `127.0.0.1:<managedPort>`。
6. **验收门禁**：每个 Phase 完成后必须全绿通过：
   - `node protocol/verify-contracts.mjs`
   - `npm --prefix airdesk-relay-server test`
   - `npm --prefix airdesk-desktop-host test`

---

## 二、分阶段实施路线（Phase A → B → C → D）

### Phase A｜零门槛 TURN 中继原生支持（Cloudflare Realtime TURN + 可达性实测）

- **`airdesk-relay-server/server.mjs`**：
  - 新增环境变量：`CLOUDFLARE_TURN_KEY_ID`、`CLOUDFLARE_TURN_API_TOKEN`、`CLOUDFLARE_TURN_TTL_SEC`（默认 `86400`，夹紧 `300`–`86400`），并支持通过 `createRelayServer(opts)` 注入 `cloudflareTurnKeyId`、`cloudflareTurnApiToken`、`cloudflareTurnTtlSec`、`cloudflareTurnEndpoint`（便于单测与本地 mock）。
  - 新增异步 `getIceServersAsync()` + `fetchCloudflareIceServers()`：
    - 启动时预热 Cloudflare TURN 缓存（不阻塞监听）；
    - 内存缓存（提前 5 分钟过期刷新）+ 并发单飞锁（in-flight promise deduplication）；
    - 3 秒请求超时，失败优雅降级回退到既有 `TURN_URLS` / 静态 TURN / STUN；
    - 合并顺序：**国内 STUN 池排在 Cloudflare TURN 之前**，再拼接 Cloudflare TURN 凭证。
    - WebSocket `host:create` 与各 `client:approved` 路径 `await getIceServersAsync()` 后，必须复检目标 socket `readyState === 1`（OPEN）再发送，避免异步空窗报错。
  - `/health` 响应补充 `turnProvider: 'cloudflare' | 'coturn' | 'static' | 'none'`（绝不返回凭据），并保持 `requiresAccessKey: Boolean(RELAY_ACCESS_KEY)`。
  - `/api/ice` 保持既有 `RELAY_ACCESS_KEY` 鉴权，改为调用 `await getIceServersAsync()` 返回最新 `iceServers` 与 `turnProvider`。
- **`airdesk-relay-server/.env.example` & `README.md`**：补充 Cloudflare Realtime TURN 3 行配置与免费 1TB/月说明。
- **桌面端「实测 TURN 可达性」**：
  - `renderer/modules/signaling-client.mjs`：新增 `buildRelayIceUrl(rawUrl)`（保留反代子路径前缀，如 `/airdesk/ws/signaling` → `/airdesk/api/ice`）与 `probeTurnRelayReachability({ iceServers, timeoutMs = 3000, RTCPeerConnectionCtor })`（起临时 `RTCPeerConnection`，监听 `icecandidate` 判断是否采集到 `typ relay` 候选，结束后立即 `close()`）。
  - `renderer/index.html`、`renderer/host.js`、`renderer/viewer.js`：
    - Host 端「测试连通」在 `/health` 通过且 `hasTurn` 为 true 时，自动或按按钮凭当前 `RELAY_ACCESS_KEY` 请求 `/api/ice` 并实测 `typ relay` 可达性；
    - Viewer 端若 `/health` 返回 `requiresAccessKey: true` 且未配置密钥，给出明确提示（“已配置 TURN，但该中继开启了访问密钥，请在被控端或接入后由会话自动下发验证”），不盲目吃 `401`；若 `requiresAccessKey: false`，直接请求 `/api/ice` 并实测 `typ relay`。

### Phase B｜无画面可视化救场（E2EE WSS 单帧截屏）+ 双端一键分享口令

- **B1. E2EE WSS 单帧截屏预览**：
  - 复用 `remote_screenshot` MCP 原语（`captureScreenshot` 返回 `{ mimeType, dataBase64, width, height }`）；
  - 严格校验 `mimeType` 白名单（`image/jpeg` / `image/png` / `image/webp`）与 Base64 字符集后，直接赋值给 `<img id="vFallbackSnapshotImg">` 的 `src = "data:${mimeType};base64,${dataBase64}"`（严格遵守 `img-src 'self' data:;` CSP）；
  - 支持手动抓屏与 2 秒串行慢速刷新；视频流恢复（`videoWidth > 0`）自动停刷让位；断连/急停/清理时释放定时器与 `src`。
- **B2. `airdesk-relay://` 双端分享口令**：
  - `viewer-protocol.mjs` 实现 `encodeRelayShareToken` / `decodeRelayShareToken`；
  - 导出分两档：**给控制端（不含密钥，带 `url` + 可选 `hostId`）** 与 **给被控端（含 `url` + `accessKey`，带醒目安全提示）**；
  - **Host 与 Viewer 两端均支持粘贴导入**，导入后自动切换自定义远程 WSS 模式、填入对应字段并自动触发 `/health` 预检。

### Phase C｜被控端实时 AI 操作流水 UI（透明审计 + 一键熔断）

- 严格复用 `agent-audit.cjs` 既有的脱敏字段（`ts`、`reqId`、`tool`、`target`、`ok`、`durationMs`、`errorCode`），新增最近 20 条内存环形缓冲与订阅回调；
- 通过只读 IPC（`agent-audit:entry` / `agent-audit:recent`）推送到「AI 远程代理通道」折叠面板；
- 「立即切断 AI 通道」按钮复用既有 `agentBridgeMode = 'off'` + `host:update_config` + 关闭 `hostAgentWssE2ee` 硬切断链路。

### Phase D｜本机中继托管 + Tailscale Funnel 端口隔离检测

- `managed-relay.cjs` 在 Electron 主进程内直载随包打入的 `airdesk-relay-server/server.mjs`（共用已有 `ws` 依赖，打包 `.exe` 无需系统 Node 环境），默认绑定 `127.0.0.1:47821`；
- `tailscale-funnel.cjs` 解析 `tailscale serve status --json`，硬性避开已占用 `443`，推荐 `8443`/`10000`；关闭前二次校验该端口仍指向 `127.0.0.1:<managedPort>`，严禁 `reset`。
