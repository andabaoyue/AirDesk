# 常见问题排查指南 (Troubleshooting)

## 1. 局域网 / 手机热点扫不到电脑或连接超时

**原因 1：Windows 防火墙拦截「公用网络」**
- 手机开启个人热点后，Windows 通常会把该 Wi-Fi 网络识别为「公用网络（Public Network）」。
- **解决**：在 AirDesk 桌面端点击「一键放行端口 47820」（授予管理员 UAC 一次即可写入入站规则），或手动在 Windows Defender 防火墙放行 TCP 与 UDP `47820`（覆盖公用/专用网络）。

**原因 2：手机或电脑开启了代理工具（TUN 模式）**
- 代理工具的虚拟网段（如 `198.18.0.0/15` / `172.19.x.x`）会干扰局域网候选探测。
- AirDesk 已默认拦截已知代理 TUN 网卡，但如果代理开启了全局接管且与热点网关冲突，建议将局域网私有网段（`192.168.0.0/16`、`172.20.10.0/24` 等）设为直连绕过。

**原因 3：企业 Wi-Fi 开启了 AP 隔离（Client Isolation）**
- 公共或公司 Wi-Fi 往往禁止终端间直连。可改用**手机个人热点**，或连接 **USB 数据线 + 开启 USB 网络共享 / 点击桌面端「USB 直连」**。

**原因 4：Tailscale / 内网地址被系统代理劫持（表现为「无法连接到目标电脑信令端口」）**
- 若你同时开着 Clash / Mihomo / V2Ray 一类代理工具，且用 **Tailscale（`100.64.0.0/10`）** 或其它 `100.x` 内网地址连远端机器，「控制其他电脑」会提示无法连接信令端口，但用浏览器或 curl 访问同一地址却是通的。
- **判断依据**：抓到的响应是代理生成的 `502`，响应头里带 `proxy-connection: keep-alive`；而同一个地址由其它程序（如 Node）直连返回 `200`。区别在于 Chromium 会遵循 Windows 系统代理，其它程序不一定。
- **根因**：Windows 系统代理的绕过列表（`ProxyOverride`）默认只含 `localhost;127.*;10.*;172.16-31.*;192.168.*`，**不含 `100.*`**。于是 `100.x` 被当作公网交给代理，代理连不到内网地址，回 502。只把 TUN 的 `route-exclude-address` 加上 `100.64.0.0/10` 并不够——那管的是 TUN 的路由，管不到 Chromium 走系统代理这件事，两者要分别配置。
- **解决（二选一）**：
  1. **改代理客户端**（推荐，一次配置长期有效）：在 Clash Verge / Mihomo 里把 `100.64.0.0/10` 同时加进「系统代理绕过列表」和 TUN 的 `route-exclude-address`，保存后开关一次 TUN 生效。改完可在命令提示符执行 `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyOverride` 确认列表里出现了 `100.*`。
  2. **临时验证**：在代理客户端里把系统代理旁路临时补上 `100.*`，确认能连上后，再按方案 1 固化。
- **不建议**：在 AirDesk 里硬写代理绕过逻辑。这是用户网络环境问题，应用侧改 `session.setProxy` 实测既覆盖不了 TUN，又会让以后排查的人误以为这里已经处理过。

---

## 2. 弹窗（如任务管理器 / 管理员终端 / UAC 窗口）无法点击

- **原因**：Windows 的 UIPI 安全机制禁止普通用户权限进程向高完整性（管理员）进程或 Secure Desktop 注入输入。
- **解决**：
  1. 在 AirDesk 桌面端切换到「设备与快捷键」页，点击 **「安装后台提权服务（SYSTEM）」**（仅首次需管理员授权，之后开机自启并在独立 Session 下以 `NT AUTHORITY\SYSTEM` 运行，通过带随机密钥校验的受限命名管道接管输入，并支持发送 `Ctrl+Alt+Del` SAS）。
  2. 注意：**在 UAC 弹窗或系统锁屏期间，受 Windows 系统桌面隔离限制，Electron `desktopCapturer` 屏幕采集可能会短暂暂停或黑屏**，这是系统底层限制，待切回默认桌面后自动恢复。

---

## 3. 画面延迟高、掉帧或解码显示软编/软解

请在 Android 端悬浮抽屉打开 **「调试 HUD」** 观察两行遥测：

1. **查看 PC 端是「硬编」还是「软编 (OpenH264)」**：
   - 若核显/旧驱动被 Chromium 拦截或处于软编，可在桌面端先保持默认 `30 fps` 与 `自动硬编探测 (auto)`；
   - 若电脑为独显且确认支持 HEVC 硬编、手机端支持 HEVC 硬解，可在两端偏好中尝试切换 `H.265 / HEVC`。
2. **查看 Android 端 `缓冲` 与 `解码` 耗时**：
   - 正常硬解单帧通常 `< 12ms`。若 `缓冲` 持续偏高，优先检查是否误走了公网中继或 Wi-Fi 信号弱，可切换为「流畅 900p」或使用 5GHz 热点 / USB 有线链路。
3. **Android 端 10 分钟后后台断连**：
   - 请在手机系统设置中对 AirDesk 关闭省电限制（允许后台高耗电 / 自启动，或使用应用内「忽略电池优化」引导）。

---

## 4. 无显示器电脑黑屏（提示无法采集）

AirDesk **不采用虚拟显示器驱动（VDD）**，依赖系统当前活跃的物理或显卡输出显示器。如用于无头（Headless）主机，建议插一枚几元钱的 HDMI/DP 显卡欺骗器（Dummy Plug）。

---

## 5. 「控制其他电脑」连不上时，如何判断卡在哪一层

界面停在「正在连接…」或报「无法连接到目标电脑信令端口」时，先分清是三件事中的哪一件，否则容易往错方向查：

1. **网络通不通** —— 在命令行执行 `Test-NetConnection <目标IP> -Port 47820`。不通就是防火墙、网段或对端没启动。
2. **是不是被代理劫持** —— 若上一步通，但 AirDesk 里连不上，看代理客户端是否在接管该网段（见第 1 节原因 4）。典型特征是：其它程序能连、AirDesk 不能。
3. **鉴权过没过** —— 网络和代理都没问题，界面仍停在「正在连接」，通常是密码或配对码这一环。此时切换「6 位配对码」方式排除密码问题。

**关于日志**：台式机在 `%APPDATA%\airdesk-desktop-host\main-freeze-diag.log` 会记录主线程卡顿；`/api/health` 是只读端点，可直接用浏览器打开查看版本、活跃会话与编码器状态，不会影响正在连接的会话。你也可以在桌面端「设备与快捷键」页点击 **「导出脱敏诊断包」**，一键生成已清除密钥、Token 与公网 IPv6 后缀的 JSON 诊断包用于反馈问题。

---

## 6. Clash Verge 写入系统代理绕过列表报 `0x80070057`（CIDR 格式不兼容）

- **现象**：在 Clash Verge / Mihomo 中把 `100.64.0.0/10` 加入「系统代理绕过列表（System Proxy Bypass）」时，Windows 底层 `InternetSetOption` 报错 `0x80070057`（参数错误），导致系统代理设置失败或回滚。
- **原因**：Windows WinINet 的 `ProxyOverride` 注册表项**不支持 CIDR 斜杠写法（`/10`）**，仅支持通配符（如 `100.*`）；而 TUN 模式的 `route-exclude-address` 则要求 CIDR 写法（`100.64.0.0/10`）。
- **解决**：
  1. 在 **系统代理绕过列表（Bypass）** 中填 `100.*`（不要写 `/10`）；
  2. 在 **TUN 配置的 `route-exclude-address`** 中保留 `100.64.0.0/10`；
  3. 保存并开关一次 TUN 后，执行 `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyOverride` 确认包含 `100.*`。

---

## 7. 本机托管中继 + Tailscale Funnel 端口隔离（不误伤 443）

- **现象**：本机 443 端口已通过 Tailscale Funnel/Serve 托管了其他 Web 服务，担心开启 AirDesk 本机托管中继会覆盖或清空原有 443 路由。
- **机制与建议**：
  1. AirDesk 本机托管中继固定监听 `127.0.0.1:47821`（独立于局域网信令 `47820`），Tailscale Funnel 仅推荐使用 **`8443` 或 `10000`** 端口映射；
  2. 点击「检测 Tailscale 端口」时，AirDesk 会自动识别已被占用的端口（含 `443`）并推荐空闲端口；
  3. 停用 Funnel 时，代码会先二次核验目标端口仍指向 `127.0.0.1:<managedPort>` 才关闭该单端口，绝不执行 `tailscale funnel reset`，不会影响现有 `443` 服务。

---

## 8. 跨运营商 / 对称 NAT（Symmetric NAT）黑屏或 ICE 长期 Checking

- **现象**：公网中继信令已连上、配对已通过，但双方处于 4G/5G 蜂窝网络、校园网或严格企业防火墙（对称 NAT）下，WebRTC P2P 打洞失败导致画面一直「正在建立媒体通道」或黑屏。
- **原因**：仅靠 STUN 无法穿透双端对称 NAT，必须依赖 **TURN 中继转发**。
- **解决**：
  1. 在托管中继（或自建 `airdesk-relay-server`）配置 **Cloudflare Realtime Calls TURN**（填入 `TURN Key ID` 与 `API Token`，桌面端会通过系统密钥库加密保存）；
  2. 点击中继地址旁的「测试连通」，确认返回中包含 `hasTurn: true` 且 `/api/ice` 能正常下发 `turn:`/`turns:` 候选；
  3. 如临时无 TURN 可用，且仅需远程 AI 工具操作，可先使用已开启的 E2EE WSS 回退通道或切换为 Tailscale 组网直连。
