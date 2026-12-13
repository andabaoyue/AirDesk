# AirDesk 跨公网兼容与 AI MCP 弱网兜底执行方案（`v0.14.1` → `v0.15.0`）

> **文档定位**：面向开发/AI 编码代理（如 Gemini）的**可直接执行工程方案**，基于 [postmortem-wan-remote-20261213.md](file:///d:/GAME/desktop/docs/postmortem-wan-remote-20261213.md) 的真实跨公网实战复盘编写。  
> **执行建议**：严格按 **Phase 1（`v0.14.1`）→ 跑全套测试 → Phase 2（`v0.15.0`）→ 跑全套测试与契约校验** 的顺序分批提交，禁止跳过测试或破坏既有协议兼容性。

---

## 0. 全局约束与安全红线（执行必读）

1. **协议向后兼容**：保持 `protocol/airdesk-protocol.v2.json` 中 `protoVersion = 2` 不变；所有新增信令字段与消息类型必须为可选增量，老版 Android / Web PWA / v0.14.0 桌面端不得报错崩溃。
2. **隐私与安全边界不降级**：
   - `ephemeral === true`（一次性临时协助）仍强制锁死 `agentBridge = 'off'`，**严禁**对临时协助开放 WSS 降级 `agent-rpc`。
   - `agent-rpc` 走 WSS 降级通道时，**必须采用客户端端到端加密（E2EE：ECDH P-256 + HKDF-SHA256 + AES-256-GCM）**，`airdesk-relay-server` 仅盲转发密文帧，绝不允许明文转发文件内容、命令或截图。
   - `lan-server.cjs` 对 `host:create` 的本地回环/密钥校验**不得放宽**。
3. **测试门禁**：每个 Phase 完成后，以下 3 条命令必须全部退出码 `0`：
   ```powershell
   node d:\GAME\desktop\protocol\verify-contracts.mjs
   npm --prefix d:\GAME\desktop\airdesk-relay-server test
   npm --prefix d:\GAME\desktop\airdesk-desktop-host test
   ```

---

## Phase 1：`v0.14.1` 跨公网连接体验止血（低风险、立即可做）

### Task 1.1｜修复控制端 `normalizeSignalingWsUrl` 漏补 `/ws/signaling`

- **目标文件**：`airdesk-desktop-host/renderer/modules/viewer-protocol.mjs`（约 L77–L85）
- **现状缺陷**：`mode === 'relay'` 时仅把 `http(s)://` 替换为 `ws(s)://`，未自动补齐 `/ws/signaling`，与被控端 `host.js`（L1708）行为不一致。
- **修改规格**：
  1. 当 `mode === 'relay'` 时，先规范化协议（`https://` → `wss://`，`http://` → `ws://`，无协议头默认补 `wss://`）。
  2. 用 `new URL(candidate)` 解析：
     - 若 `parsed.pathname === '' || parsed.pathname === '/'`，将 `parsed.pathname = '/ws/signaling'`；
     - 若用户已填写自定义路径（如 `/ws/signaling` 或 `/proxy/ws/signaling`），保持不变，仅去除末尾多余 `/`；
     - 保留端口（如 `:8443`）与合法 `search` 参数（若有）。
  3. 非法 URL 返回 `''`（由调用方给出格式提示，不抛未捕获异常）。
- **单测要求**（追加至 `airdesk-desktop-host/test/run-tests.mjs`）：
  - `https://a.ts.net:8443` → `wss://a.ts.net:8443/ws/signaling`
  - `https://a.ts.net:8443/` → `wss://a.ts.net:8443/ws/signaling`
  - `wss://a.ts.net:8443/ws/signaling` → `wss://a.ts.net:8443/ws/signaling`
  - `http://127.0.0.1:47821` → `ws://127.0.0.1:47821/ws/signaling`
  - `relay.example.com` → `wss://relay.example.com/ws/signaling`
  - `https://a.ts.net/custom/ws/signaling` → `wss://a.ts.net/custom/ws/signaling`

---

### Task 1.2｜修复独立远程窗口在中继模式下残留上次直连 IP 标题

- **目标文件**：`airdesk-desktop-host/renderer/viewer.js`（约 L1460–L1505、L1786–L1822）
- **现状缺陷**：中继模式下 `startViewerConnect()` 仍读取隐藏的 `#vHostIpInput` 旧值，导致 `viewerOpenWindow({ ip, label })` 和 `setViewerStatus(...)` 显示旧直连 IP（如 `100.127.63.64`）。
- **修改规格**：
  1. 在 `startViewerConnect()` 中：
     - `const effectiveIp = mode === 'relay' ? '' : ip;`
     - `matchedHost` 查找逻辑：`mode === 'relay'` 时仅按 `hostId` 或 `lastSignalingUrl === relayUrl` 匹配，绝不拿旧 `ip` 误匹配其他直连主机。
     - 计算 `displayLabel`：
       - `mode === 'relay'`：`(matchedHost && (matchedHost.hostLabel || matchedHost.hostname)) || hostId || extractHostname(relayUrl) || '公网中继'`
       - `mode === 'direct'`：`(matchedHost && (matchedHost.hostLabel || matchedHost.hostname)) || effectiveIp || hostId`
     - `viewerOpenWindow(...)` 传入 `ip: effectiveIp, label: displayLabel`；`setViewerStatus` 同步使用 `displayLabel`。
  2. 在 `client:approved` 处理块（约 L1462–L1464）中：
     - 若 `IS_POPOUT_WINDOW && msg.hostLabel`，立即更新 `document.title = 'AirDesk 远程桌面 · ' + msg.hostLabel`。
  3. 同步检查 `viewer.js` 中 `viewerSaveToken`（L1467）在 `relay` 模式下 `ip` 传 `''`，避免把旧直连 IP 写进中继凭证元信息。

---

### Task 1.3｜中继访问密钥直出显示 & 首次连接智能选择认证方式

- **目标文件**：
  - `airdesk-desktop-host/renderer/index.html`（约 L898–L945）
  - `airdesk-desktop-host/renderer/host.js`（约 L667–L688）
  - `airdesk-desktop-host/renderer/viewer.js`（约 L1740–L1760）
- **修改规格**：
  1. **Host 端 UI**：将 `#relayAccessKey` 输入框从 `<details class="adv-drawer">高级 NAT 穿透与双模网络</details>` 移到 `#serverUrl`（信令服务地址）正下方，外层包 `<div id="relayAccessKeyField" class="field" style="display:none;">` 并配清晰 `<label for="relayAccessKey">中继访问密钥（可选 · RELAY_ACCESS_KEY）</label>`。
  2. **Host 端显隐联动**：在 `syncSignalingInputState()` 中同步控制 `#relayAccessKeyField` 在 `remote` 模式直接显示、`local` 模式隐藏。
  3. **Viewer 端首次连接防呆**：在 `viewer.js` 中，当用户切换目标 `hostId` / 输入新 `relayUrl` 或提交 `authChoice === 'auto'` 但 `viewerGetToken(...)` 返回空时：
     - 若用户尚未填写 `pinCode` / `password`，自动把 `#vAuthModeSelect` 切到 `pin` 并触发 `updateAuthUi()` 展开 `#vPinRow`、聚焦 `#vPinInput`，同时提示「首次连接该电脑，请填入对方屏幕上的 6 位配对码（配对后自动 7 天免密）」，避免用户手动去下拉框翻找。

---

### Task 1.4｜优化 `airdesk-relay-server` 默认国内友好 STUN 池

- **目标文件**：`airdesk-relay-server/server.mjs`（约 L6–L9、L245–L262）、`airdesk-relay-server/.env.example`、`airdesk-relay-server/README.md`
- **现状缺陷**：`DEFAULT_STUN_URLS` 包含 `stun:stun.l.google.com:19302`，在国内无代理被控端会超时拖慢 ICE 收集；国内节点仅有单一 `stun.miwifi.com`。
- **修改规格**：
  1. 更新 `DEFAULT_STUN_URLS` 为多节点国内优先池（保留 `STUN_URLS` 环境变量覆盖能力）：
     ```js
     const DEFAULT_STUN_URLS = [
       'stun:stun.miwifi.com:3478',
       'stun:stun.chat.bilibili.com:3478',
       'stun:stun.hitv.com:3478',
     ];
     ```
  2. 在 `GET /health` JSON 响应中补充只读元字段 `stunCount`（数字）与 `protocolVersion: 2`，方便桌面端预检判断是否为正牌 `airdesk-relay-server` 且已配齐 ICE。
  3. 更新 `airdesk-relay-server/test/smoke.mjs` 中对应断言（如有校验默认 STUN 列表或 `/health` 字段）。

---

## Phase 2：`v0.15.0` 弱网可诊断与 AI MCP 永不失联（核心架构升级）

### Task 2.1｜信令 `/health` 一键测试与精确错误码诊断

- **目标文件**：
  - `airdesk-desktop-host/renderer/index.html`（Host「信令服务地址」旁、Viewer「公网中继地址」旁各增「测试连通」小按钮）
  - `airdesk-desktop-host/renderer/modules/signaling-client.mjs`（或 `host.js` / `viewer.js` 中信令连接模块）
  - `airdesk-desktop-host/renderer/host.js`、`airdesk-desktop-host/renderer/viewer.js`
- **修改规格**：
  1. 新增纯辅助函数 `probeRelayHealth(rawUrl, { timeoutMs = 5000 } = {})`：
     - 将 `ws(s)://.../ws/signaling` 或 `http(s)://...` 规范化为 `<origin>/health` 发起 `fetch`；
     - 返回结构化结果：`{ ok, status, rttMs, isAirDeskRelay, requiresAccessKey, hasTurn, service, error }`。
  2. **UI 一键预检反馈**：
     - `isAirDeskRelay === true`：显示绿色提示「连通成功（RTT Xms · 需要密钥: 是/否 · TURN 中继: 已配置/未配置）」；若 `requiresAccessKey === true` 且密钥框为空，高亮密钥输入框并提示必填；
     - `status === 200` 但非 `airdesk-relay-server`（例如误指到 `WindowsPCAgent` 或本机 47820 网页）：明确提示「该地址返回了其他服务（非 AirDesk 公网中继），请检查端口或反向代理配置」；
     - `status === 401/403/404/502`：分别给出对应中文原因（密钥/鉴权失败、路径不对、后端中继进程未启动）。
  3. **Host 端非临时性错误停止死循环重连**：
     - 当服务端下发明确鉴权/禁止注册类 `error`（如 `RELAY_ACCESS_KEY` 错误、`Forbidden: host registration is restricted to local desktop host`）时，停止指数退避重连，保持状态提示清晰可见，避免一直刷「公网信令连接断开，N 秒后自动重连」。

---

### Task 2.2｜WebRTC ICE / NAT 自动诊断面板（识别对称 NAT / 代理 TUN / 缺 TURN / IPv6）

- **新建纯模块**：`airdesk-desktop-host/renderer/modules/ice-diagnostics.mjs`（零外部依赖，可在 Node 单测直接导入验证）
- **集成文件**：`airdesk-desktop-host/renderer/viewer.js`、`airdesk-desktop-host/renderer/host.js`、`airdesk-desktop-host/renderer/index.html`
- **诊断算法规格（纯函数 `analyzeIceDiagnostics(snapshot)`）**：
  输入 `snapshot = { localCandidates: string[], remoteCandidates: string[], iceServers: object[], iceConnectionState: string, elapsedMs: number }`：
  1. **解析候选**：提取每条 candidate 的 `type`（`host` / `srflx` / `prflx` / `relay`）、`address`、`port`、`raddr`、`rport`、`protocol`。
  2. **核心判定规则**：
     - `hasTurnConfigured`：`iceServers` 是否含 `turn:` / `turns:`；
     - `hasRelayCandidate`：本端或远端是否产出 `typ relay`；
     - `detectedProxyTun`：本端 `host` 或 `raddr` 是否落入 `198.18.0.0/15`（Clash/Mihomo Fake-IP TUN 典型网段）；
     - `detectedSymmetricNat`：同一 `raddr:rport` 对应 ≥ 2 个不同的 `srflx` 公网 `port`（直接命中本次中国移动对称 NAT 场景！）；
     - `localHasPublicIpv6` / `remoteHasPublicIpv6`：是否含全球单播 IPv6（`2000::/3`，排除 `fe80::`、`fc00::/7`、`::1`）。
  3. **输出诊断结论与可操作建议（按优先级排序）**：
     - 情况 A：`detectedSymmetricNat && !hasTurnConfigured` → **「检测到本机处于对称型 NAT，且中继未配置 TURN，纯 P2P 无法穿透」** + 建议：配置 TURN 中继（支持 TCP 443）或切换至 ZeroTier/Tailscale 异地组网。
     - 情况 B：`detectedProxyTun && !hasRelayCandidate` → **「检测到代理虚拟网卡（TUN / 198.18.x.x）接管了 UDP 出口」** + 建议：关闭 TUN 改用系统代理，或配置 TURN 中继。
     - 情况 C：`localHasPublicIpv6 !== remoteHasPublicIpv6 && !hasTurnConfigured` → 提示「仅单端拥有公网 IPv6，若另一端路由器开启 IPv6 可免 TURN 直连」。
     - 情况 D：双方均无 `srflx` 候选 → 提示「STUN 探测全部超时，请检查防火墙或更换国内 STUN」。
- **UI 触发时机**：
  - 在 `viewer.js` 跟踪 `localIceCandidates` 与 `remoteIceCandidates`（单会话上限各保留 64 条字符串）；
  - 当 `iceConnectionState === 'failed'` 或 `checking` 持续超过 `8000ms` 且 `videoWidth === 0` 时，调用 `analyzeIceDiagnostics()`，在状态栏/悬浮提示卡展示明确中文根因与建议（并附「切换纯数据 AI 通道 (WSS)」按钮，衔接 Task 2.3）。
- **单测要求**：在 `airdesk-desktop-host/test/run-tests.mjs` 覆盖上述 4 种典型 NAT 快照（包括直接用本次实战抓到的真实候选样本构造测试夹具）。

---

### Task 2.3｜AI MCP（`agent-rpc`）端到端加密 WSS 降级通道

> **核心目标**：当 WebRTC ICE 打洞失败（对称 NAT / 无 TURN / TUN 干扰）或 `mediaMode === 'data_only'` 需要秒连时，已批准的非临时会话可通过 `/ws/signaling` 转发 **端到端加密的 `agent-rpc` 帧**，让 MCP 工具（`sys_info`、`list_dir`、`read_file`、`edit_file`、`write_file`、`exec`、`remote_screenshot` 等）**100% 穿透任何 NAT**，同时保持中继服务器零明文可见。

#### 1. 协议契约扩展（`protocol/airdesk-protocol.v2.json` & `protocol/verify-contracts.mjs`）
在 `protoVersion = 2` 下新增两个双向信令消息类型及能力位：
- `capabilities`（`host:create` / `client:approved`）与 `clientCapabilities`（`client:join`）新增布尔字段：`agentWssFallback?: boolean`（老端缺省为 `false`）。
- 新增信令消息（仅在房间 `approved === true && !ephemeral` 时允许转发）：
  1. `agent:e2ee_init`：双方交换临时 ECDH P-256 公钥与盐值：
     ```json
     {
       "type": "agent:e2ee_init",
       "pubKeyJwk": { "kty": "EC", "crv": "P-256", "x": "...", "y": "..." },
       "saltB64": "<16-byte random base64>"
     }
     ```
  2. `agent:e2ee_frame`：承载加密后的 `agent-rpc` 原始 JSON 字符串（复用现有 `agent:hello` / `agent:req` / `agent:res` / `agent:chunk` / `agent:cancel` / `agent:event`）：
     ```json
     {
       "type": "agent:e2ee_frame",
       "seq": 1,
       "ivB64": "<12-byte nonce base64>",
       "ctB64": "<AES-256-GCM ciphertext+tag base64>"
     }
     ```

#### 2. 新建加密适配器模块（`airdesk-desktop-host/renderer/modules/agent-wss-e2ee.mjs`）
- **密钥派生**（浏览器 / Electron 渲染进程与 Node 20+ 均原生支持 `crypto.subtle`）：
  - 每次会话生成一对临时 `ECDH (P-256)` 密钥；
  - 收到对端 `agent:e2ee_init` 后执行 `deriveBits` → `HKDF-SHA256`（`salt = sort(localSalt, remoteSalt)`，`info = "airdesk-agent-e2ee-v1:" + hostId`）派生双向 `AES-256-GCM` 密钥（按方向分离 `host->viewer` 与 `viewer->host` 密钥，彻底杜绝 IV 重用）；
  - 每帧使用单调递增 `seq` 组合 12 字节 IV，接收端强制校验 `seq > lastRecvSeq` 防重放，AAD 绑定 `hostId + direction + seq`。
- **零侵入适配 `createAgentRpcTransport`**：
  - 实现与 `RTCDataChannel` 最小子集兼容的虚拟 Channel 包装器（`readyState`, `bufferedAmount`, `bufferedAmountLowThreshold`, `send(str)`, `close()`, `addEventListener('open'|'message'|'close')`）；
  - `createAgentRpcTransport` 无需重写核心分片/多路复用/取消逻辑，仅需支持在 WebRTC `agent-rpc` DataChannel 未就绪（例如 ICE 失败或 `data_only` 超过 4 秒未 open）时自动切换到 E2EE WSS 虚拟通道，并在 WebRTC DataChannel 恢复 `open` 时按需切回（或保持单一活跃传输不双发）。

#### 3. 信令服务端盲转发与安全护栏
- **目标文件**：
  - `airdesk-relay-server/server.mjs`（约 L1124 附近，现有 `rtc:offer` / `rtc:answer` / `rtc:ice` 转发逻辑处）
  - `airdesk-desktop-host/electron/modules/lan-server.cjs`（保持本地双模契约一致）
- **服务端强约束**：
  1. 仅允许**已批准且非临时协助（`room.approved && !room.ephemeral`）**的配对双方互转 `agent:e2ee_init` 与 `agent:e2ee_frame`；未批准或 `ephemeral` 会话直接拒绝并返回 `error`。
  2. 单帧长度硬顶：`ctB64.length <= 96 * 1024`（对应明文 ≤ ~72KB，严格低于 WSS `maxPayload: 256KB`），超限直接丢弃并回 `error`。
  3. 令牌桶限流：单个房间每秒最多 60 帧 `agent:e2ee_frame`（足以支撑高速 `read_file` / 1280px `remote_screenshot` 分片，同时防止滥用中继带宽）。
  4. **不记录 `ctB64` 内容到任何日志**。

#### 4. Host & Viewer 集成
- **Host 端**（`airdesk-desktop-host/renderer/host.js`）：
  - 仅当本机 `agentBridgeMode !== 'off'` 且当前会话非 `ephemeral` 时，在 `client:approved` 声明 `capabilities.agentWssFallback = true`；
  - 收到 `agent:e2ee_init` 时完成密钥派生并把虚拟通道挂载到现有 `agentRpcTransport`（与 DataChannel 复用同一套 `agent-executor.cjs` 白名单、只读/完整权限边界与审计日志！）。
- **Viewer 端**（`airdesk-desktop-host/renderer/viewer.js`）：
  - 若 `activeAgentBridgeMode !== 'off'` 且 WebRTC DataChannel 在 `4000ms` 内未 `open`（或 `iceConnectionState === 'failed'`），自动发起 `agent:e2ee_init` 激活 WSS E2EE 通道，并在状态栏明确显示 **「AI 通道已通过 E2EE WSS 降级联通（画面待 TURN/直连）」**，同时触发 `syncViewerMcpBridge()` 让本地 MCP Server 立即就绪可用！
  - 断开连接或急停（`Ctrl+Alt+Esc`）时立即销毁内存中的 ECDH/AES 密钥并关闭虚拟通道。

---

## Phase 3：`v0.16.0` 远期规划（本轮不实现，仅保留接口兼容）

1. **TURN 零门槛向导**：支持在桌面端「画质与网络」与 `airdesk-relay-server` 环境变量中一键配置 Cloudflare Realtime TURN（API Token 动态拉取临时凭证）或 Metered 静态/动态 TURN，优先下发 `turn:...:443?transport=tcp`。
2. **公网中继分享口令**：支持一键复制/导入 `airdesk-relay://` 配置串（自动填充信令地址 + 密钥），降低跨网配对门槛。
3. **本机独立中继托管 + Tailscale Funnel 端口隔离检测**：桌面端内置启动独立端口（如 `47821`）中继并自动避开已占用的 `443` Funnel 端口，推荐 `:8443` / `:10000`。

---

## 验收与回归测试清单（Gemini 执行完必须逐项勾选验证）

### 自动化验证命令
```powershell
# 1. 协议契约一致性校验（protocol/airdesk-protocol.v2.json <-> Host / Relay / Android）
node d:\GAME\desktop\protocol\verify-contracts.mjs

# 2. 中继服务端测试（含默认国内 STUN、/health 字段、agent:e2ee_* 转发与 ephemeral/未批准拦截）
npm --prefix d:\GAME\desktop\airdesk-relay-server test

# 3. 桌面端单元测试（含 normalizeSignalingWsUrl、ICE/NAT 诊断、ECDH+AES-GCM E2EE 加解密与防重放、WSS 降级 MCP 端到端）
npm --prefix d:\GAME\desktop\airdesk-desktop-host test
```

### 关键新增测试用例检查表
- [ ] `normalizeSignalingWsUrl` 在 `relay` 模式下对 `https://host:8443` 自动补 `/ws/signaling`，对已含路径的不重复拼接。
- [ ] `viewer.js` 在 `relay` 模式下打开独立窗口不携带/不显示旧直连 IP。
- [ ] `ice-diagnostics.mjs` 对「中国移动对称 NAT 样本」「Clash `198.18.0.1` Fake-IP 样本」「单端公网 IPv6 样本」分别输出准确根因。
- [ ] `agent-wss-e2ee.mjs` 完成双端 ECDH 协商、AES-256-GCM 加解密、篡改密文拒绝、重放旧 `seq` 拒绝、超限帧拒绝。
- [ ] `airdesk-relay-server` 对未批准房间、`ephemeral` 临时协助房间严禁转发 `agent:e2ee_init` / `agent:e2ee_frame`。
- [ ] 端到端集成测试：模拟 WebRTC ICE 失败（不建 DataChannel），验证 Viewer 通过 E2EE WSS 降级通道仍可成功调用 Host 的 `sys_info` 与 `read_file` 并返回正确结果。
- [ ] 检查 `git diff` 确认无任何硬编码密钥、无临时调试文件残留。
