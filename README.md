# OhMyPanel

<p align="center"><img src="public/app-icon.png" alt="OhMyPanel Logo" width="128" height="128"></p>

<p align="center">
  <a href="https://github.com/ZipperWang/OhMyPanel/stargazers"><img src="https://img.shields.io/github/stars/ZipperWang/OhMyPanel?style=flat-square" alt="Stars"></a>
  <a href="https://github.com/ZipperWang/OhMyPanel/releases"><img src="https://img.shields.io/github/v/release/ZipperWang/OhMyPanel?style=flat-square" alt="Release"></a>
  <a href="https://github.com/ZipperWang/OhMyPanel/releases"><img src="https://img.shields.io/github/downloads/ZipperWang/OhMyPanel/total?style=flat-square" alt="Downloads"></a>
  <a href="https://github.com/ZipperWang/OhMyPanel/blob/main/LICENSE"><img src="https://img.shields.io/github/license/ZipperWang/OhMyPanel?style=flat-square" alt="License"></a>
  <a href="https://linux.do"><img src="https://img.shields.io/badge/Linux%20DO-Community-30363D?style=flat-square&logo=linux" alt="Linux DO"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Tauri-2.x-FFC131?style=flat-square&logo=tauri" alt="Tauri">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react" alt="React">
  <img src="https://img.shields.io/badge/TypeScript-6.0-3178C6?style=flat-square&logo=typescript" alt="TypeScript">
  <img src="https://img.shields.io/badge/Rust-stable-DEA584?style=flat-square&logo=rust" alt="Rust">
  <img src="https://img.shields.io/badge/Vite-8-646CFF?style=flat-square&logo=vite" alt="Vite">
  <img src="https://img.shields.io/badge/Server-Ubuntu%20%7C%20Debian-E95420?style=flat-square&logo=ubuntu" alt="Server">
</p>

[中文文档](README.zh-CN.md) | [ Download](https://github.com/ZipperWang/OhMyPanel/releases)

OhMyPanel is an open-source desktop client for Linux and Windows OpenSSH servers. It uses SSH and SFTP with your account's permissions. The client needs no separate panel service or management port. Operations such as installing software, changing a firewall or managing services affect the remote system.

## Quick start

1. Choose the installer for your desktop from the [latest release](https://github.com/ZipperWang/OhMyPanel/releases/latest).
2. Add a connection with the host, port, username and authentication method. Verify the SSH host fingerprint through an independent channel on first use. After a successful password login on Linux, the client attempts to provision an app-managed SSH key for that account.
3. Choose Terminal or Files on a server card to open that workspace directly, or click Connect to return to the last panel you used. Each session keeps its own panel, terminal output and upload queue.

| Desktop platform | Installers |
|---|---|
| Windows 10 / 11 x64 | EXE or MSI |
| macOS Intel / Apple Silicon | x64 or aarch64 DMG |
| Linux x64 | AppImage, DEB or RPM |

The `SHA256SUMS` file lists the SHA-256 checksums for each release. The updater verifies packages using the public key bundled with the app. See the [changelog](CHANGELOG.md).

## Working with sessions

| Action | Control |
|---|---|
| Return to saved servers | Click the server icon at the left of the tab bar. Open sessions stay in the background |
| Find a server | Star a server to pin it, or select Connected. Press `Ctrl+F` to search by name, username or address, then use the up and down arrows and Enter |
| Search terminal output | Click the magnifying glass in the tab bar or press `Ctrl+Shift+F` |
| Browse remote files | Click a folder in the path to return to it. Press `Ctrl+L` to edit the path or `Ctrl+F` to filter the current folder. In list view, click the name, size or modified time column to sort |
| Inspect past samples | In Monitor, hover over the chart or focus it and use the arrow keys to inspect time and usage |
| Open another terminal on the same server | Click `＋` or press `Ctrl+Shift+T` |
| Switch sessions | `Ctrl+Tab`, `Ctrl+Shift+Tab` or `Ctrl+PageUp / PageDown` |
| Find sessions by name, username or host | `Ctrl+Shift+K`, then arrow keys and Enter |
| Rename a tab | Double-click or right-click the tab. Enter applies the name, Esc cancels, and a blank name restores the default |
| Go directly to a shell | Click the terminal icon on a tab displaying another panel |
| Close the current terminal | `Ctrl+Shift+W` or middle-click its tab. The previously used session becomes active |

## 📥 Download

| Platform | Download |
|----------|----------|
| Windows  | [Download for Windows](https://github.com/ZipperWang/OhMyPanel/releases) |
| macOS    | [Download for macOS](https://github.com/ZipperWang/OhMyPanel/releases) |
| Linux    | [Download for Linux](https://github.com/ZipperWang/OhMyPanel/releases) |

<p align="center">
  <a href="https://github.com/ZipperWang/OhMyPanel/releases">
    <img src="https://img.shields.io/badge/Download-Latest%20Version-2da44e?style=for-the-badge&logo=github" alt="Download Latest">
  </a>
</p>

## 🖥️ Supported Servers

- **Ubuntu / Debian** support Linux management features including LNMP, package repositories, firewall rules and BBR.
- **Windows OpenSSH** supports the SSH terminal and tunnels, SFTP file management across drive letters, system and process metrics, GPU monitoring and listening ports. The Windows services panel lets you search services, inspect startup types, and start, stop or restart a service. Tested on Windows 11 Pro with Windows PowerShell 5.1.

##  Preview

<p align="center">
  <img src="public/img/01.png" alt="Preview 1" width="800">
</p>

<p align="center">
  <img src="public/img/02.png" alt="Preview 2" width="800">
</p>

<p align="center">
  <img src="public/img/03.png" alt="Preview 3" width="800">
</p>

## ⚡ Features

### 🔌 Connection & Terminal
- 🔑 SSH password / key authentication with credential storage
- ️ Full-featured xterm.js terminal with clipboard, web links, and search
-  Auto-reconnect on connection loss
- 🖥️ Multi-server quick switch — one-click switching in sidebar with independent session states
-  Multi-server concurrent management — each session operates independently without blocking others

###  File Management
- 🌐 Remote file browser with drag-and-drop upload/download
-  Chunked upload for large files with progress tracking
- ️ Compress / extract archives (zip, tar.gz)
- 🔐 File permission management (chmod)
- 📋 Batch file operations (copy, move, delete, rename)
- ⭐ Favorites for quick access
-  Directory caching for faster navigation

### 🏗️ LNMP Stack Management
-  One-click Nginx, MySQL/MariaDB, PHP-FPM installation with version selection
- ️ Service start / stop / restart / reload controls
-  Real-time status monitoring
- 🔀 PHP multi-version management and switching

### 🌐 Site Management
- 🏠 Nginx virtual host creation and configuration
- 🔒 Let's Encrypt SSL certificate management
- 🔁 Reverse proxy setup with WebSocket support
- ️ Hotlink protection configuration
-  PHP version switching per site
- 📝 Rewrite rules management
- ️ Site enable / disable / delete

### ️ Database Management
- 📊 MySQL/MariaDB database CRUD operations
- 👥 User permission management (localhost / any host / specific IP)
-  Database backup and restore (zip format)
-  SQL file import from editor or backup
-  Root password management
- 📝 Database remarks for team documentation

### ⚡ Redis Management
- 🔍 Key browsing with SCAN-based pagination
-  Key CRUD operations with TTL support
- 🗂️ Multi-database (DB0–DB15) switching
- 🧹 Database flush with confirmation
-  Backup and restore

### 🐳 Docker Management
- 🔄 Container lifecycle management (start, stop, restart, remove)
- 📦 Image management (pull, remove, run)
- 📋 Container logs viewer
- 🔗 Docker mirror source configuration
-  One-click Docker installation with multiple mirror options

### 🖧 System & Network
- 📊 Real-time CPU, memory, disk, and network monitoring
- 📋 Process list with resource usage
- ️ Firewall rule management (ufw / firewalld / iptables)
- 🚀 BBR TCP congestion control
- 🖥️ System information dashboard
- ⏱️ Server uptime tracking

### 📦 Software Repository
-  Package manager integration (apt)
- 🔗 Custom software source management
- 🔄 Software install / uninstall / update
- 🔍 Available PHP version browsing

### ⚙️ Server Settings
-  SSH authentication mode (password / key) management
-  SSH key generation (RSA, Ed25519, ECDSA) and deployment
- 🔄 Server reboot (normal / force)
- 🗂️ File cache management

### 🌍 Internationalization
- 🌐 English, Simplified and Traditional Chinese, Japanese, Korean, German, French, Portuguese, Russian and Arabic
- 💾 Language preference persisted locally
-  In-app language switcher

## ️ Tech Stack

| Layer | Technology |
|-------|-----------|
| Desktop Framework | Tauri 2.x |
| Frontend | React 19 + TypeScript |
| Build Tool | Vite 8 |
| Terminal | xterm.js 6 |
| SSH Client | russh (Rust) |
| SFTP | russh-sftp (Rust) |
| Storage | SQLite (rusqlite) |
| i18n | react-i18next |

## 🚀 Development

### 📋 Prerequisites
- [Node.js](https://nodejs.org/) (CI uses Node.js 24)
- [Rust](https://www.rust-lang.org/tools/install) 1.94+
- System dependencies required by [Tauri](https://v2.tauri.app/start/prerequisites/)

### 🏃 Setup

```bash
# Install dependencies
npm ci

# Start development server
npm run tauri dev

# Build for production
npm run tauri build
```

### Local checks

```bash
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets
```

GitHub CI also runs an isolated SSH/SFTP server on loopback with Python 3.12 and AsyncSSH. To include the same tests locally, install [uv](https://docs.astral.sh/uv/) and run the following command.

```bash
uv run --isolated --with asyncssh==2.24.2 cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets -- --include-ignored
```

##  License

OhMyPanel is an independent fork of [LeePanel](https://github.com/gna1280072/LeePanel). The original copyright and permission notice are preserved in accordance with the MIT License.

MIT License. See [LICENSE](LICENSE) for details.
