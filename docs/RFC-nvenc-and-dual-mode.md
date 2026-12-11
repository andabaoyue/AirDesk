# RFC: AirDesk NVENC 硬编低延迟修复与双连接模式架构改造

日期：2026-12-11
基线：`main @ bd24dc9`（v0.12.0）

---

## 一、问题与目标定义

1. **延迟与流畅度问题**
   - 笔记本（Dell G15, Win11）经 Tailscale 直连台式机（RTX 5080）时，鼠标操控延迟偏高、手感发粘。
   - **验收目标**：台式机稳定走 MediaFoundation NVENC 硬编（`powerEfficientEncoder: true`），桌面控桌面默认 60fps，消除软编回退。
2. **双连接场景解耦**
   - **模式一（临时协助 / 一次性远程）**：帮别人临时操作，零门槛接入、用完即焚、零信任残留、隐私隔离（不发持久 Token、不写历史主机、可禁用文件传输与剪贴板同步）。
   - **模式二（个人常驻 / 无人值守）**：异地长期控自己电脑，跨重启持久在线、免确认直连、直连不通自动回退 Relay 中继。

---

## 二、源码核查与现状定位

- **硬编失效链路**：
  - `renderer/modules/viewer-protocol.mjs`：`VIEWER_LATENCY_MODES` 中 `ultra_low` 与 `balanced` 下发 `contentHint: 'motion'`；`viewer.js` 基线默认 `latencyMode: 'balanced'`。
  - `renderer/host.js`：收到 `policy` 后直接应用 `motion` 到视频轨；且 L802–829 的 `auto` 兜底检测到 `powerEfficientEncoder === false` 时又切去 `motion`，在 Electron 33 / Chromium 130 上将轨道锁死在 OpenH264 软编。
  - `renderer/viewer.js`：默认预设为 `office`（30fps），单帧间隔 33.3ms。
- **双模式混用现状**：
  - `electron/modules/trust-store.cjs` 已有 `host-identity.json`、`trusted-tokens.json`、scrypt 无人值守密码、`autoStartOnBoot`、`autoHostOnStartup`。
  - `electron/modules/lan-server.cjs`、`airdesk-relay-server/server.mjs` 与 `renderer/viewer.js` 目前对所有通过审批的会话统一发持久化 `sessionToken` 并写入历史主机列表，未区分一次性协助与个人常驻。

---

## 三、分期改造方案

### Phase A：NVENC 硬编修复与低延迟优化（本阶段先落地）

1. `airdesk-desktop-host/renderer/modules/viewer-protocol.mjs`
   - `VIEWER_LATENCY_MODES` 移除 `contentHint: 'motion'`（延迟模式只控制 `playoutDelayHintSec`，仅 `sharp_text` 显式透传 `detail`）；`VIEWER_SCENE_PRESETS` 不再标 `motion`。
   - `buildViewerPolicyPayload` 仅在 `contentHint` 非空时携带该字段。
2. `airdesk-desktop-host/renderer/host.js`
   - 移除 L802–829 检测到软编时切 `activeVt.contentHint = 'motion'` 的反向兜底，改为只记录诊断日志。
   - `policy` 处理器忽略对端下发的 `motion`（仅接受 `auto` / `detail`），防止旧版客户端或手机端把台式机打回软编。
3. `airdesk-desktop-host/renderer/viewer.js`
   - 桌面端默认预设从 `office (30fps / 8M)` 调整为 `smooth (1080p 60fps / 16M)`。
4. `airdesk-desktop-host/test/run-tests.mjs`
   - 更新策略单测与回归断言，钉死“不再下发或应用 `motion` 触发软编”。

### Phase B：临时协助 vs. 个人常驻双模式改造（下阶段推进）

1. **协议向后兼容扩展**：`client:join` 增加可选 `sessionKind: 'ephemeral' | 'persistent'`（缺省 `persistent`）；`client:approved` 增加 `ephemeral: boolean` 与 `capabilities: { fileTransfer, clipboardSync }`。
2. **临时协助（`ephemeral`）**：一次性协助码（5 分钟过期、用完即毁）+ 弹窗确认；Host 跳过 `trustStore.issueToken()`、不下发 `sessionToken`；Viewer 跳过 `viewerSaveToken` 与 `viewerUpsertHost`；DataChannel 入口按 `capabilities` 强制拦截文件传输与剪贴板。
3. **个人常驻（`persistent`）**：保留 `trust-store.cjs` 持久化与无人值守密码；补齐开机桌面交互自启引导及 Viewer 端「直连超时 → 自动回退 Relay 中继」。

---

## 四、影响面与隐患兜底

- **旧版 Android 客户端兼容**：`sessionKind` 缺省按 `persistent`；Host 端静默忽略旧客户端发来的 `contentHint: 'motion'`。
- **台式机 `localStorage` 残留 `motion`**：建议在台式机 Host 设置中确认编码策略为 `auto`（必要时后续加一次性迁移）。
- **原生 helper 二进制**：打包前必须执行 `npm run prebuild:win`。
- **回滚策略**：Phase A 与 Phase B 独立 Commit（不打 Tag），可单笔 `git revert`。

---

## 五、测试验证清单

1. 本地自动化：`cd airdesk-desktop-host && npm test` 全绿。
2. 台式机实机联调：动态画面下 `/api/health` 显示 `H264` + `powerEfficientEncoder: true`，帧率 55–60fps，抖动缓冲 `< 30ms`，真实鼠标拖动无明显发粘。
