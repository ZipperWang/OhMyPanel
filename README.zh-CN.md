# OhMyPanel 2.0

[下载最新版](https://github.com/ZipperWang/OhMyPanel/releases/latest) · [更新记录](CHANGELOG.md) · [English](README.md) · [反馈问题](https://github.com/ZipperWang/OhMyPanel/issues)

OhMyPanel 是一款开源的桌面 SSH 客户端。你可以在同一个窗口里切换服务器、开终端、改文件、看监控。只要能通过 SSH 登录，就可以开始使用，无需在服务器上安装面板或额外开放端口。

**2.0 新增了本机 Agent 接入。** Codex、Claude Code 和 Cursor 可以使用你保存的 SSH 连接。比如，让 Agent 在测试站部署应用，在生产站只看运行状态，备份机则完全不开放。

![OhMyPanel 服务器首页。三张卡片分别是商城生产站、测试站和备份机](.github/images/home-zh.jpg)

## 连接第一台服务器

从[发布页](https://github.com/ZipperWang/OhMyPanel/releases/latest)选择适合**你这台电脑**的安装包。

| 桌面系统 | 安装包 |
| --- | --- |
| Windows 10 / 11 x64 | EXE 或 MSI |
| macOS | Apple 芯片选 aarch64 DMG，Intel 选 x64 DMG |
| Linux x64 | AppImage、DEB 或 RPM |

1. 打开 **新建连接**，填写地址、端口和用户名，选密码或 SSH 密钥。给连接起个名字，再写一句用途，比如给 `shop-stage` 填上「商城测试站」。
2. 首次连接时，通过服务器控制台等独立渠道核对 SSH 主机指纹。Linux 上使用密码登录成功后，OhMyPanel 会尝试配置托管密钥。
3. 点击卡片上的 **终端** 或 **文件**。下次忘了主机名，按 `Ctrl+F` 搜「测试站」也能找到它。

## 让 Agent 查一次磁盘余量

> 用 OhMyPanel 找到商城测试站，告诉我每个分区还剩多少空间。只查询，不修改。

要让 Agent 完成这件事，只需开放一台服务器的三项信息。第一次使用时，所有连接都对 Agent 隐藏。

1. 确认测试站已保存登录凭据。打开首页右上角的 **Agent**，选择 **独立配置**。
2. 选中 `shop-stage`，把权限设为 **仅查看**。在「可见信息」中只勾选「名称」「用途描述」和「硬件配置」，点击 **保存**。磁盘容量包含在硬件配置里。
3. 返回 Agent 设置，在 Codex、Claude Code 或 Cursor 旁点击 **一键配置**，重启对应客户端。其他支持本地 MCP 的客户端可以使用 **复制 MCP 配置**。
4. 在客户端里发送上面那句话。OhMyPanel 负责 SSH 登录，你不用把密码或私钥贴进对话。

<details>
<summary>查看测试站的权限设置示例</summary>

![测试站处于仅查看模式，只勾选名称、用途描述和硬件配置](.github/images/agent-zh.jpg)

</details>

### 想让 Agent 做更多事？

- 要让 Agent **重启容器**，选「自定义」，开放 Docker 容器信息和 Docker 操作。需要你在场时，可以勾选「操作前确认」或设置授权到期时间。
- 要让 Agent **记录部署过程**，把服务目录、启动方式和注意事项写进 Markdown 运维说明。允许 Agent 查看和修改运维说明后，它就能在部署完成后追加记录，另一个获授权的客户端也能读到。请勿在说明中填写密码或令牌。
- 要让 Agent **运行任意命令**，可选「完整控制」。这会授予 SSH 账户的全部权限。即使隐藏了某些信息，Shell 仍可能读到远端数据。

> **注意**　授权按服务器生效。同一系统用户下能启动 OhMyPanel 的本机进程共享这套权限。「全部开放」允许无需逐次确认就操作所有纳入范围的服务器，以及新增、修改和删除连接。可单独选择是否包含未来新增的连接。

切回「独立配置」会恢复各台服务器原来的设置。启用 MCP 后，点击窗口的 × 会收至系统托盘。**要停止 Agent 访问，请选择「全部关闭」**。退出桌面程序不会撤销授权，已经启动的远程任务也可能继续运行。

<details>
<summary>MCP 工具、历史记录和凭据</summary>

客户端按需启动 `ohmypanel --mcp`，通过标准输入输出调用 20 个工具。先用 `list_servers` 查找已授权的连接，再用 `get_server` 查看可用操作。更改连接、追加说明或删除时，传入最新的 `revision`，防止覆盖其他人的修改。

操作记录最多保留 5,000 条。启用历史记录后，可还原名称、用途、标签和运维说明。修改登录目标会清除原有凭据。通过 MCP 删除连接时，本机会删除已保存的凭据和当前托管私钥，远端公钥需要单独撤销。

</details>

## 日常使用

| 你想做的事 | 在哪里操作 |
| --- | --- |
| 一边看日志，一边改配置 | 同一台服务器按 `Ctrl+Shift+T` 再开一个会话。用 `Ctrl+Tab` 切换，用 `Ctrl+Shift+F` 搜索终端输出 |
| 找到其他服务器 | 按 `Ctrl+Shift+K` 搜索名称、用途、用户名或地址。回到首页不会关闭已打开的会话 |
| 修改远端文件 | 在「文件」里按 `Ctrl+L` 输入路径，直接编辑文本或拖入文件上传 |
| 排查资源占用 | 在「监控」里查看 CPU、内存、磁盘、网络和进程，沿曲线查看历史采样 |

Ubuntu 和 Debian 还支持管理 Docker、Nginx 站点、证书、PHP、MySQL/MariaDB、Redis、软件包和防火墙。连接 Windows OpenSSH 主机后，可以按盘符浏览文件、查看端口、管理 Windows 服务和使用 SSH 隧道。

## 从源码运行

安装 [Node.js 24](https://nodejs.org/)、[Rust 1.94 或更高版本](https://www.rust-lang.org/tools/install) 和 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)，然后在仓库根目录运行以下命令。

```bash
npm ci
npm run tauri dev
```

<details>
<summary>测试和打包</summary>

```bash
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets
npm run tauri build -- --no-bundle
```

安装 [uv](https://docs.astral.sh/uv/) 后，以下命令会额外启动临时 SSH/SFTP 服务，执行本机回环测试。

```bash
uv run --isolated --with asyncssh==2.24.2 cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets -- --include-ignored
```

发布页的 `SHA256SUMS` 可用于核对下载文件。应用内更新会验证安装包签名。

</details>

OhMyPanel 是 [LeePanel](https://github.com/gna1280072/LeePanel) 的独立分支，保留原始版权声明，采用 [MIT 许可证](LICENSE)。
