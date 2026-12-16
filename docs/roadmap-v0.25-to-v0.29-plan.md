# AirDesk `v0.25.0 → v0.29.0+` 线性演进总方案

> **当前基线**：`v0.24.0` 已在笔记本、台式机（`desk-ts`）、Android 手机三端落地「巡航 · Cruise / 音爆 · Mach」双模式物理隔离架构。  
> **版本原则**：AirDesk 已是日常主力使用的正式持续演进软件，不再设置人为的 `v1.0.0` 分水岭，统一按 **`v0.25.0 → v0.26.0 → v0.27.0 → v0.28.0 → v0.29.0 → v0.30.0...`** 线性小步快跑迭代；每个版本保持低耦合、独立验收、随时可回滚。

---

## 总览节奏

| 版本 | 阶段代号 | 核心主题 | 关键技术与体验交付 |
| :--- | :--- | :--- | :--- |
| **`v0.25.0`** | **P10** | 双模式立绘美化 & 统一签名 | 固化 Android 正式 Keystore 签名；斜线大圆接入**初澜（像素）**/**哈基米（高清）**双情绪立绘联动 + 版权边界声明 |
| **`v0.26.0`** | **P11** | 巡航模式画质拔高 | 客户端轻量 GPU 锐化（CAS/FSR1）、静帧清晰度增强（降帧 + `detail` + 码率向静帧集中）、双端 HEVC/AV1 省流优先 |
| **`v0.27.0`** | **P12** | 全平台拓展（平板 + macOS） | Android 平板大屏/分屏/外接键鼠深度适配；macOS（Apple Silicon）双模式架构、斜线大圆与高刷硬编完整闭环 |
| **`v0.28.0`** | **P13** | 音爆二期底层升级 | 基于 `engines/mach/` 插槽引入轻量原生抓屏硬编（DXGI/WGC + NVENC）与 WebCodecs/硬解管线，冲击真 4:4:4 与 `<10ms` |
| **`v0.29.0+`** | **P14** | 稳定性打磨与国际化 | 社区多机型实测收敛、公网中继并发压测加固、EN/ZH 全量双语文案闭环（后续沿 `v0.30.0`、`v0.31.0` 持续演进） |

---

## 一、`v0.25.0`（P10）：双模式立绘美化 & 统一 Android 正式签名

> **定位**：最先落地的一版，既一劳永逸解决 Android 覆盖安装签名冲突，又把 AirDesk 最具辨识度的“斜线大圆双模式交互”做出独一无二的品牌灵魂。

### 1.1 Step 1（先落基础设施）：统一 Android 正式 Keystore 签名
* **目标**：确保以后无论是 `desk-ts` 本地编自用包，还是 GitHub Actions 发布 Release 包，全部使用**同一把正式签名证书**，手机端永久支持直接覆盖安装，彻底告别 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`。
* **落地方案**：
  1. 用 JDK `keytool` 生成一把长期有效（25 年+）的 `airdesk-release.jks`（严禁提交进 Git，`.gitignore` 已隔离 `*.jks` / `key.properties`）；
  2. 本地侧：在 `desk-ts`（及可选本机离线备份）配置 `airdesk-android/android/key.properties`（指向本地 `.jks` 路径、别名与密码，直接兼容现有 [build.gradle.kts](file:///d:/GAME/desktop/airdesk-android/android/app/build.gradle.kts#L34-L70)）；
  3. 云端侧：将 `.jks` 转 Base64 写入 GitHub Secrets（`AIRDESK_KEYSTORE_BASE64`、`AIRDESK_KEYSTORE_PASSWORD`、`AIRDESK_KEY_ALIAS`、`AIRDESK_KEY_PASSWORD`），直接匹配现有 [.github/workflows/release.yml](file:///d:/GAME/desktop/.github/workflows/release.yml#L70-L89)；
  4. 手机端做最后一次过渡安装切到这把统一正式签名后，后续所有版本均 100% 无损覆盖升级。

### 1.2 Step 2：斜线大圆双角色情绪立绘联动（初澜 vs 哈基米）
* **创意与隐喻**：
  * **左上 · 巡航（Cruise / 省流稳连）** → **初澜（像素立绘）**：以像素艺术的轻盈、复古与低负载感，直观传递“省流、轻快、长续航”；
  * **右下 · 音爆（Mach / 满码原画）** → **哈基米（虚拟歌姬高清非像素立绘）**：以细腻高精度画风，直观传递“不计流量、满码原画、细节拉满”。
* **四态素材契约（双端统一目录与命名）**：
  * 桌面端：`airdesk-desktop-host/renderer/assets/modes/`（自动被 `package.json` 的 `renderer/**/*` 打包，且 `index.html` 现有 CSP `img-src 'self' data:` 零改动放行）；
  * Android 端：`airdesk-android/assets/modes/`（在 `pubspec.yaml` 登记 `assets: - assets/modes/`）；
  * 4 个标准资源文件：
    1. `chulan_normal.png`（初澜像素 · 普通表情，透明底，原始低分辨率整数倍 PNG）
    2. `chulan_smile.png`（初澜像素 · 笑脸表情，透明底，同尺寸对齐防切换抖动）
    3. `hakimi_normal.webp`（哈基米高清 · 普通表情，透明底有损/无损 WebP，建议 `512×512`、单张压至 `≤ 150 KB` 控包体）
    4. `hakimi_smile.webp`（哈基米高清 · 笑脸表情，透明底，同锚点对齐，单张 `≤ 150 KB`）
* **关键渲染防坑要点**：
  1. **像素图防糊铁律**：初澜立绘在桌面端强制 `image-rendering: pixelated;`（SVG `<image>` / HTML `<img>`），在 Android 端强制 `FilterQuality.none`，杜绝双线性插值把像素边缘糊掉；
  2. **构图与文字可读性**：立绘裁切在对应半圆扇区内（复用现有 `/` 斜线 `clipPath` + `5px/5dp` 中缝死区），立绘底部叠加极克制的半透明暗/亮渐变托底，确保「巡航 / Cruise」「音爆 / Mach」字样在深浅双主题下对比度 `≥ 4.5:1`；
  3. **表情与亮暗联动**：
     - 选中侧：立绘瞬切至 `*_smile`，明度 `100%` + 饱和度 `100%` + 微外扩 `3px/dp` + 对应模式强调色描边；
     - 未选中侧：立绘切回 `*_normal`，压暗降饱和（如桌面 `filter: brightness(0.62) saturate(0.55)`，Android `ColorFilter` 柔和去饱和），悬停/按压时微亮反馈；
  4. **无障碍与兜底**：立绘加载失败时优雅回退到当前 `v0.24.0` 的线框纸飞机/激波锥图标；完整保留键盘导航与 `prefers-reduced-motion` / `disableAnimationsOf` 支持。
* **开源版权与资产声明**：
  * 在 `README.md`、`README.zh-CN.md` 及 `assets/modes/NOTICE.md` 明确写清：**AirDesk 源代码遵循 MIT 协议开源；初澜与哈基米角色形象及立绘资产版权归原作者/项目方保留，不随代码自动授予商业再分发授权**（也可在设置页保留「经典极简图标 / 角色立绘」轻量切换开关，兼顾极简党与二次元/个性党）。

### 1.3 开工前需你准备的事项
1. 提供 4 张基础图（初澜普通/笑脸像素图 + 哈基米普通/笑脸原图），我们统一裁切对齐锚点与压成最佳格式；
2. 确认立绘版权声明文案口径（是否直接随开源仓库存放并标注“立绘版权保留”）。

---

## 二、`v0.26.0`（P11）：巡航模式画质拔高（不显著涨流量，体验升一层）

> **定位**：兑现“回头单独优化省流引擎，且绝不牵扯音爆引擎”的架构红利——所有改动收口在 `engines/cruise/` 与客户端渲染管线插槽（`hooks.renderPipeline`）内。

### 2.1 客户端轻量 GPU 锐化着色器（零模型体积、几乎 0 延迟）
* **为什么不做重型 AI 超分（Real-ESRGAN / FlashVSR）**：大模型动辄几十上百 MB、吃满手机 GPU 发热掉电且增加 30–80ms 延迟；而 **AMD FidelityFX CAS（Contrast Adaptive Sharpening）** 级轻量锐化着色器代码仅几 KB、单帧耗时 `< 0.5ms`，对省流 720p/1080p 的模糊文字与 UI 边缘提锐效果立竿见影。
* **双端落地路径**：
  * **桌面 Viewer**：利用 `engines/cruise/` 预留的 `hooks.renderPipeline`，给 `<video>` 增加可选 **WebGL2 CAS 锐化画布模式**（默认开关可控：`关闭 / 标准锐化 / 文字增强`），零外部依赖；
  * **Android 端**：通过 Flutter `FragmentProgram` / 自定义 GLSL 锐化片元着色器（或低成本后处理开关）支持文字锐化，并兼容老旧机型自动回退原 `RTCVideoView` 渲染。

### 2.2 静帧清晰度增强（适配 Chromium WebRTC 真实接口）
* **关键技术校准**：标准 Chromium/Electron WebRTC 发送端**不暴露单帧手控 QP 参数**，因此“静帧高清补帧”采用可 100% 在 Electron 33 落地的真实机制：
  1. **静帧检测**：利用主机侧 `outbound-rtp` 的低运动/低码率变化特征 + 本地键鼠静止时长判定进入“阅读/看代码静帧态”；
  2. **清晰度聚焦策略**：进入静帧态后，保持 `contentHint = 'detail'`（绝不切 `'motion'`），将采集/发送帧率平滑收敛至 `8–12fps`，同时**不急于把目标码率砍到地板**——让相同码率预算集中分配给更少的静止帧，配合 `scaleResolutionDownBy` 优先回弹至 `1.0`（弱网下只要画面停下来阅读，分辨率立刻拉回清晰 1:1）；
  3. **零延迟唤醒**：一旦收到任意 `input-unreliable` / `ctrl-reliable` 键鼠事件或画面剧烈变化，`< 50ms` 内立即恢复常规巡航帧率与 ABR 节奏。

### 2.3 双端 HEVC / AV1 省流优先（同画质省 30–40% 流量）
* 复用 `v0.24.0` 已打通的 Kotlin `MediaCodecList` 真硬解探测与桌面端 `RTCRtpReceiver.getCapabilities` 探测能力：
  * 在巡航模式下新增「智能省流编码（自动优先 HEVC）」选项：仅当双端均确认具备**真硬编 + 真硬解**时才把 HEVC 排在 H.264 之前，实测同主观画质下可将 1080p 巡航码率再压低约 30%，弱网/蜂窝流量更省。

### 2.4 验收指标
* 巡航 2.5–6 Mbps 下阅读 IDE 代码与网页小字主观清晰度显著提升，开启 CAS 锐化后单帧渲染增量 `< 1ms`；
* 静止阅读 2 秒内分辨率优先恢复 1:1、动鼠无明显发粘；
* 音爆模式（`engines/mach/`）代码零改动、0 回归。

---

## 三、`v0.27.0`（P12）：全平台拓展（Android 平板大屏 + macOS 双模式闭环）

> **定位**：把 `v0.24.0–v0.26.0` 打磨成熟的双模式体验，完整铺开到平板与 macOS，不与底层原生编解码重写混在一个版本里互相拖慢。

### 3.1 Android 平板大屏深度适配
* **响应式双栏布局**：检测屏幕最短边 `shortestSide >= 600dp` 时，`HomeConnectPage` 与 `HomeSettingsPage` 自动切换为平板双栏视图（左侧设备簿/设置导航，右侧详情与放大版斜线大圆中枢），支持横竖屏无缝切换与多窗口分屏（Multi-Window）；
* **大屏生产力外设体验**：
  * 优化物理蓝牙/磁吸键盘组合键透传（含 `Alt+Tab`、`Ctrl/Cmd` 快捷键映射切换、方向键与 `Esc` 拦截）；
  * 优化触控板/外接鼠标在大屏上的比例与 `Pointer Capture` 边界体验，遥控抽屉改为大屏友好的侧边浮层而非铺满全屏；
* **平板音爆默认值**：平板屏幕更大且散热优于手机，音爆默认上限可适当放宽至 `40–60 Mbps`（仍受硬解能力与蜂窝/TURN 护栏约束）。

### 3.2 macOS（Apple Silicon）双模式完整适配
* **双模式采集与硬编验证**：针对 macOS `ScreenCaptureKit` / `desktopCapturer` 与 **Apple VideoToolbox（H.264 / HEVC 硬编）** 完成巡航/音爆实测调优，适配 ProMotion 120Hz 屏幕的 `displayFrequency` 刷新率探测与高帧采集；
* **macOS 快捷键与原生输入闭环**：验证 `mac-input-helper.swift` 在巡航/音爆 1 秒热切下的键鼠、Retina HiDPI 坐标映射与 `Cmd ↔ Ctrl` 跨平台映射开关；
* **视觉与窗口细节**：验证 macOS 浅色/深色系统标题栏融合、斜线大圆立绘在 Retina 2x 屏下的像素清晰度，以及 `.dmg` 打包验证。

---

## 四、`v0.28.0`（P13）：音爆二期底层升级（原生抓屏硬编 / WebCodecs 插槽）

> **定位**：利用 `v0.24.0` 提前抽好的 `StreamEngine` 标准插槽，**在不推倒重写 UI、信令、配对、输入、MCP 和双模式交互的前提下**，把 `engines/mach/` 的底层媒体管线从标准 WebRTC 升级到突破 4:2:0 与 `libwebrtc` 延迟下限的下一代引擎。

### 4.1 为什么要等到 `v0.28.0` 才动这一刀？
* `v0.24.0` 的路线 A+（满血 WebRTC）已经能满足 90% 局域网/Tailscale 高码高刷场景；
* 只有当真正追求 **真 YUV 4:4:4 无损文字色彩（零红蓝字彩边）** 与 **`< 10–15ms` 极限玻璃到玻璃延迟** 时，才值得引入原生抓屏与硬件编码模块。

### 4.2 核心架构（混合轻量插槽方案，而非重写第二个 Moonlight）
* **宿主侧（Windows 轻量原生采集硬编 Sidecar）**：
  * 复用 AirDesk 零内核驱动哲学：使用 Windows 官方 **WGC（Windows.Graphics.Capture） / DXGI Desktop Duplication** 零拷贝抓屏 → 直送 **NVENC / AMF / QSV**（支持 HEVC/AV1 4:4:4 与 10-bit profile，严格能力探测，不支持则自动回落 4:2:0 或一期 WebRTC 音爆引擎）；
  * 编码后的 NAL 分片通过低开销传输通道发送（复用已鉴权 P2P ICE / WebRTC Unordered DataChannel 或直连 UDP/QUIC），完全绕开 `libwebrtc` 会议级 GCC 拥塞控制与 I420 强转墙。
* **控制端解码渲染**：
  * **桌面 Viewer**：使用 Electron/Chromium 原生 **WebCodecs `VideoDecoder`** + `<canvas>` / WebGPU 零拷贝绘制；
  * **Android 端**：通过 Kotlin 原生 **`MediaCodec` + `SurfaceView`** 硬件低延迟解码渲染（按机型探测 4:4:4 / 10-bit 硬解能力，不支持时显式回落至 4:2:0 或一期音爆 WebRTC 管线）。
* **绝对底线**：一期 WebRTC 音爆管线作为永久稳定兜底保留；任何机器/网络不支持原生二期管线时，自动透明回退到一期音爆引擎，并在 HUD 明确标注当前走的是 `Mach Native (4:4:4)` 还是 `Mach WebRTC (4:2:0)`。

---

## 五、`v0.29.0+`（P14）：持续打磨、公网压测与国际化

* **中继与弱网稳定性压测**：针对 `airdesk-relay-server` 与本机托管中继做高并发连接、断网重连、对称型 NAT 与 `RELAY_MAX_BITRATE_KBPS` 长时间压力测试；
* **完整 EN / ZH 国际化**：将桌面端 `index.html` / `host.js` / `viewer.js` 与 Android 端全部文案（含巡航/音爆双模式文案与报错提示）收口至轻量双语字典，支持一键切换中英文；
* **持续线性演进**：后续按社区反馈与个人日常痛点继续沿 `v0.30.0`、`v0.31.0` 稳步迭代。

---

## 下一步建议

现在你可以先安心用几天刚刚更新好的三端 `v0.24.0`，边用边记下真实体感；等你把 **初澜（普通/笑脸）** 和 **哈基米（普通/笑脸）** 4 张立绘准备好，我们随时正式启动 **`v0.25.0`（统一 Keystore 签名 + 双角色斜线大圆立绘联动）** 的详细 Batch 执行方案！
