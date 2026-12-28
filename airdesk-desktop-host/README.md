# AirDesk Desktop (`airdesk-desktop-host` · v0.33.0)

AirDesk 的桌面主控与被控一体化客户端（Electron + Windows/macOS 原生输入 Helper + 内置本地信令 `47820` + 本机托管中继 + 本地 MCP Server + 移动端 Web PWA）。

## 核心特性

- **双角色一体化工作台（Neutral Obsidian / Clean Paper 双主题）**：同一套客户端同时支持「共享本机桌面（Host）」与「控制其他电脑（Viewer）」；内置 6 组全局快捷键（隐藏到系统托盘仍可用）：
  - `Ctrl / Cmd + Alt + S`：一键启动 / 停止屏幕串流与配对
  - `Ctrl / Cmd + Alt + M`：多显示器循环切换当前共享屏幕
  - `Ctrl / Cmd + Alt + L`：一键切换「允许操控 / 仅观看（只读）」
  - `Ctrl / Cmd + Alt + Y / N`：收到连接请求时快速批准 / 拒绝
  - `Ctrl / Cmd + Alt + Esc`：物理急停（立刻断权、撤隐私幕布并释放所有键鼠状态）
- **三种网络模式与内置托管中继**：
  - 启动即挂载本地 HTTP/WS/UDP 信令（`47820`）、局域网发现广播、局域网 HTTP 文件快传、二维码配对与 Web PWA 兜底页；
  - 主进程内置托管中继（`127.0.0.1:47821`，零外部 Node 依赖），配合内置 Tailscale Funnel（`8443`/`10000` 隔离端口，不碰 `443`）或反代对外暴露，支持图形化配置 Cloudflare Realtime TURN（凭据经 Electron `safeStorage` 加密落盘）与 `airdesk-relay://v1/` 分享口令。
- **低延迟 WebRTC 与桌面级操控**：
  - 优先协商 H.264/H.265 硬编、注入零缓冲 `playout-delay`、弱网 ABR 动态分辨率降采样 + JitterBuffer 自愈、串流期自动抑制 Windows 窗口过渡动画；
  - 无驱动物理分辨率切换（15 秒倒计时自动回滚防黑屏）、全屏系统键锁定、`Ctrl+Alt+Shift+0~9` 多屏热键、鼠标侧键 `x1`/`x2` 透传、纯内存 PNG 图片剪贴板、Windows 防窥隐私幕布（`WDA_EXCLUDEFROMCAPTURE`）、远程锁屏/真睡眠（`SetSuspendState`）与局域网唤醒（WoL）。
- **内置双向本地 MCP Server（桌面 `47830` + 手机 `47831`）**：支持无画面 `data_only` 模式与原地升轨开画面、仅监听 `127.0.0.1` 的 Streamable HTTP MCP 与 `airdesk-mcp-stdio.mjs` 转发器、E2EE WSS 降级通道；Host 侧同时提供与 `47830` 物理隔离的 `127.0.0.1:47831` 反向手机 MCP 服务（`airdesk-mobile`，16 项 `mobile_*` 工具），配套 `off` / `readonly` / `confirm` / `full` 四档权限、实时操作流水与一键熔断。
- **纵深安全与可选 SYSTEM 提权服务**：主进程权威裁决权限、7 天可信设备免密与无人值守密码；另提供可选安装的 Windows `NT AUTHORITY\SYSTEM` 后台输入服务（支持 UAC 弹窗、锁屏操作与 `Ctrl+Alt+Del` SAS），默认保持零管理员门槛。

## 本地运行与测试

```bash
npm install
npm run prebuild:win   # macOS 请执行 npm run prebuild:mac
npm test
npm start
```

## 打包独立安装包

```bash
# Windows（自动先运行 prebuild:win 编译原生 Helper，再产出 NSIS 安装包与便携 ZIP）
npm run build:win

# macOS（自动先运行 prebuild:mac 用 swiftc -O 编译原生 Helper，再产出对应架构 DMG）
npm run build:mac
```

## 系统权限与防火墙说明

- **Windows 防火墙（热点/局域网直连必看）**：手机个人热点常被 Windows 识别为「公用网络」。可通过界面上的「一键放行端口 47820」写入 TCP/UDP `47820` 入站放行规则。
- **Windows UIPI 权限边界**：默认以 `asInvoker` 普通用户权限运行；需要操作 UAC/管理员窗口、锁屏桌面或发送 `Ctrl+Alt+Del` 时，可在「设备与快捷键」页可选安装后台提权服务。
- **macOS 隐私授权**：首次运行需在「系统设置 → 隐私与安全性」授予 **屏幕录制** 与 **辅助功能** 权限。
- 更多架构与排查细节请见 [ROADMAP.md](ROADMAP.md) 与 [../docs/troubleshooting.md](../docs/troubleshooting.md)。
