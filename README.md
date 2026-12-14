# OhMyPanel 2.0

[Download](https://github.com/ZipperWang/OhMyPanel/releases/latest) · [Release notes](CHANGELOG.md) · [简体中文](README.zh-CN.md) · [Report an issue](https://github.com/ZipperWang/OhMyPanel/issues)

OhMyPanel is an open-source desktop SSH client. Open a terminal, edit a remote file and watch resource usage in the same window. If you already have SSH access, you can get started without installing a control panel or opening another port on the server.

**New in 2.0** — Codex, Claude Code and Cursor can use your saved connections through a local MCP server. You can let an agent deploy to staging, give it read-only access to production metrics and keep your backup server private.

![OhMyPanel home screen with separate connections for production, staging and backups](.github/images/home-en.jpg)

## Connect to your first server

Choose a [download](https://github.com/ZipperWang/OhMyPanel/releases/latest) for the computer running OhMyPanel.

| Desktop | Package |
| --- | --- |
| Windows 10 or 11, x64 | EXE or MSI |
| macOS | aarch64 DMG for Apple silicon, x64 DMG for Intel |
| Linux, x64 | AppImage, DEB or RPM |

1. Select **New Connection**. Enter the host, port and username, then choose a password or SSH key. Give the connection a name and a purpose. For example, name it `shop-stage` and enter “Storefront · Staging” as the purpose.
2. On first connection, verify the SSH host fingerprint through an independent channel such as the server console. After a successful password login on Linux, OhMyPanel attempts to set up an app-managed SSH key.
3. Select **Terminal** or **Files** on the server card. If you forget the hostname later, press `Ctrl+F` and search for “staging”.

## Ask an agent to check disk space

> Use OhMyPanel to find the staging server for the storefront. How much free space is left on each partition? Don't change anything.

Agent access is off by default. For this request, you can share just three fields on one server.

1. Make sure the staging connection has saved credentials. Open **Agent** at the top right of the home screen and choose **Per server**.
2. Select `shop-stage` and choose **View only**. Under **Visible information**, select only **Name**, **Purpose** and **Hardware**. Disk capacity is included in Hardware. Click **Save**.
3. Go back to Agent settings, select **Configure** next to Codex, Claude Code or Cursor, then restart that client. For other local MCP clients, select **Copy MCP configuration**.
4. Send the prompt above. OhMyPanel handles SSH authentication, so you can keep passwords and private keys out of the conversation.

<details>
<summary>See the permissions used in this example</summary>

![Staging connection with only Name, Purpose and Hardware selected](.github/images/agent-en.jpg)

</details>

### Give an agent more responsibility

- **Restart a container.** Choose Custom and enable Docker under both visible information and remote actions. You can require confirmation or set an expiry time.
- **Keep deployment notes.** Store paths, startup commands and maintenance details in Markdown. Allow an agent to read and edit the notes so it can append a deployment record for the next authorized client. Keep passwords and tokens out of the notes.
- **Run shell commands.** Full control gives the agent the privileges of the SSH account. Shell commands may reveal remote information that you hid from the connection summary.

> **Permissions apply per server.** Local processes that can start OhMyPanel under the same OS user share these permissions. Global **Full access** allows SSH operations on every included server and lets agents add, edit and delete connections without individual prompts. You can choose whether to include future connections.

Switching back to **Per server** restores the individual settings. With MCP enabled, closing the window sends OhMyPanel to the system tray. **Choose Disable all to stop agent access.** Quitting the desktop app keeps the saved permissions. Remote tasks already in progress may continue.

<details>
<summary>MCP tools, history and credentials</summary>

Clients launch `ohmypanel --mcp` on demand and call 20 tools over standard input and output. Use `list_servers` to discover authorized connections and `get_server` to inspect available actions. Supply the current `revision` when updating a connection, appending notes or deleting it to avoid overwriting a concurrent change.

The activity log keeps up to 5,000 entries. When history is enabled, you can restore a previous name, purpose, tags and notes. Changing the SSH destination clears the previous credentials. Deleting a connection through MCP removes its saved credentials and current managed private key from this computer. Revoke the public key on the server separately.

</details>

## Everyday tasks

| Task | How |
| --- | --- |
| Watch a log while editing a configuration file | Press `Ctrl+Shift+T` for a second session on the same host. Switch with `Ctrl+Tab` and search terminal output with `Ctrl+Shift+F` |
| Find another server | Press `Ctrl+Shift+K` and search by name, purpose, username or address. Open sessions stay active when you return home |
| Edit a remote file | In Files, press `Ctrl+L` to enter a path. Edit text in place or drag in a file to upload it |
| Investigate resource usage | Open Monitor for CPU, memory, disk, network and process data. Move along a chart to inspect past samples |

On Ubuntu and Debian, you can also manage Docker, Nginx sites, certificates, PHP, MySQL/MariaDB, Redis, packages and firewall rules. On Windows OpenSSH hosts, you can browse drives, inspect ports, control Windows services and use SSH tunnels.

## Run from source

Install [Node.js 24](https://nodejs.org/), [Rust 1.94 or later](https://www.rust-lang.org/tools/install) and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). Run these commands from the repository root.

```bash
npm ci
npm run tauri dev
```

<details>
<summary>Test and build</summary>

```bash
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets
npm run tauri build -- --no-bundle
```

With [uv](https://docs.astral.sh/uv/) installed, the following command also runs the loopback tests against a temporary local SSH/SFTP server.

```bash
uv run --isolated --with asyncssh==2.24.2 cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets -- --include-ignored
```

Each release includes `SHA256SUMS` for manual verification. The in-app updater verifies package signatures.

</details>

OhMyPanel is an independent fork of [LeePanel](https://github.com/gna1280072/LeePanel). It retains the original copyright notice under the [MIT license](LICENSE).
