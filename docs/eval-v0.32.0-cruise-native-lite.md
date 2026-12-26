# AirDesk `v0.32.0` 技术评估：巡航轻内核（Cruise Native-Lite）与双模演进决策

> **评估基准日期**：2026-12-25  
> **实测样本**：`DESKTOP-JK4G2VO` ↔ `desk-ts`（RTX 5080 / Tailscale `100.127.63.64:47820` / `v0.28.2` @ `5eed353`）

---

## 1. 实测量化基线对比

| 指标 | 巡航 WebRTC（`v0.28.2` 优化后） | 音爆原生侧车（Mach Native） | 差值分析 |
| :--- | :---: | :---: | :--- |
| 分辨率 & 帧率 | `2560×1600` @ **57–61 fps** | `1920×1200` (WAN 自适应) @ **59 fps** | 巡航已全面解锁 60fps 硬编 |
| 编码器 | `MediaFoundationVideoEncodeAccelerator` (HEVC) | `AirDeskMachSidecar` (DXGI + Async MF HEVC) | 均为真硬编 |
| 编码耗时 | **7.8–8.3 ms** | **3.5–4.3 ms** | 侧车省去 Chromium 抓屏拷贝（约 `4ms`） |
| 接收端缓冲（JB） | **17–19 ms**（自愈 2s 回落） | **0 ms** | WebRTC JitterBuffer 固有下限（约 `18ms`） |
| 解码耗时 | **0.9–1.9 ms** | **0.5–0.6 ms** | WebCodecs 略快约 `1ms` |
| **估算端到端延迟** | **28.0–31.7 ms**（远优于 45–70ms 目标） | **6.1–6.8 ms** | 差值约 `22–25ms` |
| 弱网/跨平台兼容性 | **100% 全平台**（Win/macOS/Android/Web PWA，原生 GCC+FEC+NACK） | 仅 Windows Host + 支持 WebCodecs/MediaCodec 端 | WebRTC 弱网韧性显著更强 |

---

## 2. 结论与决策建议

### 建议：**保持「巡航 WebRTC + 音爆 Native」清晰分工，暂不将巡航默认替换为 Native-Lite**

1. **收益边际已足够低**：经过 `v0.28.2` 优化（能力感知 60fps + 收紧 JB 归零排空 + SFB 200ms 唤醒），巡航 WebRTC 在 `2560×1600` 下的实测端到端延迟已压缩至 **`28–32ms`**，远超原定 `45–70ms` 办公流畅门槛，日常写代码、看文档与远程运维已无明显拖影。
2. **避免维护双套弱网拥塞控制**：巡航模式的核心使命是**公网 TURN / 弱网 / 跨平台（含 Web PWA 与 macOS）零配置稳连**，WebRTC 内建的 GCC 带宽估计、NACK/FEC 与自适应丢包恢复在公网高抖动场景远优于自研 DataChannel 传输。
3. **重度低延迟场景已有原生音爆兜底**：对延迟极度敏感的场景（设计精修、高帧交互、游戏）可直接一键切换至已成熟的 **音爆 · Mach Native**（实测 **`6.1–6.8ms`** 端到端 + `0ms` 缓冲）。

### 后续演进触发条件
- 仅当未来出现「需要在纯局域网下以 `<15ms` 延迟长期低码率办公（如 4K 静态文字 + 极低带宽）」需求时，再以**可选配置档**形式复用现有 `airdesk-mach-encoder.exe` 新增 `cruise_lite` 省流 Profile（`4:2:0 8-bit / 1.5–12 Mbps / 空闲跳帧`），保持巡航默认管线零复杂度膨胀。
