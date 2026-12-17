# AirDesk `v0.26.1`（巡航模式全档位甜点调优：温和放宽码率 + 延迟全面提速）执行方案

> **前置基线**：`v0.26.0`（巡航 GPU CAS 锐化 + 静帧清晰度增强 + 双端真硬编/硬解智能 HEVC）已合入并 5/5 门禁全绿。  
> **定位**：基于 `v0.26.0` 已经拿到的 **HEVC 25–35% 压缩红利 + 静帧 12fps 节能底座**，用极低成本做一次**纯参数/策略级精准调优（零协议破坏、零音爆侵入、零重型重构）**——温和放宽巡航各档位码率上限与起跳码率，并系统性收紧巡航缓冲与 JitterBuffer 自愈阈值，在每小时仅多花 ~200–400 MB 真实办公流量的前提下，让全档位同时获得**画质跃升 + 延迟直降 25–45ms**。  
> **适用平台**：Windows Electron 桌面端（`airdesk-desktop-host`）+ Android Flutter 原生端（`airdesk-android`）。

---

## 0. 必须死守的 6 条红线

1. **音爆引擎绝对零改动**：严禁修改 `engines/mach/mach-engine.mjs`、`engines/mach/mach_engine.dart` 以及 `JITTER_BUFFER_PROFILES.mach` / `JitterBufferProfile.mach`（`90 / 190 / 50ms`）；巡航最高码率严格封顶 `35 Mbps`，与音爆（`40–100 Mbps · 原生 1:1 锁 · 高刷 90/120Hz`）保持清晰边界。
2. **不破坏既有预设 ID 与老配置迁移**：
   - 桌面端保留全部 6 个既有 ID（`lan_ultra` / `lan_2k` / `smooth` / `wan_game` / `office` / `wan_eco`）及两组结构；
   - Android 端保留全部 5 个 `ScenePreset` 枚举值（`lanHighFps` / `officeClear` / `nativeUltra` / `wanHighFps` / `wanEco`，`ScenePreset.values.length == 5`）及所有旧 ID 迁移映射（`ultra_fast` / `high_fps` / `remote_net` / `power_saver`）。
3. **中继服务端硬顶优先权不变**：巡航中继客户端上限从 `8M` 放宽至 `12M` 后，若中继服务端配置了 `RELAY_MAX_BITRATE_KBPS`（例如 `8000` 或 `6000`），仍必须严格按 `Math.min(maxKbps, relayMaxBitrateKbps)` 封顶并标注 `capReason = 'relay_cap'`。
4. **Electron 33 NVENC 硬编红线**：所有预设的 `contentHint` 仅允许 `'detail'` 或 `''`（自动映射 `'detail'`），**严禁出现 `'motion'`**。
5. **下拉菜单选项值与预设值 100% 闭环**：桌面端 `index.html` 的 `#vHudBitrateSelect` 必须包含所有预设用到的 `maxBitrateKbps` 值（补齐 `12000` 与 `24000`），防止 `syncTuningSelectsFromPrefs()` 选中空项。
6. **同步更新既有严格数值断言单测**：本次调优涉及 `resolvePolicyBitrateCapKbps`、`computeTieredVideoBitrates`、`VIEWER_SCENE_PRESETS`、`VIEWER_LATENCY_MODES`、`JITTER_BUFFER_PROFILES`、`JitterBufferProfile.lan / wan` 等既有单测硬编码数值，必须按 §5 清单精准更新断言并补齐新回归用例，严禁注释或删除测试。

---

## 1. 全档位重整蓝图（为什么其他档位也值得一起优化）

在 `v0.26.0` 落地 **静帧清晰度增强（阅读时自动降帧）+ 智能 HEVC** 之后，巡航原有预设暴露出 4 处明显“旧时代保守遗留”：
- **桌面 `office`（6M）与 Android 默认 `officeClear`（10M）仍锁死 `30fps`**：现在停手阅读会自动降到 12fps 省流，动鼠却白白锁在 30fps（多 `~17ms` 帧间隔与拖影），升级 `60fps` 实际办公流量只涨 ~15–20%，跟手度直接翻倍；
- **Android `nativeUltra`（25M）锁 `30fps`**：25–28M 配合 HEVC 足以驱动原生 60fps 办公；
- **弱网兜底 `wan_eco`（2.5M）切窗容易糊块**：放宽到 `4M`（真实均值只多 ~100 MB/h），720p 切窗清晰度质的提升；
- **中继起跳 `2.5M` + 缓冲 `15/30/50ms` + JB 软排空 `240–360ms` 过于保守**：收紧缓冲与 JB 阈值几乎 **0 额外流量成本**，即可把公网抖动后的延迟滞留压低 30–40%。

### 1.1 桌面端 6 档巡航预设全表（`viewer-protocol.mjs`）

| 分组 | ID | 旧参数（v0.26.0） | **新参数（v0.26.1）** | 典型办公真实均值（HEVC） | 优化要点 |
| :---: | :--- | :--- | :--- | :---: | :--- |
| LAN | `lan_ultra` | `native · 60fps · 35M · 0ms` | **保持 `native · 60fps · 35M · 0ms`** | `2.5–5.0 Mbps` | 守住巡航 35M 顶界，不越界音爆 |
| LAN | `lan_2k` | `1440p · 60fps · 20M · 0ms` | **`1440p · 60fps · 24M · 0ms`** | `1.8–3.2 Mbps` | 与 `sdp-codec` LAN 2K 24M 对齐，2K 滚屏零块效应 |
| LAN | `smooth` *(桌面默认)* | `1080p · 60fps · 16M · 0ms` | **保持 `1080p · 60fps · 16M · 0ms`** | `1.3–2.2 Mbps` | 保留既有默认契约，靠 JB 提速与高起跳进一步降延迟 |
| WAN | **`wan_game`** *(★ 跨网甜点)* | `1080p · 60fps · 8M · 15ms (wan_low)` | **`1080p · 60fps · 12M · 10ms (wan_low)`** | `1.2–2.0 Mbps` (~540–900 MB/h) | **黄金甜点主力**：中继/Tailscale 跨网切窗秒清，延迟直降 ~30ms |
| WAN | **`office`** *(异地办公)* | `1080p · 30fps · 6M · 30ms (balanced)` | **`1080p · 60fps · 8M · 20ms (balanced)`** | `0.9–1.6 Mbps` (~400–720 MB/h) | **告别 30fps 发粘**：靠静帧 12fps 省流、动鼠即享 60fps |
| WAN | **`wan_eco`** *(蜂窝/弱网)* | `720p · 30fps · 2.5M · 30ms (balanced)` | **`720p · 30fps · 4M · 20ms (balanced)`** | `0.6–1.1 Mbps` (~270–500 MB/h) | 消灭 2.5M 切窗重度马赛克，保留极低耗流底线 |

### 1.2 Android 端 5 档巡航预设全表（`airdesk_models.dart`）

| Enum 值 | ID | 旧参数（v0.26.0） | **新参数（v0.26.1）** | 优化要点 |
| :--- | :--- | :--- | :--- | :--- |
| `lanHighFps` | `lan_high_fps` | `1080p@60 · 16M · ''` | **`1080p@60 · 18M · 'detail'`** | 统一 `'detail'` 保护硬编与小字锐利度 |
| **`officeClear`** *(★ 默认)* | `office_clear` | `1080p@30 · 10M · 'detail'` | **`1080p@60 · 10M · 'detail'`** | **手机默认档直接升 60fps**：10M 足够 HEVC 1080p60，触控拖动跟手度翻倍 |
| `nativeUltra` | `native_ultra` | `native@30 · 25M · 'detail'` | **`native@60 · 28M · 'detail'`** | 释放 28M 带宽潜力，高分屏办公不再受限于 30fps |
| **`wanHighFps`** *(跨网甜点)* | `wan_high_fps` | `1080p@60 · 8M · ''` | **`1080p@60 · 12M · 'detail'`** | 对齐桌面 `wan_game` 12M 跨网甜点 |
| `wanEco` | `wan_eco` | `720p@30 · 2.5M · ''` | **`720p@30 · 4M · 'detail'`** | 对齐桌面 `wan_eco` 4M，消除重度糊屏 |

---

## 2. 跨档位通用引擎调优（4 项核心杠杆，几乎 0 额外流量）

### 2.1 码率包络与起跳码率优化（`airdesk-desktop-host/renderer/modules/sdp-codec.mjs`）
1. **`resolvePolicyBitrateCapKbps`**：
   - `relay` 通道上限：`8000` → **`12000 kbps`**（`lan` 通道保持 `35000 kbps`）；
   - 注意：中继服务端若下发了 `relayMaxBitrateKbps`，`cruise-engine.mjs` 仍按 `Math.min(maxKbps, relayMaxBitrateKbps)` 严格封顶。
2. **`computeTieredVideoBitrates`**：
   - **`isRelay`（公网中继）**：
     - `fps >= 60`：`{ minKbps: 1000, startKbps: 4000, maxKbps: 12000 }`（旧 `600 / 2500 / 8000`）
     - `fps < 60`：`{ minKbps: 800, startKbps: 3000, maxKbps: 8000 }`（旧 `600 / 2500 / 6000`）
   - **`activePeerIsOverlay`（Tailscale / ZeroTier 异地直连）**：
     - `fps >= 60`：`{ minKbps: 1200, startKbps: 6000, maxKbps: 18000 }`（旧 `800 / 4000 / 14000`）
     - `fps < 60`：`{ minKbps: 1000, startKbps: 4500, maxKbps: 12000 }`（旧 `800 / 4000 / 10000`）
   - **`isLan`（局域网 / USB 直连）**：
     - `startKbps`：`fps >= 60 ? 10000 : 7000`（旧 `8000 / 6000`），进场首秒即清；
     - `native@60`：`24000 → 28000`；`1440p@60`：`23000 → 24000`；其余档位保持不变。

### 2.2 延迟缓冲与 JitterBufferGuard 全面收紧（双端同步）
1. **桌面 `VIEWER_LATENCY_MODES`**（`viewer-protocol.mjs`）：
   - `ultra_low`：`0ms`（不变）
   - `wan_low`：`15ms` → **`10ms`**（`0.010s`，文案 `异地低延迟 (10ms 缓冲)`）
   - `balanced`：`30ms` → **`20ms`**（`0.020s`，文案 `均衡流畅 (20ms 缓冲)`）
   - `sharp_text`：`50ms` → **`35ms`**（`0.035s`，文案 `文字锐利 (35ms 缓冲)`）
2. **桌面 `JITTER_BUFFER_PROFILES`**（`jitter-buffer-guard.mjs`，**`mach` 档 `90/190/50` 严禁修改**）：
   | 档位 | `baseTargetMs` | `softMs`（旧→新） | `hardMs`（旧→新） | `healthyMs`（旧→新） |
   | :--- | :---: | :---: | :---: | :---: |
   | `ultra_low` | `0` | `200 → 150` | `380 → 290` | `120 → 90` |
   | `wan_low` | `10` | `240 → 165` | `420 → 310` | `150 → 100` |
   | `balanced` | `20` | `300 → 210` | `500 → 380` | `190 → 130` |
   | `sharp_text` | `35` | `360 → 260` | `580 → 440` | `230 → 160` |
   - `SOFT_COOLDOWN_MS`：`8000ms → 6000ms`（公网偶发抖动后更快排空恢复低延迟）。
3. **Android `JitterBufferProfile`**（`airdesk-android/lib/services/jitter_buffer_guard.dart`，**`mach` 档严禁修改**）：
   - `lan`：`softMs: 150, hardMs: 290, healthyMs: 90`（旧 `200 / 380 / 120`）
   - `wan`：`softMs: 175, hardMs: 330, healthyMs: 105`（旧 `260 / 440 / 160`）
   - 默认 `softCooldownMs`：`8000 → 6000`。

### 2.3 弱网 ABR 地板温和放宽 + 回血提速（`abr-controller.mjs`）
- `computeAbrFloorKbps(isLanLike)`：LAN 保持 `2500`，WAN 从 `800` → **`1200 kbps`**（避免单次抖动把 1080p 砸到 800 kbps 不可读；极端劣网仍由 `scaleResolutionDownBy` 1.5x/2.0x 兜底保流畅）；
- WAN 恢复节奏提速：
  - `requiredHealthyTicks`：LAN 保持 `4`（8s），WAN 从 `6`（12s）收紧至 **`4`（8s）**；
  - `rampCooldownMs`：WAN 从 `12000ms`（退避 `24000ms`）收紧至 **`8000ms`（退避 `16000ms`）**；
  - WAN 恢复步长下限：`Math.max(600, Math.min(1600, Math.round(state.baseMaxKbps * 0.15)))`（旧 `300..1200`）——抖动结束后 8–16 秒内即可回血高清。

### 2.4 静帧清晰度增强甜点微调（`static-frame-boost.mjs` & `host.js`）
- 默认 `boostFps`：`10` → **`12`**（仍在 `8–12fps` 区间，光标闪烁与动鼠首帧唤醒更无感）；
- 静帧保底码率预算 `computeBoostTargetKbps`：`2500` → **`3500 kbps`**（仍按 `Math.min(baseMaxKbps, Math.max(currentTargetKbps, 3500))` 封顶，绝不突破预设与中继上限），并同步更新 `host.js` L1573 `ramp_up` 保底为 `Math.min(abr.state.baseMaxKbps, Math.max(abrAdjustment.targetKbps, 3500))`（顺手消除超过低码率 `baseMaxKbps` 的边界隐患）。

---

## 3. 分批实施计划（精简 2 Batch，1 天内可闭环）

### Batch 1｜桌面端参数调优 + UI 下拉对齐 + 单测更新

#### 精确改动文件列表（8 个）
1. `airdesk-desktop-host/renderer/modules/sdp-codec.mjs`（`resolvePolicyBitrateCapKbps` 与 `computeTieredVideoBitrates`）
2. `airdesk-desktop-host/renderer/modules/viewer-protocol.mjs`（`VIEWER_SCENE_PRESETS` 与 `VIEWER_LATENCY_MODES`）
3. `airdesk-desktop-host/renderer/modules/jitter-buffer-guard.mjs`（巡航 4 档阈值 + `SOFT_COOLDOWN_MS = 6000`）
4. `airdesk-desktop-host/renderer/modules/abr-controller.mjs`（WAN floor `1200`、恢复 ticks/cooldown/step）
5. `airdesk-desktop-host/renderer/engines/cruise/static-frame-boost.mjs`（`boostFps = 12`、静帧保底 `3500`）
6. `airdesk-desktop-host/renderer/host.js`（`static_boost` `ramp_up` 分支改为 `Math.min(abr.state.baseMaxKbps, Math.max(abrAdjustment.targetKbps, 3500))` 与 `12fps`）
7. `airdesk-desktop-host/renderer/index.html`（`#vHudBitrateSelect` 增补 `12000` / `24000` 选项；`#vHudLatencySelect` 文案同步 `10ms` / `20ms` / `35ms`；版本角标升 `v0.26.1`）
8. `airdesk-desktop-host/test/run-tests.mjs`（同步更新既有精确断言，新增 `v0.26.1` 巡航甜点调优回归用例）

#### Batch 1 验收门禁命令
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
node d:\GAME\desktop\protocol\lint-ui.mjs
node d:\GAME\desktop\airdesk-desktop-host\test\run-tests.mjs
node d:\GAME\desktop\airdesk-relay-server\test\smoke.mjs
```

---

### Batch 2｜Android 端预设/JB 同步调优 + 版本与文档收口

#### 精确改动文件列表（8 个）
1. `airdesk-android/lib/models/airdesk_models.dart`（5 档 `ScenePreset` 同步升级并统一 `contentHint: 'detail'`）
2. `airdesk-android/lib/services/jitter_buffer_guard.dart`（`lan` `150/290/90`、`wan` `175/330/105`、`softCooldownMs = 6000`；`mach` 保持 `90/190/50` 不动）
3. `airdesk-android/test/dual_mode_engine_test.dart`（同步更新 L153–L154 对 `JitterBufferProfile.lan.softMs` / `wan.softMs` 的断言，保持 `mach` 断言零改动）
4. `airdesk-android/test/phase_a1_test.dart`（新增断言验证 `officeClear.fps == 60`、`wanHighFps.bitrateKbps == 12000`、`wanEco.bitrateKbps == 4000` 且全员 `contentHint != 'motion'`）
5. `airdesk-desktop-host/package.json`（`"version": "0.26.1"`）
6. `airdesk-android/pubspec.yaml`（`version: 0.26.1+2601`）
7. `CHANGELOG.md`（新增 `## [v0.26.1]` 调优记录）
8. `README.md` & `README.zh-CN.md`（如需，微调巡航延迟/甜点档说明）

#### 全量 5/5 门禁命令
```powershell
node d:\GAME\desktop\protocol\verify-contracts.mjs
node d:\GAME\desktop\protocol\lint-ui.mjs
node d:\GAME\desktop\airdesk-desktop-host\test\run-tests.mjs
node d:\GAME\desktop\airdesk-relay-server\test\smoke.mjs
cd d:\GAME\desktop\airdesk-android; flutter analyze; flutter test
```

---

## 4. 需同步更新的既有硬编码单测锚点清单（防执行踩坑）

| 文件 | 行号锚点 | 原断言 | 同步更新值 |
| :--- | :--- | :--- | :--- |
| `airdesk-desktop-host/test/run-tests.mjs` | `L153-L165`, `L1200`, `L3668` | `computeTieredVideoBitrates` 旧值 | 对齐 §2.1 新包络值 |
| `airdesk-desktop-host/test/run-tests.mjs` | `L1171` | `resolvePolicyBitrateCapKbps(relay) === 8000` | `12000` |
| `airdesk-desktop-host/test/run-tests.mjs` | `L2427`, `L3496`, `L3498`, `L3618` | `sharp_text 0.05` / `wan_low 0.015` | `0.035` / `0.010` |
| `airdesk-desktop-host/test/run-tests.mjs` | `L3608`, `L3639`, `L3643-L3650` | `wan_game 8000`, `lan_2k 20000`, `office 30fps/6000`, `wan_eco 2500` | `12000`, `24000`, `60fps/8000`, `4000` |
| `airdesk-desktop-host/test/run-tests.mjs` | `L7605` 及附近 | `JITTER_BUFFER_PROFILES.ultra_low.softMs === 200` 等 | 对齐 §2.2 新阈值（`mach` 不变） |
| `airdesk-desktop-host/test/run-tests.mjs` | `runV026CruiseQualityTests` | `targetFps === 10` | `12` |
| `airdesk-android/test/dual_mode_engine_test.dart` | `L153-L154` | `lan.softMs == 200`, `wan.softMs == 260` | `150`, `175`（`mach` 90/190/50 保持不变） |

---

## 5. 真机验收指标（4 项）

| # | 验收场景 | 通过标准 |
| :---: | :--- | :--- |
| 1 | **公网/中继跨网甜点（`wan_game` / `wanHighFps` 12M）** | 1080p@60 HEVC 切窗与快速滚屏无明显块状模糊；端到端交互延迟较 `v0.26.0` `office` 档下降 **25–45ms**；静置 2 秒后码率自动回落 `< 0.5 Mbps`，1 小时典型办公耗流控制在 **0.55–0.95 GB**。 |
| 2 | **Android 默认档（`officeClear` 1080p@60 · 10M）** | 手机触控拖动与滑动网页 60fps 顺滑跟手，文字配合 CAS 清晰锐利，不再出现 30fps 拖影。 |
| 3 | **公网抖动后延迟恢复** | 模拟 200ms 瞬时抖动后，巡航 `JitterBufferGuard` 在 6–10 秒内自动排空回落至 `10–25ms` 区间，不长期滞留 200ms+ 缓冲；ABR 降级后 8–16 秒内自动恢复。 |
| 4 | **音爆与服务端硬顶零回归** | `engines/mach/` 零改动；当 `RELAY_MAX_BITRATE_KBPS=6000` 时，巡航 `12M` 预设仍严格封顶 `6000 kbps` 并上报 `capReason = 'relay_cap'`。 |
