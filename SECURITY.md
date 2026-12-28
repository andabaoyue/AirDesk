# Security Policy & Architecture Boundaries

## 安全模型概览

AirDesk 遵循**默认只读、按需授权、零云端留存画面**的安全原则：

1. **端到端加密传输**：音视频流与输入控制数据全部走 WebRTC（DTLS-SRTP + SCTP DataChannel）端到端加密；自建中继 `airdesk-relay-server` 仅转发信令握手报文，不解密、不存储屏幕画面或键鼠事件。
2. **默认只读与主进程权威状态**：任何客户端连接均需经过桌面端人工批准（或匹配 7 天有效期的 `sessionToken`）；即使开启远程操控，权限状态也严格由 Electron 主进程（`electron/main.cjs`）独立裁决，急停快捷键（`Ctrl/Cmd + Alt + Esc`）与物理鼠标接管可立即吊销远端控制权并强制释放所有已按下的键鼠状态。
3. **防爆破与访问隔离**：
   - 本地与公网配对房间均带 30 分钟配对码有效期与按 IP 限流防爆破（公网中继单房间连续 5 次鉴权失败自动轮换 6 位码；局域网端通过独立按 IP 限流桶防爆破，避免同网段任意设备错码 DoS 刷掉主机当前配对码）；
   - `airdesk-relay-server` 支持 `RELAY_ACCESS_KEY` 建房门禁与 `/api/ice` 鉴权头（`X-AirDesk-Access-Key`）；`TRUST_PROXY` 默认关闭以防止伪造 `X-Forwarded-For` 绕过限流；
   - 局域网文件快传接口（`/api/lan-files/*`）仅允许已授权头凭证访问，不开启全局 `CORS: *`，并强制路径安全清洗、并发上限与字节完整性校验。
4. **Windows 可选 SYSTEM 提权服务边界**：
   - 默认以普通用户权限（`asInvoker`）运行；
   - 可选安装的后台服务（`AirDeskElevatedInput`）在独立命名管道 `\\.\pipe\AirDeskElevatedInput` 上启用 `PipeOptionFirstInstance`、拒绝网络访问、校验客户端进程属于当前活跃 Console Session，并校验由管理员安装时写入且仅 SYSTEM 与 Administrators 可读的 `C:\ProgramData\AirDesk\pipe.secret`。
5. **双向 AI 远控与反向手机 MCP 安全边界（`v0.33.0`）**：
   - **物理双端口隔离**：电脑端反向手机 MCP（`airdesk-mobile`）独立监听 `127.0.0.1:47831`（与 Viewer 正向桌面 MCP `47830` 物理隔离），仅接受回环 `Host`、拒绝任意 `Origin` 头，并使用独立 256-bit Bearer Token（`timingSafeEqual` 校验）与请求级 JSON Schema 校验；
   - **手机端默认关闭与临时会话硬锁**：Android 端默认 `off`，`ephemeral` 临时协助会话强制锁死 `off` 且拒绝持久化修改；`confirm` 模式下所有写入与界面交互工具均需手机用户 25 秒内显式批准，且审批槽持有至原生动作执行完成，防止并发审批竞态；`full` 模式默认 30 分钟自动降级回 `confirm`；
   - **沙盒与敏感窗口防护**：文件读写严格限制在 `Download/AirDesk` canonicalPath 内并拦截路径穿越与逃逸软链；`mobile_open_url` 仅放行 `http`/`https`；无障碍读/截屏/点击/输入/按键前遍历所有可见交互窗口（`getWindows()`），拦截密码管理器、TOTP 认证器、系统权限/安装器、高敏设置页与 AirDesk 自身界面，并对 `FLAG_SECURE` 画面返回 `ERR_SECURE_SURFACE`。

## 已知能力边界

- **UAC / 安全桌面（Secure Desktop）**：未安装可选 SYSTEM 服务时，Electron 非管理员模式无法向 Windows UAC 提示框、任务管理器或锁屏界面注入输入；Electron `desktopCapturer` 在 Secure Desktop 切换期间按操作系统机制可能出现短暂黑屏或采集中断。
- **Android 敏感窗口防护边界**：内置黑名单覆盖主流密码管理器、认证器、系统权限/安装器与高敏设置页，但无法穷举所有地区性银行/支付或自定义 OEM 应用包名；如在手机上操作高敏金融页面，请优先保持 `confirm` 审批模式或随时点击悬浮「熔断」按钮暂停 AI 操控。
- **不引入虚拟显示器驱动（VDD）**：本项目不携带或安装内核级虚拟显示器驱动。

## 上报安全漏洞

如果你发现了安全漏洞（例如权限绕过、路径穿越、任意代码执行、信令越权等），请**不要**在公开 Issue 中直接披露可利用细节：

1. 可优先通过 GitHub Repository 的 **Security -> Advisories -> Report a vulnerability** 提交私密报告；
2. 若仓库暂未开启 Private Vulnerability Reporting，可先在 Issue 标题注明 `[SECURITY]` 请求私密联系方式（切勿在公开正文附上 PoC 或私钥）。

我们会在确认复现后尽快评估修复并同步发布安全更新。
