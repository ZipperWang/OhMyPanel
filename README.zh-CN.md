# OhMyPanel

<p align="center"><img src="public/app-icon.png" alt="OhMyPanel Logo" width="128" height="128"></p>

<p align="center">
  <a href="https://github.com/ZipperWang/OhMyPanel/stargazers"><img src="https://img.shields.io/github/stars/ZipperWang/OhMyPanel?style=flat-square" alt="Stars"></a>
  <a href="https://github.com/ZipperWang/OhMyPanel/releases"><img src="https://img.shields.io/github/v/release/ZipperWang/OhMyPanel?style=flat-square" alt="Release"></a>
  <a href="https://github.com/ZipperWang/OhMyPanel/releases"><img src="https://img.shields.io/github/downloads/ZipperWang/OhMyPanel/total?style=flat-square" alt="Downloads"></a>
  <a href="https://github.com/ZipperWang/OhMyPanel/blob/main/LICENSE"><img src="https://img.shields.io/github/license/ZipperWang/OhMyPanel?style=flat-square" alt="License"></a>
  <a href="https://linux.do"><img src="https://img.shields.io/badge/Linux%20DO-%E7%A4%BE%E5%8C%BA-30363D?style=flat-square&logo=linux" alt="Linux DO"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Tauri-2.x-FFC131?style=flat-square&logo=tauri" alt="Tauri">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react" alt="React">
  <img src="https://img.shields.io/badge/TypeScript-6.0-3178C6?style=flat-square&logo=typescript" alt="TypeScript">
  <img src="https://img.shields.io/badge/Rust-stable-DEA584?style=flat-square&logo=rust" alt="Rust">
  <img src="https://img.shields.io/badge/Vite-8-646CFF?style=flat-square&logo=vite" alt="Vite">
  <img src="https://img.shields.io/badge/Server-Ubuntu%20%7C%20Debian-E95420?style=flat-square&logo=ubuntu" alt="Server">
</p>

[English](README.md) | [📥 下载软件](https://github.com/ZipperWang/OhMyPanel/releases)

OhMyPanel 是一款开源桌面客户端，用 SSH 和 SFTP 管理 Linux 及 Windows OpenSSH 服务器。无需额外部署面板服务或开放面板端口。管理操作使用登录账户的权限，防火墙、软件安装和服务控制等操作会修改远端配置。

## 快速开始

1. 从[最新发布](https://github.com/ZipperWang/OhMyPanel/releases/latest)下载对应平台的安装包。
2. 新建连接并填写主机、端口、用户名和认证方式。首次连接时请通过独立渠道核对 SSH 主机指纹。Linux 密码登录成功后，客户端会尝试为该账户配置应用管理的 SSH 密钥。
3. 在服务器卡片上选择「终端」或「文件」直接进入工作区，也可以点击「连接」回到上次使用的页面。每个标签独立保留所在页面、终端内容和上传队列。

| 桌面平台 | 发布的安装包 |
|---|---|
| Windows 10 / 11 x64 | EXE 或 MSI |
| macOS Intel / Apple Silicon | 对应 x64 或 aarch64 的 DMG |
| Linux x64 | AppImage、DEB 或 RPM |

每个版本的 `SHA256SUMS` 列出安装包的 SHA-256 校验值。自动更新包使用应用内置公钥验证签名。详见[版本说明](CHANGELOG.md)。

## 多会话操作

| 操作 | 方式 |
|---|---|
| 返回服务器列表 | 点击标签栏最左侧的服务器图标。已打开的会话会留在后台 |
| 快速找到常用服务器 | 点击星标置顶，或切换到「已连接」。在首页按 `Ctrl+F`，输入名称、用户名或地址，用上下键选择并回车打开 |
| 搜索终端输出 | 点击标签栏的放大镜，或按 `Ctrl+Shift+F` |
| 浏览远程文件 | 点击路径中的目录直接返回该层。按 `Ctrl+L` 编辑路径，按 `Ctrl+F` 筛选当前目录。切换到列表视图后，点击名称、大小或修改时间排序 |
| 查看历史采样 | 在监控页将鼠标移到曲线上，或聚焦图表后用左右键查看采样时间和用量 |
| 同一服务器再开一个终端 | 点击标签旁的 `＋` 或按 `Ctrl+Shift+T` |
| 切换会话 | `Ctrl+Tab`、`Ctrl+Shift+Tab` 或 `Ctrl+PageUp / PageDown` |
| 按名称、用户名或地址搜索 | `Ctrl+Shift+K`，用方向键选择，回车打开 |
| 改标签名 | 双击或右键标签，回车确认，Esc 取消。清空名称可恢复默认名 |
| 直接回到终端 | 点击非终端标签右侧的终端图标 |
| 关闭当前终端 | `Ctrl+Shift+W` 或鼠标中键点击标签。关闭后返回上次使用的会话 |

## 📥 下载软件

| 平台 | 下载 |
|------|------|
| Windows | [下载 Windows 版](https://github.com/ZipperWang/OhMyPanel/releases) |
| macOS | [下载 macOS 版](https://github.com/ZipperWang/OhMyPanel/releases) |
| Linux | [下载 Linux 版](https://github.com/ZipperWang/OhMyPanel/releases) |

<p align="center">
  <a href="https://github.com/ZipperWang/OhMyPanel/releases">
    <img src="https://img.shields.io/badge/下载-最新版本-2da44e?style=for-the-badge&logo=github" alt="下载最新版">
  </a>
</p>

## 🖥️ 支持的服务器

- **Ubuntu / Debian** 支持 LNMP、软件仓库、防火墙及 BBR 等 Linux 管理功能。
- **Windows OpenSSH** 支持 SSH 终端与隧道、按盘符浏览的 SFTP 文件管理、系统与进程监控、显卡监控和端口查询。Windows 服务面板可搜索服务、查看启动类型，以及启动、停止和重启服务。已在 Windows 11 专业版、Windows PowerShell 5.1 上验证。

##  界面预览

<p align="center">
  <img src="public/img/01.png" alt="Preview 1" width="800">
</p>

<p align="center">
  <img src="public/img/02.png" alt="Preview 2" width="800">
</p>

<p align="center">
  <img src="public/img/03.png" alt="Preview 3" width="800">
</p>

## ⚡ 功能特性

### 🔌 连接与终端
- 🔑 SSH 密码 / 密钥认证，支持凭证存储
- ️ 基于 xterm.js 的全功能终端，支持剪贴板、超链接和搜索
-  断线自动重连
- 🖥️ 多服务器快速切换管理 — 侧边栏一键切换，会话状态独立保持
-  多服务器并发管理 — 每个会话独立运行，互不阻塞

###  文件管理
- 🌐 远程文件浏览器，支持拖拽上传/下载
-  大文件分块上传，带进度跟踪
- 🗜️ 压缩包管理（zip、tar.gz）
- 🔐 文件权限管理（chmod）
- 📋 批量文件操作（复制、移动、删除、重命名）
- ⭐ 收藏夹快速访问
-  目录缓存加速浏览

### 🏗️ LNMP 环境管理
-  一键安装 Nginx、MySQL/MariaDB、PHP-FPM，支持版本选择
- ️ 服务启动 / 停止 / 重启 / 重载控制
- 📊 实时状态监控
- 🔀 PHP 多版本管理与切换

### 🌐 站点管理
- 🏠 Nginx 虚拟主机创建与配置
- 🔒 Let's Encrypt SSL 证书管理
- 🔁 反向代理配置（支持 WebSocket）
- ️ 防盗链保护配置
-  站点级 PHP 版本切换
- 📝 Rewrite 规则管理
- ️ 站点启用 / 禁用 / 删除

### 🗄️ 数据库管理
- 📊 MySQL/MariaDB 数据库增删改查
- 👥 用户权限管理（localhost / 任意主机 / 指定 IP）
- 💾 数据库备份与恢复（zip 格式）
- 📥 SQL 文件导入（编辑器或备份文件）
- 🔑 root 密码管理
- 📝 数据库备注（团队文档协作）

### ⚡ Redis 管理
- 🔍 基于 SCAN 的 Key 浏览与分页
-  Key 增删改查，支持 TTL
- 🗂️ 多数据库（DB0–DB15）切换
- 🧹 数据库清空确认
-  备份与恢复

### 🐳 Docker 管理
- 🔄 容器生命周期管理（启动、停止、重启、删除）
- 📦 镜像管理（拉取、删除、运行）
- 📋 容器日志查看器
- 🔗 Docker 镜像源配置
- 🚀 一键安装 Docker，支持多种镜像源

### 🖧 系统与网络
- 📊 CPU、内存、磁盘、网络实时监控
- 📋 进程列表与资源占用
- 🛡️ 防火墙规则管理（ufw / firewalld / iptables）
- 🚀 BBR TCP 拥塞控制
- 🖥️ 系统信息仪表盘
- ⏱️ 服务器运行时间追踪

### 📦 软件仓库
- 📦 包管理器集成（apt）
- 🔗 自定义软件源管理
- 🔄 软件安装 / 卸载 / 更新
- 🔍 可用 PHP 版本浏览

### ⚙️ 服务器设置
-  SSH 认证模式（密码 / 密钥）管理
- 🔐 SSH 密钥生成（RSA、Ed25519、ECDSA）与部署
- 🔄 服务器重启（正常 / 强制）
- 🗂️ 文件缓存管理

### 🌍 多语言支持
- 🌐 简体中文、繁体中文、英文、日文、韩文、德文、法文、葡萄牙文、俄文和阿拉伯文
- 💾 语言偏好本地持久化
- 🔄 应用内语言切换器

## ️ 技术栈

| 层级 | 技术 |
|------|------|
| 桌面框架 | Tauri 2.x |
| 前端 | React 19 + TypeScript |
| 构建工具 | Vite 8 |
| 终端 | xterm.js 6 |
| SSH 客户端 | russh (Rust) |
| SFTP | russh-sftp (Rust) |
| 存储 | SQLite (rusqlite) |
| 国际化 | react-i18next |

## 🚀 开发

### 📋 环境要求
- [Node.js](https://nodejs.org/)（CI 使用 Node.js 24）
- [Rust](https://www.rust-lang.org/tools/install) 1.94+
- [Tauri](https://v2.tauri.app/start/prerequisites/) 所需的系统依赖

### 🏃 启动

```bash
# 安装依赖
npm ci

# 启动开发服务
npm run tauri dev

# 生产环境构建
npm run tauri build
```

### 本地检查

```bash
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets
```

GitHub CI 还会用 Python 3.12 和 AsyncSSH 在回环地址启动临时 SSH/SFTP 服务。安装 [uv](https://docs.astral.sh/uv/) 后可运行同一组测试。

```bash
uv run --isolated --with asyncssh==2.24.2 cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets -- --include-ignored
```

##  许可证

OhMyPanel 是 [LeePanel](https://github.com/gna1280072/LeePanel) 的独立 fork，并依照 MIT 许可证保留原始版权与许可声明。

MIT 许可证。详见 [LICENSE](LICENSE) 文件。
