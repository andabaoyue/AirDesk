# RFC: AirDesk v0.13.0 发版收尾与 v0.14.0 跨端体验套件

- **状态**: Draft（待审阅后分阶段执行）
- **日期**: 2026-12-12
- **基线提交**: `88999e6`（`airdesk-desktop-host@0.13.0`，`protoVersion=2`）
- **适用仓库**: `D:\GAME\desktop`（`airdesk-desktop-host`、`protocol`、`README.md`）

---

## 1. 目标、范围与非目标（Problem & Mandate）

本方案覆盖两项连续交付：
1. **Track 0（v0.13.0 发版收尾）**：同步 `README.md` 至 `v0.13.0`（补齐无画面纯数据直连与内置本地 MCP 代理文档），打 `v0.13.0` Tag 并发布 GitHub Release（附带 Windows NSIS 安装包与免安装 ZIP）。
2. **v0.14.0 跨端体验套件（4 个解耦阶段）**：
   - **Phase A — 双向图片剪贴板同步**：支持截图/图片在笔记本与台式机间直接推送/拉取，零驱动、不阻塞输入通道、复用现有 `clipboardSync` 权限边界。
   - **Phase B — Wake-on-LAN 远程唤醒**：自动学习台式机真实物理网卡 MAC（严格过滤虚拟网卡），支持局域网一键发送 102 字节 UDP 魔术包唤醒关机/休眠主机。
   - **Phase C — 跨机画面比例与黑边适配**：Viewer 支持 `适应窗口 (contain)` / `填满屏幕 (cover)` / `1:1 原始像素 (native)` 三种缩放模式，并同步修正鼠标归一化坐标反算，杜绝任何缩放模式下的点击偏移。
   - **Phase D — 隐私幕布（Privacy Curtain）**：Windows 10 2004+ 远程操控期间一键遮黑台式机物理显示器（远端画面穿透正常采集），配备五重防锁死安全网。

### 明确 Non-Goals（不做项）
- **手柄透传（Gamepad Passthrough）**：Windows 侧依赖第三方内核驱动（ViGEmBus，已归档停止维护），违背 AirDesk「零内核驱动 / 零门槛绿色模式」核心定位，不纳入 v0.14.0 主线。
- **虚拟显示器驱动（VDD）**：继续保持不引入，依赖物理显示器或硬件显卡欺骗器。
- **严格不触碰文件**：工作区根目录 4 份未跟踪本地审计 `.md` 文件（`AirDesk-P0复核-0da13f8.md`、`AirDesk-复审报告-e9ecd80-fe5a59f.md`、`AirDesk-审核报告-20261211.md`、`AirDesk-问题清单-20261210.md`）；绝不写入 `contentHint = 'motion'`。

---

## 2. 现有代码基线锚点（Codebase Grounding）

| 模块 | 文件与行号 | 当前实现 |
| :--- | :--- | :--- |
| 协议真值表 | `protocol/airdesk-protocol.v2.json:162-213` | 已定义 4 条 DataChannel；`clip:push` / `clip:pull` / `clip:data` 走 `ctrl-reliable` 且仅支持文本。 |
| Host 剪贴板 IPC | `electron/main.cjs:1295-1313` | `airdesk:clipboard-read/write` 校验 `authoritativeControlEnabled && sessionCapabilities.isClipboardSyncAllowed()`，文本上限 `100,000` 字符。 |
| Viewer 剪贴板 IPC | `electron/main.cjs:1461-1473` | `airdesk:viewer-clipboard-read/write` 经 `validateIpcSender(event, 'viewer')` 鉴权，双暴露于 `preload.cjs` 和 `preload-viewer.cjs`。 |
| 常用主机存储 | `electron/modules/viewer-store.cjs:74-88` | `hosts[]` 存 `hostId/hostLabel/lastLanIp/lastLanPort/lastSignalingUrl/lastMode/lastUsedMs`；`prefs` 存 `preset/preferHevc/resolution/fps/maxBitrateKbps/latencyMode`。 |
| 局域网广播与网卡过滤 | `electron/modules/lan-discovery.cjs:4-29`、`electron/modules/lan-server.cjs:91-120` | 已有 `computeSubnetBroadcast`、`collectDefaultBroadcastTargets()` 与 `isFilteredVirtualTunIpv4()`。 |
| 坐标反算 | `renderer/modules/viewer-protocol.mjs:146-175` | `computeNormalizedPoint({ clientX, clientY, rect, videoWidth, videoHeight })` 硬编码按 `contain` 计算 `renderX/renderY/renderW/renderH`。 |
| 会话停流与退出收口 | `electron/main.cjs:816-839, 1150-1175` | `will-quit`、`set-session-active(false)`、`triggerEmergencyStop` 与 `physical-override` 均有集中收口点。 |

---

## 3. 详细技术设计（Change Map）

### Track 0：v0.13.0 发版收尾
- **`README.md`**：
  - 顶栏徽章与公测版本说明由 `v0.12.1` 更新为 `v0.13.0`。
  - 在「核心特性」新增 **AI 远程代理通道（内置 MCP + 无画面纯数据直连）** 小节，注明 3 条安全护栏（默认关闭、`127.0.0.1` + Bearer Token + DNS Rebinding 防护、敏感目录绝对屏蔽与脱敏审计日志）及 Cursor / Claude Desktop 极简接入步骤。
- **Git & Release**：
  - 提交 `docs: update README for v0.13.0 AI Agent Bridge release`，打轻量/附注 Tag `v0.13.0`，用 `gh release create v0.13.0` 上传 `AirDesk Host Setup 0.13.0.exe` 与 `AirDesk Host-0.13.0-win.zip`。

---

### Phase A：双向图片剪贴板同步

#### A.1 传输通道、防串流互斥与协议设计（防输入阻塞）
- **通道选择**：**不走 `ctrl-reliable`**，复走已有的 `file-transfer` 有序 DataChannel，通过 `file:offer` 可选字段 `kind: 'clipboard_image'` 传输，沿用现有 `file-transfer.mjs:1` 统一的 `16384`（16KB）分片尺寸（兼顾 Android 与 SCTP 兼容性，不冒进改 64KB），确保数 MB 截图完全不阻塞鼠标与键盘事件。
- **独立内存接收分叉（绝不走 `fileRecvBegin` 磁盘链路）**：
  - 接收端在 `file-transfer.mjs` 收到 `file:offer` 时，按 `msg.kind === 'clipboard_image'` 显式分叉：**不调用 `airdesk:file-recv-begin`、不在 `Downloads/AirDesk` 创建 `.part` 文件、不校验 `isFileTransferAllowed()`**；
  - 改为纯内存 `Uint8Array[]` 聚合（总字节硬上限 `MAX_CLIPBOARD_IMAGE_BYTES = 8 * 1024 * 1024`，30 秒超时自动释放缓冲），收齐 `file:done` 后一次性交给 `airdesk:clipboard-write-image`（主进程仅校验 `authoritativeControlEnabled && sessionCapabilities.isClipboardSyncAllowed()`）。
- **单通道互斥锁（禁止与普通文件并发）**：
  - `file-transfer` 的裸二进制帧不带 `transferId` 帧头，依赖单通道状态 `activeIncomingFile` 归属。图片剪贴板与普通文件传输**必须共用同一把通道互斥锁**（收/发任一方占线时直接 `file:reject` 返回 `reason: 'channel_busy'` 并提示稍候重试），彻底杜绝裸二进制包串流写坏文件。
- **旧客户端 `clip:pull` 严格向后兼容**：
  - `ctrl-reliable` 沿用现有 `clip:pull`，仅新增可选字段 `prefer: 'auto' | 'text' | 'image'`。
  - **关键兼容规则**：Host 侧仅在显式收到 `prefer === 'auto' || prefer === 'image'` 时才尝试图片剪贴板分支；缺省 `prefer`（旧版 Viewer / Android / Web PWA）**一律只返回文本 `clip:data`**，绝不向不认识 `kind: 'clipboard_image'` 的旧客户端推送图片（防止旧客户端误当普通文件落盘）。

#### A.2 主进程 IPC 与权限边界
- **Host 侧（`electron/main.cjs` + `preload.cjs`，`validateIpcSender(event, 'host')`）**：
  - `airdesk:clipboard-read-image`：校验 `authoritativeControlEnabled && sessionCapabilities.isClipboardSyncAllowed()`；调用 `clipboard.readImage()`，空图返回 `{ ok: true, empty: true }`，否则 `img.toPNG()`，检查 `buf.length <= 8MB` 返回 `{ ok: true, mime: 'image/png', bytes: buf.length, buffer: buf }`。
  - `airdesk:clipboard-write-image`：校验权限 + `Buffer.isBuffer / Uint8Array` + 长度 `<= 8MB` + PNG 魔数校验（`89 50 4E 47 0D 0A 1A 0A`），调用 `nativeImage.createFromBuffer(buf)`，若 `isEmpty()` 则拒绝，否则 `clipboard.writeImage(img)`。
- **Viewer 侧（`electron/main.cjs` + `preload.cjs` + `preload-viewer.cjs`，`validateIpcSender(event, 'viewer')`）**：
  - `airdesk:viewer-clipboard-read-image` / `airdesk:viewer-clipboard-write-image`：与 Host 侧对称，单图上限 8MB + PNG 魔数校验。
- **UI 交互（`renderer/viewer.js`）**：
  - 复用现有顶栏「推送剪贴板」与「拉取剪贴板」按钮：点击推送时先调 `viewerClipboardReadImage()`，非空则经 `file-transfer`（`kind: 'clipboard_image'`）推给 Host，空则回落文本推送；拉取时 Host 先检图片再回落文本，状态栏明确提示「已推送/拉取剪贴板图片 (xxx KB)」。

---

### Phase B：Wake-on-LAN 远程唤醒

#### B.1 物理网卡 MAC 精准采集（防采到虚拟网卡）
- 新增辅助函数 `pickPrimaryPhysicalMac(networkInterfaces, preferredIpv4)`（放在 `electron/modules/wol.cjs`，纯函数便于单测）：
  - 排除 `internal === true`、排除 `mac === '00:00:00:00:00:00'`、排除 `isFilteredVirtualTunIpv4(address)`（`198.18.0.0/15`、`172.19.0.1/2`）及 Tailscale（`100.64.0.0/10`）。
  - 按网卡名黑名单排除虚拟适配器：`/tailscale|wintun|wireguard|mihomo|clash|meta|vethernet|hyper-v|vmware|virtualbox|vbox|zerotier|hamachi|loopback|teredo|isatap|bluetooth/i`。
  - 若提供 `preferredIpv4`（如当前局域网连接命中的 Host IP），优先匹配该 IP 所属网卡的 MAC；否则优先有线以太网（`ethernet`/`以太网`/`eth`/`en`）再选 Wi-Fi（`wi-fi`/`wlan`）。
- Host 侧 `lan-server.cjs` **不在无鉴权明文 UDP `airdesk:here` 中广播 MAC**（防止局域网被动扫描暴露主机物理 MAC），仅在鉴权通过后的 `client:approved`（且非 `ephemeral` 会话）中可选下发 `macAddress`，不破坏旧版客户端解析。

#### B.2 魔术包发送与持久化
- **`electron/modules/wol.cjs`**（零依赖）：
  - `parseMacAddress(raw)`：接受 `AA:BB:CC:DD:EE:FF` 或 `AA-BB-CC-DD-EE-FF`，归一化为大写冒号格式，非法输入直接拒绝。
  - `isAllowedWolBroadcastAddress(addr)`：主进程强制校验渲染进程传入的 `broadcastAddresses`，**仅放行 `255.255.255.255` 或 RFC1918 私有网段广播地址**（`10.x.x.x`、`172.16-31.x.x`、`192.168.x.x`），拒绝任意公网 IP。
  - `buildMagicPacket(mac)`：生成严格 102 字节 `Buffer`（6 字节 `0xFF` + 16 次重复 6 字节 MAC）。
  - `sendWakeOnLan({ macAddress, broadcastAddresses, port = 9, repeats = 3, intervalMs = 100 })`：通过 `dgram.createSocket('udp4')` 开启 `setBroadcast(true)`，向校验通过的广播地址（缺省复用 `lan-discovery.cjs` 的 `collectDefaultBroadcastTargets()`）发送魔术包并确保 `finally` 关闭 socket。
- **`electron/modules/viewer-store.cjs`**：
  - `hosts[]` 条目新增可选字段 `macAddress`（`string`）和 `wolBroadcast`（`string`）；加载旧版 `viewer-state.json` 时缺省为空字符串，向后兼容不丢数据。
  - 仅非 `ephemeral` 会话在 `client:approved` 时自动回填/更新 `macAddress`。
- **IPC & UI**：
  - `electron/main.cjs` + `preload.cjs` + `preload-viewer.cjs` 新增 `airdesk:viewer-send-wol`（`validateIpcSender(event, 'viewer')` 鉴权 + 私有广播地址白名单校验）。
  - Viewer「常用远程电脑」卡片：当主机有 `macAddress` 时显示 **「局域网唤醒 (WoL)」** 按钮（明确标注局域网限制，避免 Tailscale/Relay 远程用户误以为外网也能直接开机），点击发送魔术包并提示需主板 BIOS 与网卡已开启 Wake-on-LAN。

---

### Phase C：跨机画面比例与黑边适配

#### C.1 三种缩放模式定义
在 `viewer-store.cjs` 的 `prefs` 中新增 `scaleMode`（枚举 `'contain' | 'cover' | 'native'`，默认 `'contain'`，旧配置缺省自动回退 `'contain'`）：
- **`contain`（适应窗口 · 默认）**：`object-fit: contain`，完整展示远端画面，不同比例时四周留黑边。
- **`cover`（填满屏幕）**：`object-fit: cover`，铺满视口无黑边（边缘可能裁切任务栏或标题栏按钮，UI 需给出简短提示并保持一键切回 `contain`）。
- **`native`（1:1 原始像素）**：按 `videoWidth / devicePixelRatio` × `videoHeight / devicePixelRatio` 原尺寸渲染，外层容器 `overflow: auto` 支持滚动查看细节（适合 4K 台式机在 1080p 笔记本上看锐利代码）。单测需显式覆盖滚动后 `rect.left / rect.top` 为负值及 `21:9` / `9:16` 极端画面比例。

#### C.2 坐标反算统一公式（`renderer/modules/viewer-protocol.mjs`）
扩展 `computeNormalizedPoint({ clientX, clientY, rect, videoWidth, videoHeight, scaleMode = 'contain' })`：
- `contain`：按现有逻辑取 $\min(\text{boxRatio}, \text{videoRatio})$ 居中缩小，计算 `renderX/renderY/renderW/renderH`。
- `cover`：与 `contain` 相反，当 `boxRatio > videoRatio` 时以宽度撑满（`renderW = rect.width`, `renderH = rect.width / videoRatio`, `renderY = rect.top + (rect.height - renderH) / 2`）；当 `boxRatio < videoRatio` 时以高度撑满（`renderH = rect.height`, `renderW = rect.height * videoRatio`, `renderX = rect.left + (rect.width - renderW) / 2`）。
- `native`：`<video>` 元素本身尺寸即真实像素框，`renderX = rect.left`, `renderY = rect.top`, `renderW = rect.width`, `renderH = rect.height`（`getBoundingClientRect()` 已天然包含父容器 `scrollLeft`/`scrollTop` 偏移）。
- 统一裁剪 `x, y ∈ [0, 1]`，保留 5 位小数。

---

### Phase D：隐私幕布（Privacy Curtain）

#### D.1 技术实现（新增 `electron/modules/privacy-curtain.cjs`）
- **适用条件探针**：`isPrivacyCurtainSupported()` 检查 `process.platform === 'win32'` 且 Windows Build `>= 19041`（Windows 10 2004 / 11，支持 `WDA_EXCLUDEFROMCAPTURE`）。不满足条件直接返回 `{ supported: false, reason }`，Host UI 灰显不可点。
- **幕布窗口创建**：
  - 遍历 `screen.getAllDisplays()`，为每块显示器创建全屏黑底无边框 `BrowserWindow`：
    `{ x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height, frame: false, transparent: false, backgroundColor: '#000000', fullscreenable: false, alwaysOnTop: true, skipTaskbar: true, focusable: false, resizable: false, movable: false, show: false }`
  - 强制调用 `win.setContentProtection(true)`（Electron 33 在 Win10 2004+ 调用 `WDA_EXCLUDEFROMCAPTURE`，物理屏幕纯黑而 `desktopCapturer` 穿透黑窗继续正常采集真实桌面）。
  - 调用 `win.setAlwaysOnTop(true, 'screen-saver')` 与 `win.setIgnoreMouseEvents(true)`，确保不拦截远端键鼠注入，也不抢前台焦点。
  - 黑屏中心可渲染一行极暗灰色（`#1E293B`）提示：「AirDesk 隐私幕布已开启 · 移动本机鼠标或按 Ctrl+Alt+Esc 立即退出」。
  - 监听 `screen.on('display-added' | 'display-removed' | 'display-metrics-changed')`，动态同步幕布窗口覆盖。

#### D.2 五重防锁死安全网与开关归属（缺一不可）
1. **开关归属（v1 仅 Host 端可控）**：Phase D v1 **仅允许 Host 本机 UI 开启/关闭隐私幕布**，暂不开放 Viewer 远程遥控指令（零远端滥用黑屏风险，也无需改协议）；若后续二期开放远端开关再单独写协议与审批门禁。
2. **权限与媒体模式门禁**：主进程严格校验 `hasActiveSession && activeSessionMediaMode === 'av' && authoritativeControlEnabled && !sessionCapabilities.get().ephemeral`，否则拒绝开启（杜绝 `data_only` 无画面直连时误开黑幕）；切回 `view_only` 或关闭会话时立即自动撤幕。
3. **急停撤幕**：`triggerEmergencyStop` 必须第一时间调用 `privacyCurtain.disable('emergency_stop')`。
4. **断连与退出同步销毁**：`set-session-active(false)`、`app.on('will-quit')`、`process.on('uncaughtException')` 全部调用 `privacyCurtain.disable(..., { immediate: true })`，内部使用**同步 `win.destroy()`**（而非异步 `win.close()`），防止崩溃或退出瞬间黑窗残留。
5. **物理键鼠介入自动撤幕（已核实底层钩子）**：已实读 `native/win-input-helper.cs:462-471, 614-632`，helper 在 `_sessionActive == true` 时常驻 `WH_MOUSE_LL` 钩子并通过 `(info.flags & LLMHF_INJECTED) == 0 && info.dwExtraInfo != AIRDESK_MAGIC` 全时检测物理鼠标移动——即使远端完全静默，主人只要动一下台式机实体鼠标就会立刻触发 `physical_mouse_override`，主进程据此瞬间撤幕；且每次新会话默认关闭、不跨会话持久化。

---

## 4. 风险矩阵与缓解措施（What Could Break）

| 风险点 | 后果 | 缓解方案 |
| :--- | :--- | :--- |
| 图片剪贴板塞进 `ctrl-reliable` | 鼠标/键盘输入卡顿甚至 SCTP 队头阻塞 | 强制走 `file-transfer` 分片通道 + 8MB 硬上限 + 单并发锁 |
| 恶意或损坏 PNG 写入剪贴板 | `nativeImage` 异常或内存暴涨 | 校验 8 字节 PNG 魔数 + 8MB 上限 + `img.isEmpty()` 拒绝 |
| WoL 采到 Tailscale/Clash 虚拟 MAC | 唤醒包发到假 MAC 无法开机 | 虚拟网卡名称与网段双黑名单 + 优先匹配直连同网段物理网卡 |
| 隐私幕布在老 Windows 或特殊显卡驱动下导致远端也黑屏 | 远端看不到画面、主人本机也黑屏 | 严格限制 Win10 Build `>= 19041` + 动本机鼠标/`Ctrl+Alt+Esc`/断连瞬间撤幕 + 双机真机实测确认穿透效果 |
| `cover`/`native` 模式下鼠标点偏 | 远程操作错位 | `computeNormalizedPoint` 纯函数单测覆盖三模式四象限与边缘裁剪 |
| 旧版 `viewer-state.json` 缺少新字段 | 升级后崩溃或配置被清空 | `viewer-store.cjs` 所有新字段均给安全缺省值，写升级迁移单测 |

---

## 5. 分阶段实施与验证计划（Execution & Verification）

严格按原子阶段推进，每阶段完成后跑满三套测试（`protocol/verify-contracts.mjs`、`airdesk-desktop-host test`、`airdesk-relay-server test`）并支持独立红队复核：

1. **Track 0（预计 1 次提交）**：更新 `README.md` → 推 `main` → 打 `v0.13.0` Tag 并发布 GitHub Release（附带双产物）。
2. **Phase A（图片剪贴板）**：协议扩展 → 主进程/Preload 图片剪贴板 IPC → `file-transfer` 图片收发 → 8MB/魔数/权限拦截单测。
3. **Phase B（Wake-on-LAN）**：`wol.cjs` + 物理 MAC 筛选 → `lan-server.cjs` 上报 + `viewer-store.cjs` 持久化 → Viewer UI 按钮 → 102 字节 Magic Packet 与虚拟网卡过滤单测。
4. **Phase C（画面比例适配）**：`computeNormalizedPoint` 三模式数学实现 → `viewer-store.cjs` `scaleMode` 持久化 → Viewer 顶栏缩放选择器 → 坐标反算边界单测。
5. **Phase D（隐私幕布）**：`privacy-curtain.cjs` + 主进程五重安全网联动 + Host UI 开关 → 状态机与防锁死联动单测 → **双机真机实测 WGC 穿透不黑屏**。
6. **v0.14.0 发版**：版本号升至 `0.14.0`，打 Windows 安装包，双机实测并发布 Release。
