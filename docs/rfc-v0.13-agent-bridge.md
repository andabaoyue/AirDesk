# AirDesk v0.13.0 RFC — AI Agent Bridge (Built-in MCP & Headless Data-Only)

- **Status**: Approved for phased implementation (Phase 1 → Phase 2 → Phase 3)
- **Baseline Commit**: `192f12c` (`v0.12.1`)
- **Protocol Compatibility**: `protoVersion = 2` (strictly backward-compatible with v0.12.x Desktop Host/Viewer, Android, and Embedded Web PWA)

---

## 1. Problem & Mandate

把 AirDesk 从「给人看画面的远控」升级为「**人机共用的免配远程通道**」：用户用笔记本通过 AirDesk 连接台式机后，笔记本上的 AI Agent（Gemini / Claude / Cursor / Codex / DSH 等）可通过内置的加密结构化命令通道（MCP）直接操控台式机，无需 OpenSSH、无需公网 IP/Tailscale 配置，也不依赖高 Token 消耗的截屏点击。

### 目标
1. **Headless Data-Only（无画面纯数据直连）**：支持仅建 DataChannel、不挂音视频轨的轻量会话模式；锁屏/无显示器照常工作，人类或 AI 按需升轨看画面或抓单帧截图。
2. **`agent-rpc` 多路复用分片通道**：基于 WebRTC SCTP DataChannel，16KB 安全分片、带 `reqId` 多路复用与 `agent:cancel` 取消信号，纳入 `protocol/airdesk-protocol.v2.json` 与 `protocol/verify-contracts.mjs` 契约校验。
3. **Host 侧“真·防炸”执行层**：9 个高 ROI 原语（含行号分页读取、局部块替换、异步后台任务）、进程树级强杀、输出硬上限防死锁、脱敏审计日志、默认关闭的 3 层安全护栏。
4. **Viewer 侧本地 MCP Server**：绑定 `127.0.0.1` 的 Streamable HTTP 服务（随机 Bearer Token + 防 DNS Rebinding + 多 `Mcp-Session-Id` 并发 + 多窗口路由）与随包解包的极薄 `stdio` 转发器。

### 明确非目标（v0.13.0 不做）
- 不对临时协助（`ephemeral`）访客开放 Agent Bridge（强制锁死 `off`）。
- 不做完整交互式 PTY 终端仿真（如 `vim`/`htop`）。
- 本地 MCP Server 绝不监听 `0.0.0.0` 或暴露到局域网/公网。

---

## 2. Codebase Grounding（基准 `192f12c`）

- **协议契约**：`protocol/airdesk-protocol.v2.json:160-228` 与 `protocol/verify-contracts.mjs:19-26,160-171`
- **Host 媒体采集耦合**：`airdesk-desktop-host/renderer/host.js:1956-1974`（无条件 `ensureLocalCaptureReady()`）与 `2231-2268`（`addTrack`）
- **Viewer 建连与通道**：`airdesk-desktop-host/renderer/viewer.js:635-785`（无条件 `addTransceiver('video'/'audio')` 与 DataChannel 创建）
- **能力白名单与信令转发**：`airdesk-desktop-host/electron/modules/session-guard.cjs:7-15`、`lan-server.cjs:417,1213-1315`、`airdesk-relay-server/server.mjs:743,782-800,934,994,1030-1085`
- **Host 持久化配置**：`airdesk-desktop-host/electron/modules/trust-store.cjs:174-197`（`normalizeSettings()`）
- **DataChannel 分片参考**：`airdesk-desktop-host/renderer/modules/file-transfer.mjs:1,109-129`（`FILE_CHUNK_BYTES = 16384`，`bufferedAmountLowThreshold = 262144`）
- **会话生命周期与急停**：`airdesk-desktop-host/electron/main.cjs:307,365,413,1020-1060`（`CommandOrControl+Alt+Escape`、`set-session-active`、`powerSaveBlocker`、`backgroundThrottling`、`processPriorityManager`）

---

## 3. Core Architecture & Protocol Design

### 3.1 Headless Data-Only 与无断连升轨（`data_only` → `av`）

1. **信令字段（向后兼容）**：
   - `client:join` 增加可选字段 `mediaMode?: 'av' | 'data_only'`（默认 `'av'`）。
   - `client:approved` 透传 `mediaMode?: 'av' | 'data_only'`（缺省 `'av'`）。
2. **Data-Only 建连**：
   - Viewer 侧 `mediaMode === 'data_only'` 时，不调用 `addTransceiver('video'/'audio')`，仅创建 `ctrl-reliable`、`agent-rpc`（按能力协商），Offer SDP 仅含 `m=application`。
   - Host 侧收到 `rtc:offer` 时检测 Offer SDP 是否包含 `m=video`（`hasVideoMediaInSdp(sdp)`）：
     - 若不含 `m=video`：完全跳过 `mediaCapture.ensureLocalCaptureReady()` 与 `addTrack`，**零 GPU 编码、锁屏/无显示器照常建连**。
3. **无断连 Renegotiation 升轨（关键坑点 #2）**：
   - Host 收到后续 `rtc:offer` 时，若现有 `pc` 仍处于有效连接状态（`pc && pc.signalingState === 'stable'` 且 `connectionState` 非 `closed`/`failed`）且为升轨 Offer（非首次建连），**严禁销毁并重建 `RTCPeerConnection`**！
   - 必须复用现有 `pc`：直接 `setRemoteDescription(offer)` → 按需 `ensureLocalCaptureReady()` 并对现有 `pc` 补挂 `addTrack(vTrack/aTrack)` → `createAnswer()` / `setLocalDescription()` → 发 `rtc:answer`。这样正在运行的 `agent-rpc` DataChannel 与在途 AI 任务完全不中断。
4. **Data-Only 后台防节流（关键坑点 #2）**：
   - `airdesk:set-session-active` 拆分为支持模式感知的参数（兼容布尔值 `true/false` 或 `{ active, mediaMode }`）：
     - `mediaMode === 'data_only'`：**跳过** `processPriorityManager.syncStreamingProcessPriority(true)`（不抢游戏/渲染 GPU 优先级），但**仍然**关闭 `mainWindow` 的 `backgroundThrottling` 并开启 `powerSaveBlocker`（防止台式机最小化到托盘后 Chromium 定时器节流把 WebRTC DataChannel 拖慢到秒级超时）。
     - 升轨到 `av` 后，再按需启用 `syncStreamingProcessPriority(true)`。

### 3.2 `agent-rpc` 协议契约、16KB 分片与多路复用

- **契约注册**（`protocol/airdesk-protocol.v2.json`，保持 `protoVersion: 2`）：
  - `dataChannels["agent-rpc"]`：
    - `agent:hello`（Host → Viewer 握手：子协议版本、实际 `agentBridge` 权限档位、工具列表、限制参数）
    - `agent:req`（Viewer → Host：小负载单帧请求 `{ t: 'agent:req', reqId, tool, args }`）
    - `agent:res`（Host → Viewer：小负载单帧响应 `{ t: 'agent:res', reqId, ok, result, error }`）
    - `agent:chunk`（双向分片帧：`{ t: 'agent:chunk', reqId, msgType: 'agent:req'|'agent:res', seq, total, eof, data }`）
    - `agent:event`（Host → Viewer：异步状态/进度事件，如任务退出、审计通知）
    - `agent:cancel`（Viewer → Host：取消指定 `reqId` 的在途传输或命令执行）
    - `agent:error`（双向通道级错误，如负载超限、协议版本不兼容、权限被拒）
  - `capabilities` 新增 `agentBridge: 'off' | 'readonly' | 'full'`（默认 `'off'`；`ephemeral === true` 强制 `'off'`）。
  - `clientCapabilities` 新增 `agentBridge` 与 `dataOnly` 声明。
- **分片与背压规范**（`renderer/modules/agent-rpc.mjs`）：
  - 分片阈值：`AGENT_RPC_CHUNK_BYTES = 16384`（16KB UTF-8 字符/切片，复用 `file-transfer.mjs` 安全上限）。
  - 背压控制：`bufferedAmountLowThreshold = 262144`（256KB），超过 `1048576`（1MB）时异步等待 drain。
  - 重组硬顶：单个 `reqId` 重组缓冲上限 `4MB`（`MAX_AGENT_RPC_MESSAGE_BYTES = 4 * 1024 * 1024`），并发在途重组 `reqId` 上限 `32`，超时自动回收（`30s`），超限立即丢弃并回发 `agent:error`。
  - 取消语义：收到 `agent:cancel` 时立即清理该 `reqId` 的重组缓存，并向已注册的执行 handler 触发 `AbortSignal`。

### 3.3 MVP 原语集（9 个高 ROI 工具）

| 权限档位 | 工具名 | 核心参数与硬边界 |
|---|---|---|
| `readonly` + `full` | `sys_info` | OS、主机名、CPU/内存、GPU、当前用户、`agentAllowedRoots`、当前活跃 job 数 |
| `readonly` + `full` | `list_dir` | `path`, `depth`（默认 1，上限 3）, `maxEntries`（默认 200） |
| `readonly` + `full` | `read_file` | `path`, `startLine`, `endLine`, `maxBytes`（默认 32KB，硬顶 64KB），返回总行数与截断元信息 |
| `readonly` + `full` | `remote_screenshot` | 可选 `displayId`, `maxWidth`（默认 1280）, `quality`（JPEG 75），单帧抓屏、不启推流 |
| 仅 `full` | `edit_file` | `path`, `oldText`, `newText`, `expectedMatches`（默认 1，匹配数不符拒绝写入） |
| 仅 `full` | `write_file` | `path`, `content`, `createDirs`, `mode`（`overwrite`/`create_only`），单次上限 2MB |
| 仅 `full` | `exec` | `command`, `cwd`, `timeoutMs`（默认 30s，硬顶 120s）, `maxOutputBytes`（默认 32KB，硬顶 64KB） |
| 仅 `full` | `start_job` | `command`, `cwd`, `timeoutMs`（默认 600s，硬顶 3600s），返回 `jobId`（并发上限 4） |
| 仅 `full` | `get_job_output` / `stop_job` | 按 `jobId` + `offset` 增量读取环形缓冲（单次上限 32KB），或立即进程树强杀 |

### 3.4 Host 侧“真·防炸”执行层与安全护栏（Phase 2）

1. **`agentAllowedRoots` 严格边界（关键坑点 #1）**：
   - **默认值写死**：`agentAllowedRoots` 留空（`[]`）时，**严格默认仅放行 `os.homedir()`**；仅当用户显式配置 `["*"]` 时才放开全盘路径。
   - **只读同样生效的敏感路径黑名单**：无论 `readonly` 还是 `full`，内置强制拒绝读取/写入的路径包括：
     - `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.docker/config.json`、`~/.git-credentials`
     - AirDesk 自身 `app.getPath('userData')` 目录（防读取 `trusted-tokens.json`、`host-identity.json`、`host-security.json`）
   - **新文件祖先回溯校验**：`write_file` 目标文件尚不存在时，禁止直接对目标路径调 `fs.realpathSync`（会抛 `ENOENT`）；必须逐级向上回溯找到**最近的已存在祖先目录**调用 `fs.realpathSync`，再拼接剩余规范化相对段做白名单与黑名单归属判定，同时防路径中段含符号链接逃逸。
   - **UI 文案诚实标注**：在 Host 设置界面明确提示：`agentAllowedRoots` 仅约束文件原语（`read_file`/`write_file`/`edit_file`/`list_dir`）与初始 `cwd`；`full` 模式下的 `exec`/`start_job` 本质等价于当前操作系统用户的 Shell 权限，并非操作系统级沙箱。
2. **进程树级强杀**：
   - Windows 使用 `taskkill /PID <pid> /T /F`（预留 Job Object `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 扩展）；macOS/Linux 使用 `detached: true` + `process.kill(-pid, 'SIGKILL')`。
   - 四路联动：`stop_job`、`agent:cancel`、WebRTC 真正断连（`resetOnConnectionLost`，不含 12s `iceRestart` 宽限期）、`Ctrl+Alt+Esc` 与托盘急停。
3. **输出硬上限防死锁**：
   - 达 64KB 上限后继续 drain `stdout`/`stderr` 流（丢弃多余字节），防止 Windows 管道满导致子进程永久挂起，并返回 `{ truncated: true, totalBytes, returnedBytes, hint }`。
4. **脱敏审计日志与可见性**：
   - 写入 `userData/agent-audit.jsonl`（5MB 轮转保留 3 份），入盘前脱敏 `Bearer` / `Authorization` / 常见密钥参数；托盘与 Host 界面显示实时 AI 通道状态与一键急停。

### 3.5 Viewer 侧本地 MCP Server、打包解包与多窗口路由（Phase 3）

1. **Streamable HTTP + 防 DNS Rebinding**：
   - 严格监听 `127.0.0.1:<port>`（默认 `47830`，冲突顺延），提供 `/mcp` 端点。
   - 每次启动生成 32 字节随机 Bearer Token（`crypto.timingSafeEqual` 校验）。
   - 校验 `Host` 头仅允许 `127.0.0.1:<port>` / `localhost:<port>`；携带 `Origin` 头的请求一律 `403 Forbidden`。
2. **MCP 协议互操作（关键坑点 #4）**：
   - 对无 `id` 的 JSON-RPC 通知（如 `notifications/initialized`）必须返回 **`202 Accepted` 空响应体**。
   - 支持多个 `Mcp-Session-Id` 并发接入（如同时运行 Cursor + Claude 连同一本地端口）。
3. **Electron 打包解包（关键坑点 #3）**：
   - 极薄转发器 `bin/airdesk-mcp-stdio.mjs` 必须加入 `package.json` 的 `build.asarUnpack`，并在 Viewer 的“一键复制 MCP 配置”中输出解包后的真实磁盘路径（`app.asar.unpacked/...`），确保系统 `node` 可直接执行。
4. **多窗口 Viewer 路由（关键坑点 #4）**：
   - 主进程 `mcp-server.cjs` 显式维护“当前活跃连接对应的 `webContents`”注册表（区分主窗口内置 Viewer 与独立 Popout Viewer），在连接切换或窗口 `destroyed` 时立即注销，防止请求路由到已关闭窗口。

---

## 4. Phased Delivery Plan

- **Phase 1（本轮立即实施）**：协议契约（`airdesk-protocol.v2.json` + `verify-contracts.mjs`）+ 信令透传（`lan-server.cjs` + `relay-server/server.mjs` + `session-guard.cjs`）+ Headless Data-Only 建连与无断连升轨（`host.js` + `viewer.js` + `main.cjs` 后台防节流）+ `renderer/modules/agent-rpc.mjs`（16KB 分片、多路复用、cancel）+ 完整行为单测。
- **Phase 2**：`trust-store.cjs` 持久化 + `agent-executor.cjs`（9 原语、祖先 realpath 校验、敏感黑名单、进程树强杀、输出截断）+ `agent-audit.cjs` + 急停/断连联动 + Host UI 开关与状态栏。
- **Phase 3**：`mcp-server.cjs`（Streamable HTTP、Token、Host/Origin 校验、多 Session、多窗口路由）+ `bin/airdesk-mcp-stdio.mjs`（`asarUnpack`）+ Viewer UI 一键复制配置。
