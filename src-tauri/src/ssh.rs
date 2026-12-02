use std::collections::HashMap;
use std::io::Cursor;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use russh::client::{self, Handler};
use russh::client::AuthResult;
use russh::keys::{PrivateKey, PrivateKeyWithHashAlg, PublicKey, PublicKeyBase64};
use russh::MethodKind;
use russh::ChannelMsg;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, Mutex};

use crate::tunnel::TunnelManager;
use crate::windows;

// ===== SSH Response Cache =====

/// ponytail：SSH 响应的内存缓存，避免重复往返请求。
/// 静态数据缓存贯穿连接生命周期，半静态数据使用较短的 TTL。
/// ponytail：std::sync::Mutex；HashMap 操作立即完成，无需异步锁
pub struct SshCache {
    entries: std::sync::Mutex<HashMap<(String, String), (String, tokio::time::Instant)>>,
}

impl SshCache {
    pub fn new() -> Self {
        Self { entries: std::sync::Mutex::new(HashMap::new()) }
    }

    pub fn get(&self, session_id: &str, key: &str, ttl_secs: u64) -> Option<String> {
        let entries = self.entries.lock().unwrap();
        if let Some((val, at)) = entries.get(&(session_id.to_string(), key.to_string())) {
            if ttl_secs == 0 || at.elapsed().as_secs() < ttl_secs {
                return Some(val.clone());
            }
        }
        None
    }

    pub fn put(&self, session_id: &str, key: &str, value: String) {
        let mut entries = self.entries.lock().unwrap();
        entries.insert(
            (session_id.to_string(), key.to_string()),
            (value, tokio::time::Instant::now()),
        );
    }

    pub fn invalidate(&self, session_id: &str, keys: &[&str]) {
        let mut entries = self.entries.lock().unwrap();
        for key in keys {
            entries.remove(&(session_id.to_string(), key.to_string()));
        }
    }

    pub fn clear_session(&self, session_id: &str) {
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|(sid, _), _| sid != session_id);
    }
}

/// 解析 curl -# 进度条输出，提取百分比
fn parse_curl_progress(line: &str) -> Option<f64> {
    // curl -# 输出类似 "### 45.2%" 或 "#=#=# 100%" 的行
    // 查找百分比模式
    if let Some(idx) = line.rfind('%') {
        let before = line[..idx].trim_end_matches(|c: char| !c.is_ascii_digit() && c != '.');
        if let Ok(pct) = before.parse::<f64>() {
            return Some(pct);
        }
    }
    None
}

/// 服务器转发给我们的连接（远程转发，ssh -R）。
/// 通过 forwarded_reg 通道交给匹配的远程隧道。
pub struct ForwardedTcpip {
    pub channel: russh::Channel<russh::client::Msg>,
}

pub struct SshHandler {
    /// 远程转发注册表：服务器监听端口 -> 隧道接收器。
    /// 服务器在 server_channel_open_forwarded_tcpip 中提供端口。
    pub forwarded_reg: Arc<std::sync::Mutex<HashMap<u32, mpsc::UnboundedSender<ForwardedTcpip>>>>,
    expected_host_key: Option<PublicKey>,
    host_key_check: Arc<std::sync::Mutex<HostKeyCheckState>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PresentedHostKey {
    algorithm: String,
    fingerprint: String,
    key_base64: String,
}

#[derive(Default)]
struct HostKeyCheckState {
    presented: Option<PresentedHostKey>,
    accepted: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostKeyVerificationError {
    kind: &'static str,
    host: String,
    port: u16,
    algorithm: String,
    fingerprint: String,
    key_base64: String,
    expected_fingerprint: Option<String>,
}

impl Handler for SshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKey,
    ) -> Result<bool, Self::Error> {
        let accepted = self
            .expected_host_key
            .as_ref()
            .is_some_and(|expected| expected == server_public_key);
        let mut state = self.host_key_check.lock().unwrap();
        state.presented = Some(PresentedHostKey {
            algorithm: server_public_key.algorithm().as_str().to_string(),
            fingerprint: server_public_key.fingerprint(Default::default()).to_string(),
            key_base64: server_public_key.public_key_base64(),
        });
        state.accepted = accepted;
        Ok(accepted)
    }

    /// 远程转发：服务器为新的入站连接打开通道。
    /// 将其路由到为该端口注册的隧道；如果没有则丢弃。
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<russh::client::Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::client::ChannelOpenHandle,
        _session: &mut russh::client::Session,
    ) -> Result<(), Self::Error> {
        let target = self
            .forwarded_reg
            .lock()
            .unwrap()
            .get(&connected_port)
            .cloned();
        if let Some(tx) = target {
            reply.accept().await;
            let _ = tx.send(ForwardedTcpip { channel });
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct ConnectInfo {
    pub connection_id: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub host_key: PublicKey,
    pub cols: u32,
    pub rows: u32,
}

struct ChannelOpen {
    reply: tokio::sync::oneshot::Sender<russh::Channel<client::Msg>>,
}

#[derive(Clone)]
pub struct SshSession {
    pub shell: RemoteShell,
    pub handle: Arc<Mutex<client::Handle<SshHandler>>>,
    pub input_tx: mpsc::Sender<Vec<u8>>,
    pub resize_tx: mpsc::Sender<(u32, u32)>,
    pub channel_open_tx: mpsc::Sender<ChannelOpen>,
    pub connect_info: ConnectInfo,
    pub sftp_cache: Arc<tokio::sync::Mutex<Option<(Arc<russh_sftp::client::SftpSession>, tokio::time::Instant)>>>,
    pub forwarded_reg: Arc<std::sync::Mutex<HashMap<u32, mpsc::UnboundedSender<ForwardedTcpip>>>>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RemoteShell {
    Posix,
    Cmd,
    PowerShell,
}

/// 控制活动文件传输的暂停或停止（保存到本地）。
pub struct TransferControl {
    pub paused: AtomicBool,
    pub stopped: AtomicBool,
}

fn host_key_verification_error(
    host: &str,
    port: u16,
    expected: Option<&PublicKey>,
    check: &Arc<std::sync::Mutex<HostKeyCheckState>>,
) -> Option<String> {
    let state = check.lock().ok()?;
    if state.accepted {
        return None;
    }
    let presented = state.presented.as_ref()?;
    let error = HostKeyVerificationError {
        kind: if expected.is_some() { "changed" } else { "unknown" },
        host: host.to_string(),
        port,
        algorithm: presented.algorithm.clone(),
        fingerprint: presented.fingerprint.clone(),
        key_base64: presented.key_base64.clone(),
        expected_fingerprint: expected
            .map(|key| key.fingerprint(Default::default()).to_string()),
    };
    let serialized = serde_json::to_string(&error).ok()?;
    Some(format!("HOST_KEY_VERIFICATION:{}", serialized))
}

pub(crate) fn load_secret_key_protected(path: &str) -> Result<PrivateKey, String> {
    const MAX_PRIVATE_KEY_BYTES: usize = 1024 * 1024;

    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("Failed to open key: {}", e))?;
    use std::io::Read;
    let mut secret = Vec::new();
    file.by_ref()
        .take((MAX_PRIVATE_KEY_BYTES + 1) as u64)
        .read_to_end(&mut secret)
        .map_err(|e| format!("Failed to read key: {}", e))?;
    if secret.len() > MAX_PRIVATE_KEY_BYTES {
        return Err("Private key file exceeds the 1 MiB limit".to_string());
    }
    let secret_text = std::str::from_utf8(secret.as_ref())
        .map_err(|e| format!("Private key is not valid UTF-8: {}", e))?;
    russh::keys::decode_secret_key(secret_text, None)
        .map_err(|e| format!("Failed to decode key: {}", e))
}

async fn authenticate_handle(
    sh: &mut client::Handle<SshHandler>,
    username: &str,
    password: Option<&str>,
    key_path: Option<&str>,
) -> Result<(), String> {
    if let Some(kp) = key_path {
        let key = load_secret_key_protected(kp)?;
        let key_auth = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            sh.authenticate_publickey(
                username,
                PrivateKeyWithHashAlg::new(Arc::new(key), None),
            ),
        )
        .await
        .map_err(|_| "Key authentication timed out".to_string())?
        .map_err(|e| format!("Key auth error: {}", e))?;

        match key_auth {
            AuthResult::Success => Ok(()),
            AuthResult::Failure {
                partial_success: true,
                remaining_methods,
            } if remaining_methods.contains(&MethodKind::Password) => {
                let pw = password.ok_or_else(|| {
                    "Server accepted the key but requires a password as an additional authentication factor".to_string()
                })?;
                let password_auth = tokio::time::timeout(
                    std::time::Duration::from_secs(15),
                    sh.authenticate_password(username, pw.to_owned()),
                )
                .await
                .map_err(|_| "Password authentication timed out".to_string())?
                .map_err(|e| format!("Password auth error: {}", e))?;
                if password_auth.success() {
                    Ok(())
                } else {
                    Err("Key + password authentication failed".to_string())
                }
            }
            AuthResult::Failure { partial_success: true, .. } => Err(
                "Server accepted the key but requires an unsupported additional authentication method".to_string(),
            ),
            AuthResult::Failure { partial_success: false, .. } => {
                Err("Key auth failed: server rejected the key".to_string())
            }
        }
    } else if let Some(pw) = password {
        let password_auth = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            sh.authenticate_password(username, pw.to_owned()),
        )
        .await
        .map_err(|_| "Password authentication timed out".to_string())?
        .map_err(|e| format!("Password auth error: {}", e))?;
        if password_auth.success() {
            Ok(())
        } else {
            Err("Password auth failed: incorrect password".to_string())
        }
    } else {
        Err("No authentication method provided".to_string())
    }
}

pub struct SshManager {
    sessions: std::sync::RwLock<HashMap<String, SshSession>>,
    pub app_handle: Option<AppHandle>,
    pub cache: Arc<SshCache>,
    pub transfer_ctrl: std::sync::Mutex<Option<Arc<TransferControl>>>,
}

impl SshManager {
    pub fn new() -> Self {
        Self {
            sessions: std::sync::RwLock::new(HashMap::new()),
            app_handle: None,
            cache: Arc::new(SshCache::new()),
            transfer_ctrl: std::sync::Mutex::new(None),
        }
    }

    /// Establish a separate, host-key-pinned connection and authenticate with
    /// the supplied credentials. No shell or session is retained. This is used
    /// before committing credential or sshd policy changes that could otherwise
    /// lock the user out.
    pub async fn verify_credentials(
        host: &str,
        port: u16,
        username: &str,
        password: Option<&str>,
        key_path: Option<&str>,
        trusted_host_key: &PublicKey,
    ) -> Result<(), String> {
        let host_key_check = Arc::new(std::sync::Mutex::new(HostKeyCheckState::default()));
        let handler = SshHandler {
            forwarded_reg: Arc::new(std::sync::Mutex::new(HashMap::new())),
            expected_host_key: Some(trusted_host_key.clone()),
            host_key_check: host_key_check.clone(),
        };
        let mut config = client::Config::default();
        config.inactivity_timeout = Some(std::time::Duration::from_secs(20));
        let addr = format!("{}:{}", host, port);
        let mut handle = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            client::connect(Arc::new(config), &addr, handler),
        )
        .await
        .map_err(|_| format!("Credential verification timed out for {}:{}", host, port))?
        .map_err(|error| {
            host_key_verification_error(
                host,
                port,
                Some(trusted_host_key),
                &host_key_check,
            )
            .unwrap_or_else(|| format!("Credential verification connection failed: {}", error))
        })?;

        let result = authenticate_handle(&mut handle, username, password, key_path).await;
        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "Credential verification complete", "en")
            .await;
        result
    }

    pub async fn connect(
        &self,
        session_id: String,
        host: String,
        port: u16,
        username: String,
        connection_id: Option<String>,
        password: Option<String>,
        key_path: Option<String>,
        host_key: PublicKey,
        app_handle: AppHandle,
        cols: u32,
        rows: u32,
    ) -> Result<(), String> {
        let session = Self::do_connect(
            session_id.clone(),
            host,
            port,
            username,
            connection_id,
            password,
            key_path,
            Some(host_key),
            app_handle.clone(),
            cols,
            rows,
        )
        .await?;
        self.sessions.write().unwrap().insert(session_id, session);
        Ok(())
    }

    pub fn insert_session(&self, session_id: String, session: SshSession, _app_handle: AppHandle) {
        self.sessions.write().unwrap().insert(session_id, session);
    }

    // ponytail：同步提取会话；使用 std RwLock，无需 await
    pub fn get_session(&self, session_id: &str) -> Result<SshSession, String> {
        self.sessions.read().unwrap()
            .get(session_id)
            .cloned()
            .ok_or_else(|| "Session not found".to_string())
    }

    pub fn get_host(&self, session_id: &str) -> Option<String> {
        self.sessions.read().unwrap()
            .get(session_id)
            .map(|s| s.connect_info.host.clone())
    }

    pub fn remove_session(&self, session_id: &str) -> Option<SshSession> {
        self.sessions.write().unwrap().remove(session_id)
    }

    // 网络操作；无需锁
    pub async fn do_connect(
        session_id: String,
        host: String,
        port: u16,
        username: String,
        connection_id: Option<String>,
        password: Option<String>,
        key_path: Option<String>,
        trusted_host_key: Option<PublicKey>,
        app_handle: AppHandle,
        cols: u32,
        rows: u32,
    ) -> Result<SshSession, String> {
        let host_key_check = Arc::new(std::sync::Mutex::new(HostKeyCheckState::default()));
        let handler = SshHandler {
            forwarded_reg: Arc::new(std::sync::Mutex::new(HashMap::new())),
            expected_host_key: trusted_host_key.clone(),
            host_key_check: host_key_check.clone(),
        };
        let forwarded_reg = handler.forwarded_reg.clone();
        let mut ssh_config = client::Config::default();
        // 通过 keepalive 和不活动超时检测失效连接
        ssh_config.keepalive_interval = Some(std::time::Duration::from_secs(10));
        ssh_config.keepalive_max = 3;
        ssh_config.inactivity_timeout = Some(std::time::Duration::from_secs(60));
        let config = Arc::new(ssh_config);
        let addr_str = format!("{}:{}", host, port);
        // ponytail：TCP+SSH 握手超时 15 秒，防止无法访问服务器时无限等待
        let mut sh = match tokio::time::timeout(
            std::time::Duration::from_secs(15),
            client::connect(config, &addr_str, handler),
        )
        .await
        {
            Err(_) => return Err(format!("Connection timeout: {}:{} unreachable", host, port)),
            Ok(Ok(handle)) => handle,
            Ok(Err(error)) => {
                if let Some(verification_error) = host_key_verification_error(
                    &host,
                    port,
                    trusted_host_key.as_ref(),
                    &host_key_check,
                ) {
                    return Err(verification_error);
                }
                return Err(format!("Connection failed: {}", error));
            }
        };
        let trusted_host_key = trusted_host_key
            .ok_or_else(|| "SSH host key was not trusted".to_string())?;

        // Never fall back to password after a rejected key. Password is sent
        // only when the server explicitly reports that the key was accepted as
        // the first factor and requests password as the next factor.
        authenticate_handle(
            &mut sh,
            &username,
            password.as_deref(),
            key_path.as_deref(),
        )
        .await?;

        let mut channel = sh
            .channel_open_session()
            .await
            .map_err(|e| format!("Failed to open session: {}", e))?;
        channel
            .request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])
            .await
            .map_err(|e| format!("PTY request failed: {}", e))?;
        channel
            .request_shell(true)
            .await
            .map_err(|e| format!("Shell request failed: {}", e))?;

        let (input_tx, mut input_rx) = mpsc::channel::<Vec<u8>>(256);
        let (resize_tx, mut resize_rx) = mpsc::channel::<(u32, u32)>(32);
        let (channel_open_tx, handle_rx) = mpsc::channel::<ChannelOpen>(8);

        let handle = Arc::new(Mutex::new(sh));
        let handle_for_task = handle.clone();

        let sid = session_id.clone();
        let ah = app_handle.clone();

        // 后台任务：持有 shell 通道并处理通道打开请求
        tokio::spawn(async move {
            let mut handle_rx: Option<mpsc::Receiver<ChannelOpen>> = Some(handle_rx);

            loop {
                tokio::select! {
                    msg = channel.wait() => {
                        match msg {
                            Some(ChannelMsg::Data { data }) => {
                                let text = String::from_utf8_lossy(&data).to_string();
                                let _ = ah.emit(
                                    "ssh-output",
                                    serde_json::json!({ "sessionId": sid, "data": text }),
                                );
                            }
                            Some(ChannelMsg::Close) | Some(ChannelMsg::Eof) | None => {
                                let _ = ah.emit("ssh-disconnected", serde_json::json!({
                                    "sessionId": sid,
                                    "reason": "Connection lost",
                                }));
                                // 关闭此会话的所有隧道
                                if let Some(tm) = ah.try_state::<Arc<tokio::sync::Mutex<TunnelManager>>>() {
                                    tm.lock().await.close_session_tunnels(&sid).await;
                                }
                                break;
                            }
                            _ => {}
                        }
                    }
                    Some(data) = input_rx.recv() => {
                        if channel.data(&mut Cursor::new(&data)).await.is_err() {
                            let _ = ah.emit("ssh-disconnected", serde_json::json!({
                                "sessionId": sid,
                                "reason": "Send failed",
                            }));
                            if let Some(tm) = ah.try_state::<Arc<tokio::sync::Mutex<TunnelManager>>>() {
                                tm.lock().await.close_session_tunnels(&sid).await;
                            }
                            break;
                        }
                    }
                    Some((cols, rows)) = resize_rx.recv() => {
                        let _ = channel.window_change(cols, rows, 0, 0).await;
                    }
                    Some(req) = async {
                        handle_rx.as_mut()?.recv().await
                    } => {
                        let h = handle_for_task.lock().await;
                        if let Ok(ch) = h.channel_open_session().await {
                            let _ = req.reply.send(ch);
                        }
                    }
                }
            }
        });

        let connect_info = ConnectInfo {
            connection_id,
            host: host.clone(),
            port,
            username: username.clone(),
            password: password.clone(),
            key_path: key_path.clone(),
            host_key: trusted_host_key,
            cols,
            rows,
        };

        let mut session = SshSession {
            shell: RemoteShell::Posix,
            handle,
            input_tx,
            resize_tx,
            channel_open_tx,
            connect_info,
            sftp_cache: Arc::new(tokio::sync::Mutex::new(None)),
            forwarded_reg,
        };
        if let Ok((output, _, 0)) = session_exec_with_output(&session, "echo %OS% $env:OS", 5).await {
            let words: Vec<_> = output.split_whitespace().collect();
            if words.ends_with(&["Windows_NT", "$env:OS"]) {
                session.shell = RemoteShell::Cmd;
            } else if words.ends_with(&["%OS%", "Windows_NT"]) {
                session.shell = RemoteShell::PowerShell;
            }
        }
        Ok(session)
    }

    pub async fn input(&self, session_id: &str, data: &[u8]) -> Result<(), String> {
        let session = self.get_session(session_id)?;
        session
            .input_tx
            .send(data.to_vec())
            .await
            .map_err(|_| "Failed to send input".to_string())
    }

    pub async fn resize(&self, session_id: &str, cols: u32, rows: u32) -> Result<(), String> {
        let session = self.get_session(session_id)?;
        session
            .resize_tx
            .send((cols, rows))
            .await
            .map_err(|_| "Failed to send resize".to_string())
    }

    pub async fn get_cwd(&self, session_id: &str) -> Result<String, String> {
        let session = self.get_session(session_id)?;
        session_open_sftp(&session).await?.canonicalize(".").await.map_err(|e| e.to_string())
    }

    pub async fn open_channel(&self, session_id: &str) -> Result<russh::Channel<client::Msg>, String> {
        let session = self.get_session(session_id)?;
        session_open_channel(&session).await
    }

    pub async fn exec_with_output(
        &self,
        session_id: &str,
        cmd: &str,
        timeout_secs: u64,
    ) -> Result<(String, String, i32), String> {
        let session = self.get_session(session_id)?;
        session_exec_with_output(&session, cmd, timeout_secs).await
    }

    async fn open_sftp(&self, session_id: &str) -> Result<Arc<russh_sftp::client::SftpSession>, String> {
        let session = self.get_session(session_id)?;
        session_open_sftp(&session).await
    }

    /// ponytail：使缓存的 SFTP 会话失效，以便下一次 open_sftp 创建新会话
    pub fn sftp_reset(&self, session_id: &str) {
        if let Ok(session) = self.get_session(session_id) {
            if let Ok(mut cache) = session.sftp_cache.try_lock() {
                *cache = None;
            }
        }
    }

    pub async fn list_dir(&self, session_id: &str, path: &str) -> Result<String, String> {
        let sftp = self.open_sftp(session_id).await?;
        let entries = sftp.read_dir(path).await
            .map_err(|e| format!("Failed to read directory: {}", e))?;
        let mut files: Vec<serde_json::Value> = Vec::new();
        for entry in entries {
            let meta = entry.metadata();
            files.push(serde_json::json!({
                "name": entry.file_name(),
                "isDir": meta.is_dir(),
                "isSymlink": meta.is_symlink(),
                "size": meta.len(),
                "permissions": format!("{}", meta.permissions()),
                "mtime": meta.mtime.unwrap_or(0),
                "owner": meta.user.as_deref().unwrap_or(""),
            }));
        }
        // 不要关闭 SFTP 会话；通过缓存保持连接以便复用
        serde_json::to_string(&files).map_err(|e| format!("JSON error: {}", e))
    }

    /// 检查路径是否存在并返回其类型（文件/目录）
    pub async fn stat_file(&self, session_id: &str, path: &str) -> Result<serde_json::Value, String> {
        let sftp = self.open_sftp(session_id).await?;
        let meta = sftp.metadata(path).await
            .map_err(|e| format!("Path does not exist: {}", e))?;
        let is_dir = meta.is_dir();
        let is_symlink = meta.is_symlink();
        // 如果既不是目录也不是符号链接，则为文件
        let is_file = !is_dir && !is_symlink;
        Ok(serde_json::json!({
            "exists": true,
            "isDir": is_dir,
            "isFile": is_file,
            "isSymlink": is_symlink,
            "size": meta.len(),
        }))
    }

    pub async fn read_file(&self, session_id: &str, path: &str) -> Result<String, String> {
        let sftp = self.open_sftp(session_id).await?;
        use tokio::io::AsyncReadExt;
        let mut file = sftp.open(path).await
            .map_err(|e| format!("Failed to open file: {}", e))?;
        let mut content = Vec::new();
        file.read_to_end(&mut content).await
            .map_err(|e| format!("Failed to read file: {}", e))?;
        // 不要关闭 SFTP 会话；通过缓存保持连接以便复用
        if content.len() > 1024 * 1024 {
            Ok(String::from_utf8_lossy(&content[..1024 * 1024]).to_string())
        } else {
            Ok(String::from_utf8_lossy(&content).to_string())
        }
    }

    pub async fn write_file(&self, session_id: &str, path: &str, content: &str) -> Result<(), String> {
        let sftp = self.open_sftp(session_id).await?;
        use tokio::io::AsyncWriteExt;
        let mut file = sftp.create(path).await
            .map_err(|e| format!("Failed to create file: {}", e))?;
        file.write_all(content.as_bytes()).await
            .map_err(|e| format!("Failed to write file: {}", e))?;
        file.shutdown().await
            .map_err(|e| format!("Failed to flush file: {}", e))?;
        // 不要关闭 SFTP 会话；通过缓存保持连接以便复用
        Ok(())
    }

    pub async fn delete_file(&self, session_id: &str, path: &str, is_dir: bool) -> Result<String, String> {
        let cmd = if is_dir {
            format!("rm -rfv '{}'", path.replace('\'', "'\\''"))
        } else {
            format!("rm -fv '{}'", path.replace('\'', "'\\''"))
        };
        let (stdout, stderr, _) = self.exec_with_output(session_id, &cmd, 60).await?;
        Ok(format!("{}{}", stdout, stderr))
    }

    /// 批量删除多个文件或目录，只需执行一条命令
    pub async fn delete_files_batch(
        &self,
        session_id: &str,
        paths: &[String],
        is_dir: bool,
    ) -> Result<String, String> {
        if paths.is_empty() {
            return Ok(String::new());
        }

        // 构建 rm 命令：rm -rfv 'file1' 'file2' 'file3' ...
        let escaped_paths: Vec<String> = paths
            .iter()
            .map(|p| format!("'{}'", p.replace('\'', "'\\''")))
            .collect();

        let cmd = if is_dir {
            format!("rm -rfv {}", escaped_paths.join(" "))
        } else {
            format!("rm -fv {}", escaped_paths.join(" "))
        };

        let (stdout, stderr, _) = self.exec_with_output(session_id, &cmd, 60).await?;
        Ok(format!("{}{}", stdout, stderr))
    }

    pub async fn create_dir(&self, session_id: &str, path: &str) -> Result<(), String> {
        let sftp = self.open_sftp(session_id).await?;
        sftp.create_dir(path).await
            .map_err(|e| format!("Failed to create directory: {}", e))?;
        // 不要关闭 SFTP 会话；通过缓存保持连接以便复用
        Ok(())
    }

    pub async fn rename_file(&self, session_id: &str, old_path: &str, new_path: &str) -> Result<(), String> {
        let sftp = self.open_sftp(session_id).await?;
        sftp.rename(old_path, new_path).await
            .map_err(|e| format!("Failed to rename: {}", e))?;
        // 不要关闭 SFTP 会话；通过缓存保持连接以便复用
        Ok(())
    }

    /// 使用 mv 命令批量重命名多个文件
    pub async fn rename_files_batch(
        &self,
        session_id: &str,
        renames: &[(String, String)], // (old_path, new_path)
    ) -> Result<(), String> {
        if renames.is_empty() {
            return Ok(());
        }

        // 对每个重命名操作使用 mv 命令（SFTP rename 不支持批量操作）
        for (old_path, new_path) in renames {
            let safe_old = old_path.replace('\'', "'\\''");
            let safe_new = new_path.replace('\'', "'\\''");
            let cmd = format!("mv '{}' '{}'", safe_old, safe_new);

            let (_, stderr, exit_code) = self.exec_with_output(session_id, &cmd, 10).await?;
            if exit_code != 0 {
                return Err(format!("Rename failed for {}: {}", old_path, stderr));
            }
        }

        Ok(())
    }

    /// 使用 cp/mv 命令批量复制或移动多个文件
    pub async fn copy_files_batch(
        &self,
        session_id: &str,
        sources: &[String], // 源路径
        dest_dir: &str,     // 目标目录
        is_move: bool,      // true = mv，false = cp
    ) -> Result<String, String> {
        if sources.is_empty() {
            return Ok(String::new());
        }

        let escaped_sources: Vec<String> = sources
            .iter()
            .map(|s| format!("'{}'", s.replace('\'', "'\\''")))
            .collect();
        let safe_dest = dest_dir.replace('\'', "'\\''");

        let cmd = if is_move {
            // mv -v file1 file2 ... dir/
            format!("mv -v {} '{}'", escaped_sources.join(" "), safe_dest)
        } else {
            // cp -v file1 file2 ... dir/
            format!("cp -v {} '{}'", escaped_sources.join(" "), safe_dest)
        };

        let (stdout, stderr, _) = self.exec_with_output(session_id, &cmd, 60).await?;
        Ok(format!("{}{}", stdout, stderr))
    }

    pub async fn copy_file(&self, session_id: &str, src: &str, dst: &str, app_handle: &AppHandle) -> Result<(), String> {
        let mut channel = self.open_channel(session_id).await?;
        let safe_src = src.replace('\'', "'\\''");
        let safe_dst = dst.replace('\'', "'\\''");
        let cmd = format!("cp -v '{}' '{}' 2>&1", safe_src, safe_dst);

        let _ = app_handle.emit("copy-progress", serde_json::json!({
            "sessionId": session_id,
            "line": format!("$ {}", cmd),
            "status": "copying",
        }));

        channel
            .exec(true, cmd)
            .await
            .map_err(|e| format!("Exec failed: {}", e))?;

        let mut stderr = String::new();
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Data { data }) => {
                    let text = String::from_utf8_lossy(&data);
                    for line in text.lines() {
                        if !line.trim().is_empty() {
                            let _ = app_handle.emit("copy-progress", serde_json::json!({
                                "sessionId": session_id,
                                "line": line,
                                "status": "copying",
                            }));
                        }
                    }
                }
                Some(ChannelMsg::ExtendedData { data, ext }) => {
                    if ext == 1 {
                        let text = String::from_utf8_lossy(&data);
                        stderr.push_str(&text);
                        for line in text.lines() {
                            if !line.trim().is_empty() {
                                let _ = app_handle.emit("copy-progress", serde_json::json!({
                                    "sessionId": session_id,
                                    "line": line,
                                    "status": "error",
                                }));
                            }
                        }
                    }
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    if exit_status != 0 {
                        let err_msg = format!("cp failed (exit {}): {}", exit_status, stderr.trim());
                        let _ = app_handle.emit("copy-progress", serde_json::json!({
                            "sessionId": session_id,
                            "line": err_msg,
                            "status": "error",
                        }));
                        return Err(err_msg);
                    }
                    return Ok(());
                }
                Some(ChannelMsg::Eof) => {}
                None => return Err("Connection lost during copy".to_string()),
                _ => {}
            }
        }
    }

    pub async fn copy_dir(&self, session_id: &str, src: &str, dst: &str, app_handle: &AppHandle) -> Result<(), String> {
        let mut channel = self.open_channel(session_id).await?;
        let safe_src = src.replace('\'', "'\\''");
        let safe_dst = dst.replace('\'', "'\\''");
        // 使用 cp -rvT 直接复制目录内容（不复制到已有目录中），并输出详细进度
        let cmd = format!("cp -rvT '{}' '{}' 2>&1", safe_src, safe_dst);

        let _ = app_handle.emit("copy-progress", serde_json::json!({
            "sessionId": session_id,
            "line": format!("$ {}", cmd),
            "status": "copying",
        }));

        channel
            .exec(true, cmd)
            .await
            .map_err(|e| format!("Exec failed: {}", e))?;

        let mut stderr = String::new();
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Data { data }) => {
                    let text = String::from_utf8_lossy(&data);
                    for line in text.lines() {
                        if !line.trim().is_empty() {
                            let _ = app_handle.emit("copy-progress", serde_json::json!({
                                "sessionId": session_id,
                                "line": line,
                                "status": "copying",
                            }));
                        }
                    }
                }
                Some(ChannelMsg::ExtendedData { data, ext }) => {
                    if ext == 1 {
                        let text = String::from_utf8_lossy(&data);
                        stderr.push_str(&text);
                        for line in text.lines() {
                            if !line.trim().is_empty() {
                                let _ = app_handle.emit("copy-progress", serde_json::json!({
                                    "sessionId": session_id,
                                    "line": line,
                                    "status": "error",
                                }));
                            }
                        }
                    }
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    if exit_status != 0 {
                        let err_msg = format!("cp -r failed (exit {}): {}", exit_status, stderr.trim());
                        let _ = app_handle.emit("copy-progress", serde_json::json!({
                            "sessionId": session_id,
                            "line": err_msg,
                            "status": "error",
                        }));
                        return Err(err_msg);
                    }
                    return Ok(());
                }
                Some(ChannelMsg::Eof) => {}
                None => return Err("Connection lost during copy".to_string()),
                _ => {}
            }
        }
    }

    pub async fn set_permissions(&self, session_id: &str, path: &str, mode: &str) -> Result<(), String> {
        let mut channel = self.open_channel(session_id).await?;
        let cmd = format!("chmod {} '{}'", mode, path.replace('\'', "'\\''"));
        channel
            .exec(true, cmd)
            .await
            .map_err(|e| format!("Exec failed: {}", e))?;

        let mut stderr = String::new();
        let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(10);
        loop {
            tokio::select! {
                msg = channel.wait() => {
                    match msg {
                        Some(ChannelMsg::ExtendedData { data, ext }) => {
                            if ext == 1 {
                                stderr.push_str(&String::from_utf8_lossy(&data));
                            }
                        }
                        Some(ChannelMsg::Data { .. }) | Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                        _ => {}
                    }
                }
                _ = tokio::time::sleep_until(deadline) => break,
            }
        }

        if stderr.is_empty() {
            Ok(())
        } else {
            Err(format!("chmod error: {}", stderr.trim()))
        }
    }

    /// 使用 chmod 命令批量设置多个文件的权限
    pub async fn set_permissions_batch(
        &self,
        session_id: &str,
        paths: &[String],
        mode: &str,
    ) -> Result<(), String> {
        if paths.is_empty() {
            return Ok(());
        }

        let escaped_paths: Vec<String> = paths
            .iter()
            .map(|p| format!("'{}'", p.replace('\'', "'\\''")))
            .collect();

        let cmd = format!("chmod {} {}", mode, escaped_paths.join(" "));

        let (_, stderr, exit_code) = self.exec_with_output(session_id, &cmd, 10).await?;
        if exit_code != 0 {
            return Err(format!("chmod error: {}", stderr.trim()));
        }
        Ok(())
    }

    /// 检查目录的磁盘空间、写权限和现有文件
    pub async fn check_space(&self, session_id: &str, path: &str) -> Result<String, String> {
        let mut channel = self.open_channel(session_id).await?;
        let safe = path.replace('\'', "'\\''");
        // df -B1 获取可用字节数；touch 测试检查写权限
        // find -printf '%f|%y' 直接输出 filename|type（d=目录，f=文件，l=链接）
        let cmd = format!(
            "df -B1 '{}' | tail -1 | awk '{{print $4}}'; echo '---'; touch '{}/.__wtest__' 2>&1 && rm '{}/.__wtest__' && echo 'OK' || echo 'DENIED'; echo '---'; find '{}' -maxdepth 1 -mindepth 1 -printf '%f|%y\n' | grep -v '^\\.|'",
            safe, safe, safe, safe
        );
        channel.exec(true, cmd).await.map_err(|e| format!("Exec failed: {}", e))?;

        let mut output = String::new();
        let mut stderr = String::new();
        let mut exit_code: Option<u32> = None;
        let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(10);
        loop {
            tokio::select! {
                msg = channel.wait() => {
                    match msg {
                        Some(ChannelMsg::Data { data }) => {
                            output.push_str(&String::from_utf8_lossy(&data));
                        }
                        Some(ChannelMsg::ExtendedData { data, .. }) => {
                            stderr.push_str(&String::from_utf8_lossy(&data));
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => {
                            exit_code = Some(exit_status);
                        }
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) => break,
                        None => break,
                        _ => {}
                    }
                }
                _ = tokio::time::sleep_until(deadline) => break,
            }
        }
        Ok(output.trim().to_string())
    }

    /// 将文件或文件夹压缩为远程服务器上的归档文件
    pub async fn compress(
        &self,
        session_id: &str,
        paths: &[String],
        output: &str,
        format: &str,
        app_handle: &AppHandle,
    ) -> Result<(), String> {
        let mut channel = self.open_channel(session_id).await?;

        if paths.is_empty() {
            return Err("No paths to compress".to_string());
        }

        // 获取公共父目录和相对路径
        let first_path = &paths[0];
        let parent_dir = std::path::Path::new(first_path)
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or(".".to_string());
        
        // 从完整路径中提取相对文件名
        let rel_names: Vec<String> = paths
            .iter()
            .map(|p| {
                std::path::Path::new(p)
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| p.clone())
            })
            .collect();

        let safe_output = output.replace('\'', "'\\' '");
        let safe_parent = parent_dir.replace('\'', "'\\' '");
        let safe_names: Vec<String> = rel_names
            .iter()
            .map(|n| format!("'{}'", n.replace('\'', "'\\' '")))
            .collect();
        let names_str = safe_names.join(" ");

        // 使用 -C 切换到父目录，然后使用相对名称
        let cmd = match format {
            "tar.gz" => format!("cd '{}' && tar -czvf '{}' {} 2>&1", safe_parent, safe_output, names_str),
            "zip" => format!("cd '{}' && zip -r '{}' {} 2>&1", safe_parent, safe_output, names_str),
            "tar.bz2" => format!("cd '{}' && tar -cjvf '{}' {} 2>&1", safe_parent, safe_output, names_str),
            _ => return Err(format!("Unsupported format: {}", format)),
        };

        channel
            .exec(true, cmd)
            .await
            .map_err(|e| format!("Exec failed: {}", e))?;

        let mut stderr = String::new();
        let deadline =
            tokio::time::Instant::now() + tokio::time::Duration::from_secs(300);
        loop {
            tokio::select! {
                msg = channel.wait() => {
                    match msg {
                        Some(ChannelMsg::Data { data }) => {
                            let text = String::from_utf8_lossy(&data);
                            stderr.push_str(&text);
                            for line in text.lines() {
                                if !line.trim().is_empty() {
                                    let _ = app_handle.emit("archive-progress", serde_json::json!({
                                        "sessionId": session_id,
                                        "line": line,
                                        "status": "compressing",
                                    }));
                                }
                            }
                        }
                        Some(ChannelMsg::ExtendedData { data, ext }) => {
                            if ext == 1 {
                                let text = String::from_utf8_lossy(&data);
                                stderr.push_str(&text);
                                for line in text.lines() {
                                    if !line.trim().is_empty() {
                                        let _ = app_handle.emit("archive-progress", serde_json::json!({
                                            "sessionId": session_id,
                                            "line": line,
                                            "status": "compressing",
                                        }));
                                    }
                                }
                            }
                        }
                        Some(ChannelMsg::ExitStatus { .. })
                        | Some(ChannelMsg::Eof)
                        | Some(ChannelMsg::Close)
                        | None => break,
                        _ => {}
                    }
                }
                _ = tokio::time::sleep_until(deadline) => {
                    return Err("Compress operation timed out".to_string());
                }
            }
        }

        // 发送完成事件
        let _ = app_handle.emit("archive-progress", serde_json::json!({
            "sessionId": session_id,
            "line": "Compression completed.",
            "status": "done",
        }));

        Ok(())
    }

    /// 在远程服务器上解压归档文件
    pub async fn extract(
        &self,
        session_id: &str,
        archive_path: &str,
        dest_dir: &str,
        app_handle: &AppHandle,
    ) -> Result<(), String> {
        let mut channel = self.open_channel(session_id).await?;

        let safe_archive = archive_path.replace('\'', "'\\' '");
        let safe_dest = dest_dir.replace('\'', "'\\' '");

        // 根据扩展名检测格式，并直接解压到目标目录
        let cmd = if archive_path.ends_with(".tar.gz") || archive_path.ends_with(".tgz") {
            format!("tar -xzvf '{}' -C '{}' 2>&1", safe_archive, safe_dest)
        } else if archive_path.ends_with(".tar.bz2") || archive_path.ends_with(".tbz2") {
            format!("tar -xjvf '{}' -C '{}' 2>&1", safe_archive, safe_dest)
        } else if archive_path.ends_with(".tar.xz") || archive_path.ends_with(".txz") {
            format!("tar -xJvf '{}' -C '{}' 2>&1", safe_archive, safe_dest)
        } else if archive_path.ends_with(".tar") {
            format!("tar -xvf '{}' -C '{}' 2>&1", safe_archive, safe_dest)
        } else if archive_path.ends_with(".zip") {
            format!("unzip -o '{}' -d '{}' 2>&1", safe_archive, safe_dest)
        } else {
            return Err(format!("Unsupported archive format: {}", archive_path));
        };

        // 执行解压命令（tar/unzip 在需要时会通过 -C/-d 创建目标目录）
        channel
            .exec(true, cmd)
            .await
            .map_err(|e| format!("Exec failed: {}", e))?;

        let mut stderr = String::new();
        let mut exit_ok = true;
        let deadline =
            tokio::time::Instant::now() + tokio::time::Duration::from_secs(300);
        loop {
            tokio::select! {
                msg = channel.wait() => {
                    match msg {
                        Some(ChannelMsg::Data { data }) => {
                            let text = String::from_utf8_lossy(&data);
                            stderr.push_str(&text);
                            for line in text.lines() {
                                if !line.trim().is_empty() {
                                    let _ = app_handle.emit("archive-progress", serde_json::json!({
                                        "sessionId": session_id,
                                        "line": line,
                                        "status": "extracting",
                                    }));
                                }
                            }
                        }
                        Some(ChannelMsg::ExtendedData { data, ext }) => {
                            if ext == 1 {
                                let text = String::from_utf8_lossy(&data);
                                stderr.push_str(&text);
                                for line in text.lines() {
                                    if !line.trim().is_empty() {
                                        let _ = app_handle.emit("archive-progress", serde_json::json!({
                                            "sessionId": session_id,
                                            "line": line,
                                            "status": "extracting",
                                        }));
                                    }
                                }
                            }
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => {
                            exit_ok = exit_status == 0;
                        }
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                        _ => {}
                    }
                }
                _ = tokio::time::sleep_until(deadline) => {
                    return Err("Extract operation timed out".to_string());
                }
            }
        }

        // 检查解压是否成功
        if !exit_ok {
            return Err(format!("Extraction failed: {}", stderr.trim()));
        }

        // 记录调试输出（tar -v 输出到 stderr）
        if !stderr.trim().is_empty() {
            eprintln!("Extract output: {}", stderr.trim());
        }

        // 发送完成事件
        let _ = app_handle.emit("archive-progress", serde_json::json!({
            "sessionId": session_id,
            "line": "Extraction completed.",
            "status": "done",
        }));

        Ok(())
    }

    /// 使用 curl 将 URL 中的文件下载到远程路径，并发送进度事件
    pub async fn download_file(
        &self,
        session_id: &str,
        url: &str,
        dest: &str,
        app_handle: &AppHandle,
    ) -> Result<(), String> {
        let mut channel = self.open_channel(session_id).await?;
        let safe_dest = dest.replace('\'', "'\\''");
        let safe_url = url.replace('\'', "'\\''");
        // 使用 -f 在 HTTP 错误时失败，使用 -S 即使配合 -s/-# 也显示错误
        let cmd = format!(
            "curl -L -f -S -# -o '{}' '{}'",
            safe_dest, safe_url
        );
        channel.exec(true, cmd).await.map_err(|e| format!("Exec failed: {}", e))?;

        let mut stdout_buf = String::new();
        let mut stderr_buf = String::new();
        let mut exit_ok = true;
        let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(3600);
        loop {
            tokio::select! {
                msg = channel.wait() => {
                    match msg {
                        Some(ChannelMsg::Data { data }) => {
                            stdout_buf.push_str(&String::from_utf8_lossy(&data));
                        }
                        Some(ChannelMsg::ExtendedData { data, ext }) => {
                            if ext == 1 {
                                let chunk = String::from_utf8_lossy(&data);
                                stderr_buf.push_str(&chunk);
                                // curl -# 输出类似 ## 45.2% 的进度行
                                for line in chunk.split('\r') {
                                    let line = line.trim();
                                    if let Some(pct) = parse_curl_progress(line) {
                                        let _ = app_handle.emit("download-progress", serde_json::json!({
                                            "sessionId": session_id,
                                            "progress": pct,
                                            "status": "downloading",
                                        }));
                                    }
                                }
                            }
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => {
                            exit_ok = exit_status == 0;
                        }
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                        _ => {}
                    }
                }
                _ = tokio::time::sleep_until(deadline) => break,
            }
        }

        // 成功时发送 100%
        if exit_ok {
            let _ = app_handle.emit("download-progress", serde_json::json!({
                "sessionId": session_id,
                "progress": 100,
                "status": "done",
            }));
            Ok(())
        } else {
            // 合并 stdout 和 stderr，以便更好地报告错误
            let full_error = format!("{}{}", stdout_buf.trim(), stderr_buf.trim());
            let _ = app_handle.emit("download-progress", serde_json::json!({
                "sessionId": session_id,
                "progress": 0,
                "status": "error",
                "error": full_error,
            }));
            Err(format!("Download failed: {}", full_error))
        }
    }

    pub async fn upload(
        &self,
        session_id: &str,
        remote_path: &str,
        data: &[u8],
        app_handle: &AppHandle,
    ) -> Result<(), String> {
        let channel = self.open_channel(session_id).await?;

        // 显式请求 SFTP 子系统
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| format!("SFTP subsystem request failed: {}", e))?;

        // 将通道转换为 SFTP 流
        let stream = channel.into_stream();

        // 创建 SFTP 会话并使用更长的超时时间
        let config = russh_sftp::client::Config {
            max_packet_len: 64 * 1024,
            max_concurrent_writes: 8,
            request_timeout_secs: 15,
        };
        let sftp = russh_sftp::client::SftpSession::new_with_config(stream, config)
            .await
            .map_err(|e| format!("SFTP init failed: {}", e))?;
        sftp.set_timeout(60);

        let total = data.len();
        let chunk_size = 32 * 1024; // 32KB chunks
        let mut sent: usize = 0;

        // 使用 create() 和分块写入来报告进度
        let mut file = sftp
            .create(remote_path)
            .await
            .map_err(|e| format!("Failed to create file: {}", e))?;

        use tokio::io::AsyncWriteExt;
        for chunk in data.chunks(chunk_size) {
            file.write_all(chunk)
                .await
                .map_err(|e| format!("Write failed: {}", e))?;
            sent += chunk.len();
            let pct = (sent * 100) / total;
            let _ = app_handle.emit(
                "upload-progress",
                serde_json::json!({
                    "sessionId": session_id,
                    "progress": pct,
                    "sent": sent,
                    "total": total,
                }),
            );
        }

        file.shutdown()
            .await
            .map_err(|e| format!("Failed to finalize: {}", e))?;
        // 不要关闭 SFTP 会话；通过缓存保持连接以便复用

        Ok(())
    }

    /// 写入指定偏移量处的单个数据块（用于流式上传）
    /// ponytail：使用缓存的 SFTP 会话，每个数据块无需新建通道或子系统
    pub async fn upload_chunk(
        &self,
        session_id: &str,
        remote_path: &str,
        data: &[u8],
        offset: u64,
    ) -> Result<(), String> {
        let sftp = self.open_sftp(session_id).await?;

        use russh_sftp::protocol::OpenFlags;
        let mut file = if offset == 0 {
            sftp.create(remote_path).await
        } else {
            sftp.open_with_flags(remote_path, OpenFlags::APPEND | OpenFlags::WRITE).await
        }.map_err(|e| format!("Failed to open file: {}", e))?;

        use tokio::io::AsyncWriteExt;
        file.write_all(data)
            .await
            .map_err(|e| format!("Write failed: {}", e))?;
        file.shutdown()
            .await
            .map_err(|e| format!("Failed to finalize: {}", e))?;

        Ok(())
    }

    pub async fn disconnect(&self, session_id: &str) -> Result<(), String> {
        let session = self.sessions.write().unwrap().remove(session_id);
        if let Some(session) = session {
            // 使用超时，避免在失效连接上无限挂起
            let h = session.handle.clone();
            let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                let h = h.lock().await;
                let _ = h.disconnect(russh::Disconnect::ByApplication, "", "en").await;
            }).await;
        }
        Ok(())
    }

    pub fn get_connect_info(&self, session_id: &str) -> Option<ConnectInfo> {
        self.sessions.read().unwrap().get(session_id).map(|s| s.connect_info.clone())
    }

    pub fn get_session_for_connection(&self, connection_id: &str) -> Option<SshSession> {
        self.sessions
            .read()
            .unwrap()
            .values()
            .find(|session| session.connect_info.connection_id.as_deref() == Some(connection_id))
            .cloned()
    }

    pub fn update_session_auth(
        &self,
        session_id: &str,
        password: Option<String>,
        key_path: Option<String>,
    ) -> Result<(), String> {
        let mut sessions = self.sessions.write().unwrap();
        let session = sessions
            .get_mut(session_id)
            .ok_or_else(|| "Session not found".to_string())?;
        session.connect_info.password = password;
        session.connect_info.key_path = key_path;
        Ok(())
    }

    pub async fn reconnect(&self, session_id: &str, app_handle: AppHandle) -> Result<(), String> {
        let info = self.get_connect_info(session_id).ok_or("Session not found")?;
        self.cache.clear_session(session_id);
        // ponytail：使用命令上下文中的 AppHandle；self.app_handle 从未初始化
        self.disconnect(session_id).await.ok();
        let result = tokio::time::timeout(std::time::Duration::from_secs(40), self.connect(
            session_id.to_string(),
            info.host,
            info.port,
            info.username,
            info.connection_id,
            info.password,
            info.key_path,
            info.host_key,
            app_handle,
            info.cols,
            info.rows,
        )).await;
        match result {
            Ok(r) => r,
            Err(_) => Err("Reconnect timed out (40s)".to_string()),
        }
    }
}


pub async fn session_list_dir(session: &SshSession, path: &str) -> Result<String, String> {
    let sftp = session_open_sftp(session).await?;
    let entries = sftp.read_dir(path).await
        .map_err(|e| format!("Failed to read directory: {}", e))?;
    let mut files: Vec<serde_json::Value> = Vec::new();
    for entry in entries {
        let meta = entry.metadata();
        files.push(serde_json::json!({
            "name": entry.file_name(),
            "isDir": meta.is_dir(),
            "isSymlink": meta.is_symlink(),
            "size": meta.len(),
            "permissions": format!("{}", meta.permissions()),
            "mtime": meta.mtime.unwrap_or(0),
            "owner": meta.user.as_deref().unwrap_or(""),
        }));
    }
    serde_json::to_string(&files).map_err(|e| format!("JSON error: {}", e))
}

pub async fn session_stat_file(session: &SshSession, path: &str) -> Result<serde_json::Value, String> {
    let sftp = session_open_sftp(session).await?;
    let meta = sftp.metadata(path).await
        .map_err(|e| format!("Path does not exist: {}", e))?;
    let is_dir = meta.is_dir();
    let is_symlink = meta.is_symlink();
    let is_file = !is_dir && !is_symlink;
    Ok(serde_json::json!({
        "exists": true, "isDir": is_dir, "isFile": is_file,
        "isSymlink": is_symlink, "size": meta.len(),
    }))
}

/// 在线编辑允许的最大文件大小，需与前端 FileBrowser 的 MAX_EDITABLE_SIZE 保持一致
const MAX_EDITABLE_FILE_SIZE: usize = 3 * 1024 * 1024;

pub async fn session_read_file(session: &SshSession, path: &str) -> Result<String, String> {
    let sftp = session_open_sftp(session).await?;
    use tokio::io::AsyncReadExt;
    let file = sftp.open(path).await
        .map_err(|e| format!("Failed to open file: {}", e))?;
    // 多读 1 字节用于判断是否超限；超限直接报错，不能截断返回，否则保存时会丢失后半部分内容
    let mut buf = Vec::new();
    file.take(MAX_EDITABLE_FILE_SIZE as u64 + 1).read_to_end(&mut buf).await
        .map_err(|e| format!("Failed to read file: {}", e))?;
    if buf.len() > MAX_EDITABLE_FILE_SIZE {
        return Err(format!("File is larger than {} MB and cannot be edited online", MAX_EDITABLE_FILE_SIZE / 1024 / 1024));
    }
    Ok(String::from_utf8_lossy(&buf).to_string())
}

pub async fn session_delete_file(session: &SshSession, path: &str, is_dir: bool) -> Result<String, String> {
    if session.shell != RemoteShell::Posix {
        return session_delete_files_batch(session, &[path.into()], is_dir).await;
    }
    let cmd = if is_dir {
        format!("rm -rfv '{}'", path.replace('\'', "'\\''"))
    } else {
        format!("rm -fv '{}'", path.replace('\'', "'\\''"))
    };
    let (stdout, stderr, _) = session_exec_with_output(session, &cmd, 60).await?;
    Ok(format!("{}{}", stdout, stderr))
}

pub async fn session_delete_files_batch(session: &SshSession, paths: &[String], is_dir: bool) -> Result<String, String> {
    if paths.is_empty() { return Ok(String::new()); }
    if session.shell != RemoteShell::Posix {
        let paths = paths.iter().map(|p| windows::drive_path(p)).collect::<Result<Vec<_>, _>>()?;
        let script = if is_dir {
            r#"foreach ($path in $args) {
                $dir = [IO.DirectoryInfo]::new($path)
                if (!$dir.Parent) { throw 'Cannot remove a drive root' }
                $dir.Delete($true)
                $dir.FullName
            }"#
        } else {
            "foreach ($path in $args) { [IO.File]::Delete($path); $path }"
        };
        return windows::run(session, script, &paths, 120).await;
    }
    let escaped: Vec<String> = paths.iter().map(|p| format!("'{}'", p.replace('\'', "'\\''"))).collect();
    let cmd = if is_dir { format!("rm -rfv {}", escaped.join(" ")) } else { format!("rm -fv {}", escaped.join(" ")) };
    let (stdout, stderr, _) = session_exec_with_output(session, &cmd, 60).await?;
    Ok(format!("{}{}", stdout, stderr))
}

pub async fn session_create_dir(session: &SshSession, path: &str) -> Result<(), String> {
    if session.shell != RemoteShell::Posix {
        windows::run(session, "[void][IO.Directory]::CreateDirectory($args[0])", &[windows::drive_path(path)?], 15).await?;
        return Ok(());
    }
    // ponytail：通过 SSH exec 使用 `mkdir -p`；当父目录不存在时 SFTP create_dir 会失败
    let escaped = path.replace('\'', "'\\''");
    let (_, _, code) = session_exec_with_output(session, &format!("mkdir -p '{}'", escaped), 10).await?;
    if code != 0 { return Err(format!("mkdir -p failed with exit code {}", code)); }
    Ok(())
}

pub async fn session_rename_file(session: &SshSession, old_path: &str, new_path: &str) -> Result<(), String> {
    let sftp = session_open_sftp(session).await?;
    sftp.rename(old_path, new_path).await.map_err(|e| format!("Failed to rename: {}", e))
}

pub async fn session_rename_files_batch(session: &SshSession, renames: &[(String, String)]) -> Result<(), String> {
    for (old_path, new_path) in renames {
        if session.shell != RemoteShell::Posix {
            session_rename_file(session, old_path, new_path).await?;
            continue;
        }
        let cmd = format!("mv '{}' '{}'", old_path.replace('\'', "'\\''"), new_path.replace('\'', "'\\''"));
        let (_, stderr, code) = session_exec_with_output(session, &cmd, 10).await?;
        if code != 0 { return Err(format!("Rename failed for {}: {}", old_path, stderr)); }
    }
    Ok(())
}

pub async fn session_copy_files_batch(session: &SshSession, sources: &[String], dest_dir: &str, is_move: bool) -> Result<String, String> {
    if sources.is_empty() { return Ok(String::new()); }
    if session.shell != RemoteShell::Posix {
        let mut paths = vec![windows::drive_path(dest_dir)?];
        for src in sources { paths.push(windows::drive_path(src)?); }
        let script = if is_move {
            "param($dest) foreach ($src in $args) { Move-Item -LiteralPath $src -Destination $dest; $src }"
        } else {
            "param($dest) foreach ($src in $args) { Copy-Item -LiteralPath $src -Destination $dest -Recurse -Force; $src }"
        };
        return windows::run(session, script, &paths, 300).await;
    }
    let escaped: Vec<String> = sources.iter().map(|s| format!("'{}'", s.replace('\'', "'\\''"))).collect();
    let safe_dest = dest_dir.replace('\'', "'\\''");
    let cmd = if is_move {
        format!("mv -v {} '{}'", escaped.join(" "), safe_dest)
    } else {
        format!("cp -v {} '{}'", escaped.join(" "), safe_dest)
    };
    let (stdout, stderr, _) = session_exec_with_output(session, &cmd, 60).await?;
    Ok(format!("{}{}", stdout, stderr))
}

pub async fn session_copy_file(session: &SshSession, session_id: &str, src: &str, dst: &str, app_handle: &AppHandle) -> Result<(), String> {
    if session.shell != RemoteShell::Posix {
        windows::run(session, "[IO.File]::Copy($args[0], $args[1], $true)", &[windows::drive_path(src)?, windows::drive_path(dst)?], 300).await?;
        return Ok(());
    }
    let mut channel = session_open_channel(session).await?;
    let cmd = format!("cp -v '{}' '{}' 2>&1", src.replace('\'', "'\\''"), dst.replace('\'', "'\\''"));
    let _ = app_handle.emit("copy-progress", serde_json::json!({"sessionId": session_id, "line": format!("$ {}", cmd), "status": "copying"}));
    channel.exec(true, cmd).await.map_err(|e| format!("Exec failed: {}", e))?;
    let mut stderr = String::new();
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Data { data }) => {
                for line in String::from_utf8_lossy(&data).lines() {
                    if !line.trim().is_empty() {
                        let _ = app_handle.emit("copy-progress", serde_json::json!({"sessionId": session_id, "line": line, "status": "copying"}));
                    }
                }
            }
            Some(ChannelMsg::ExtendedData { data, ext }) if ext == 1 => {
                for line in String::from_utf8_lossy(&data).lines() {
                    if !line.trim().is_empty() {
                        stderr.push_str(line);
                        let _ = app_handle.emit("copy-progress", serde_json::json!({"sessionId": session_id, "line": line, "status": "error"}));
                    }
                }
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => {
                if exit_status != 0 {
                    let err = format!("cp failed (exit {}): {}", exit_status, stderr.trim());
                    let _ = app_handle.emit("copy-progress", serde_json::json!({"sessionId": session_id, "line": err, "status": "error"}));
                    return Err(err);
                }
                return Ok(());
            }
            Some(ChannelMsg::Eof) => {}
            None => return Err("Connection lost during copy".to_string()),
            _ => {}
        }
    }
}

pub async fn session_copy_dir(session: &SshSession, session_id: &str, src: &str, dst: &str, app_handle: &AppHandle) -> Result<(), String> {
    if session.shell != RemoteShell::Posix {
        let script = r#"
param($src, $dst)
$source = [IO.Path]::GetFullPath($src).TrimEnd('\') + '\'
$target = [IO.Path]::GetFullPath($dst).TrimEnd('\') + '\'
if ($target.StartsWith($source, [StringComparison]::OrdinalIgnoreCase)) { throw 'Destination is inside source directory' }
[void][IO.Directory]::CreateDirectory($dst)
Get-ChildItem -LiteralPath $src -Force | Copy-Item -Destination $dst -Recurse -Force
"#;
        windows::run(session, script, &[windows::drive_path(src)?, windows::drive_path(dst)?], 300).await?;
        return Ok(());
    }
    let mut channel = session_open_channel(session).await?;
    let cmd = format!("cp -rvT '{}' '{}' 2>&1", src.replace('\'', "'\\''"), dst.replace('\'', "'\\''"));
    let _ = app_handle.emit("copy-progress", serde_json::json!({"sessionId": session_id, "line": format!("$ {}", cmd), "status": "copying"}));
    channel.exec(true, cmd).await.map_err(|e| format!("Exec failed: {}", e))?;
    let mut stderr = String::new();
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Data { data }) => {
                for line in String::from_utf8_lossy(&data).lines() {
                    if !line.trim().is_empty() {
                        let _ = app_handle.emit("copy-progress", serde_json::json!({"sessionId": session_id, "line": line, "status": "copying"}));
                    }
                }
            }
            Some(ChannelMsg::ExtendedData { data, ext }) if ext == 1 => {
                for line in String::from_utf8_lossy(&data).lines() {
                    if !line.trim().is_empty() {
                        stderr.push_str(line);
                        let _ = app_handle.emit("copy-progress", serde_json::json!({"sessionId": session_id, "line": line, "status": "error"}));
                    }
                }
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => {
                if exit_status != 0 {
                    let err = format!("cp -r failed (exit {}): {}", exit_status, stderr.trim());
                    let _ = app_handle.emit("copy-progress", serde_json::json!({"sessionId": session_id, "line": err, "status": "error"}));
                    return Err(err);
                }
                return Ok(());
            }
            Some(ChannelMsg::Eof) => {}
            None => return Err("Connection lost during copy".to_string()),
            _ => {}
        }
    }
}

pub async fn session_set_permissions(session: &SshSession, path: &str, mode: &str) -> Result<(), String> {
    let cmd = format!("chmod {} '{}'", mode, path.replace('\'', "'\\''"));
    let (_, stderr, code) = session_exec_with_output(session, &cmd, 10).await?;
    if code != 0 { Err(format!("chmod error: {}", stderr.trim())) } else { Ok(()) }
}

pub async fn session_set_permissions_batch(session: &SshSession, paths: &[String], mode: &str) -> Result<(), String> {
    if paths.is_empty() { return Ok(()); }
    let escaped: Vec<String> = paths.iter().map(|p| format!("'{}'", p.replace('\'', "'\\''"))).collect();
    let cmd = format!("chmod {} {}", mode, escaped.join(" "));
    let (_, stderr, code) = session_exec_with_output(session, &cmd, 10).await?;
    if code != 0 { Err(format!("chmod error: {}", stderr.trim())) } else { Ok(()) }
}

pub async fn session_check_space(session: &SshSession, path: &str) -> Result<String, String> {
    if session.shell != RemoteShell::Posix {
        let script = r#"
param($dir)
([IO.DriveInfo]::new([IO.Path]::GetPathRoot($dir))).AvailableFreeSpace
'---'
try {
    $probe = [IO.Path]::Combine($dir, [IO.Path]::GetRandomFileName())
    [IO.FileStream]::new($probe, 'CreateNew', 'Write', 'None', 1, 'DeleteOnClose').Dispose()
    'OK'
} catch { 'DENIED' }
'---'
Get-ChildItem -LiteralPath $dir -Force | ForEach-Object {
    $type = if ($_.PSIsContainer) { 'd' } else { 'f' }
    "$($_.Name)|$type"
}"#;
        return windows::run(session, script, &[windows::drive_path(path)?], 15).await;
    }
    let mut channel = session_open_channel(session).await?;
    let safe = path.replace('\'', "'\\''");
    let cmd = format!(
        "df -B1 '{}' | tail -1 | awk '{{print $4}}'; echo '---'; touch '{}/.__wtest__' 2>&1 && rm '{}/.__wtest__' && echo 'OK' || echo 'DENIED'; echo '---'; find '{}' -maxdepth 1 -mindepth 1 -printf '%f|%y\n' | grep -v '^\\.|'",
        safe, safe, safe, safe
    );
    channel.exec(true, cmd).await.map_err(|e| format!("Exec failed: {}", e))?;
    let mut output = String::new();
    let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(10);
    loop {
        tokio::select! {
            msg = channel.wait() => match msg {
                Some(ChannelMsg::Data { data }) => output.push_str(&String::from_utf8_lossy(&data)),
                Some(ChannelMsg::ExitStatus { .. }) | Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                _ => {}
            },
            _ = tokio::time::sleep_until(deadline) => break,
        }
    }
    Ok(output.trim().to_string())
}

pub async fn session_read_file_bytes(session: &SshSession, path: &str) -> Result<Vec<u8>, String> {
    use tokio::io::AsyncReadExt;
    let sftp = session_open_sftp(session).await?;
    let mut file = sftp.open(path).await.map_err(|e| format!("Failed to open remote file: {}", e))?;
    let mut content = Vec::new();
    file.read_to_end(&mut content).await.map_err(|e| format!("Failed to read remote file: {}", e))?;
    Ok(content)
}

/// 将远程文件分块流式传输到本地路径，避免持有管理器锁，并将内存限制在 256KB。
/// 发送 `save-local-progress` 事件：{ sessionId, uploaded, total }
/// 支持通过 TransferControl 暂停或停止。
pub async fn session_stream_file_to_local(session: &SshSession, remote_path: &str, local_path: &str, app_handle: &AppHandle, session_id: &str, ctrl: Arc<TransferControl>) -> Result<(), String> {
    use tokio::io::AsyncReadExt;
    let sftp = session_open_sftp(session).await?;
    let total = sftp.metadata(remote_path).await.map(|m| m.len()).unwrap_or(0);
    let mut file = sftp.open(remote_path).await.map_err(|e| format!("Failed to open remote file: {}", e))?;
    let mut out = tokio::fs::File::create(local_path).await.map_err(|e| format!("Failed to create local file: {}", e))?;
    use tokio::io::AsyncWriteExt;
    let mut buf = vec![0u8; 256 * 1024];
    let mut sent: u64 = 0;
    loop {
        // ponytail：每个数据块都检查停止或暂停标志
        if ctrl.stopped.load(Ordering::Relaxed) {
            drop(out);
            let _ = tokio::fs::remove_file(local_path).await;
            return Err("Transfer stopped".to_string());
        }
        while ctrl.paused.load(Ordering::Relaxed) {
            if ctrl.stopped.load(Ordering::Relaxed) {
                drop(out);
                let _ = tokio::fs::remove_file(local_path).await;
                return Err("Transfer stopped".to_string());
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        let n = file.read(&mut buf).await.map_err(|e| format!("Read failed: {}", e))?;
        if n == 0 { break; }
        out.write_all(&buf[..n]).await.map_err(|e| format!("Write failed: {}", e))?;
        sent += n as u64;
        let _ = app_handle.emit("save-local-progress", serde_json::json!({
            "sessionId": session_id, "uploaded": sent, "total": total
        }));
    }
    out.flush().await.map_err(|e| format!("Flush failed: {}", e))?;
    Ok(())
}

pub async fn session_download_to_local(session: &SshSession, remote_path: &str, file_name: &str, app_handle: &AppHandle, session_id: &str) -> Result<String, String> {
    let temp_dir = std::env::temp_dir().join("ohmypanel-preview");
    std::fs::create_dir_all(&temp_dir).map_err(|e| format!("Failed to create temp dir: {}", e))?;
    let local_path = temp_dir.join(file_name);
    let local_str = local_path.to_string_lossy().to_string();
    // ponytail：图片预览不需要暂停或停止，传入无操作控制对象
    let ctrl = Arc::new(TransferControl { paused: AtomicBool::new(false), stopped: AtomicBool::new(false) });
    session_stream_file_to_local(session, remote_path, &local_str, app_handle, session_id, ctrl).await?;
    let _ = open::that(&local_path);
    Ok(local_str)
}

// ===== Free functions for session-level operations (no manager lock required) =====

pub async fn session_open_channel(session: &SshSession) -> Result<russh::Channel<client::Msg>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    session.channel_open_tx
        .send(ChannelOpen { reply: tx })
        .await
        .map_err(|_| "Background task unavailable".to_string())?;
    rx.await.map_err(|_| "Failed to open channel".to_string())
}

pub async fn session_exec_with_output(
    session: &SshSession,
    cmd: &str,
    timeout_secs: u64,
) -> Result<(String, String, i32), String> {
    session_exec_with_input(session, cmd, None, timeout_secs).await
}

pub async fn session_exec_with_input(
    session: &SshSession,
    cmd: &str,
    input: Option<&[u8]>,
    timeout_secs: u64,
) -> Result<(String, String, i32), String> {
    let mut channel = session_open_channel(session).await?;
    channel.exec(true, cmd).await.map_err(|e| format!("Exec failed: {}", e))?;
    if let Some(input) = input {
        channel.data(input).await.map_err(|e| e.to_string())?;
        channel.eof().await.map_err(|e| e.to_string())?;
    }

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code: i32 = -1;
    let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(timeout_secs);

    loop {
        tokio::select! {
            msg = channel.wait() => {
                match msg {
                    Some(ChannelMsg::Data { data }) => {
                        stdout.extend_from_slice(&data);
                    }
                    Some(ChannelMsg::ExtendedData { data, ext }) => {
                        if ext == 1 {
                            stderr.extend_from_slice(&data);
                        }
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        exit_code = exit_status as i32;
                    }
                    Some(ChannelMsg::Eof) => {}
                    Some(ChannelMsg::Close) | None => break,
                    _ => {}
                }
            }
            _ = tokio::time::sleep_until(deadline) => {
                return Err(format!("Command timed out after {}s", timeout_secs));
            }
        }
    }

    Ok((String::from_utf8_lossy(&stdout).into_owned(), String::from_utf8_lossy(&stderr).into_owned(), exit_code))
}

pub async fn session_open_sftp(session: &SshSession) -> Result<Arc<russh_sftp::client::SftpSession>, String> {
    let mut cache = session.sftp_cache.lock().await;
    if let Some((sftp, created_at)) = cache.as_ref() {
        if created_at.elapsed().as_secs() < 30 {
            return Ok(sftp.clone());
        }
    }

    let channel = session_open_channel(session).await?;
    channel.request_subsystem(true, "sftp").await
        .map_err(|e| format!("SFTP subsystem request failed: {}", e))?;
    let stream = channel.into_stream();
    let config = russh_sftp::client::Config {
        max_packet_len: 64 * 1024,
        max_concurrent_writes: 8,
        request_timeout_secs: 15,
    };
    let sftp = russh_sftp::client::SftpSession::new_with_config(stream, config).await
        .map_err(|e| format!("SFTP init failed: {}", e))?;
    sftp.set_timeout(60);

    let sftp = Arc::new(sftp);
    *cache = Some((sftp.clone(), tokio::time::Instant::now()));
    Ok(sftp)
}

pub async fn session_write_file(session: &SshSession, path: &str, content: &str) -> Result<(), String> {
    session_write_file_bytes(session, path, content.as_bytes()).await
}

pub async fn session_write_file_bytes(session: &SshSession, path: &str, content: &[u8]) -> Result<(), String> {
    let sftp = session_open_sftp(session).await?;
    use tokio::io::AsyncWriteExt;
    let mut file = sftp.create(path).await
        .map_err(|e| format!("Failed to create file: {}", e))?;
    file.write_all(content).await
        .map_err(|e| format!("Failed to write file: {}", e))?;
    file.shutdown().await
        .map_err(|e| format!("Failed to flush file: {}", e))?;
    Ok(())
}

pub async fn session_disconnect(session: &SshSession) -> Result<(), String> {
    let h = session.handle.clone();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let h = h.lock().await;
        let _ = h.disconnect(russh::Disconnect::ByApplication, "", "en").await;
    }).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn generated_public_key() -> PublicKey {
        let mut rng = rand::rng();
        PrivateKey::random(&mut rng, russh::keys::Algorithm::Ed25519)
            .unwrap()
            .public_key()
            .clone()
    }

    #[tokio::test]
    async fn host_key_check_accepts_only_pinned_key() {
        let trusted = generated_public_key();
        let changed = generated_public_key();
        let check = Arc::new(std::sync::Mutex::new(HostKeyCheckState::default()));
        let mut handler = SshHandler {
            forwarded_reg: Arc::new(std::sync::Mutex::new(HashMap::new())),
            expected_host_key: Some(trusted.clone()),
            host_key_check: check.clone(),
        };
        assert!(handler.check_server_key(&trusted).await.unwrap());
        assert!(!handler.check_server_key(&changed).await.unwrap());
        let error = host_key_verification_error("host", 22, Some(&trusted), &check).unwrap();
        assert!(error.contains("\"kind\":\"changed\""));
        assert!(error.contains(&changed.fingerprint(Default::default()).to_string()));
    }

    #[tokio::test]
    async fn host_key_check_rejects_unknown_key() {
        let presented = generated_public_key();
        let check = Arc::new(std::sync::Mutex::new(HostKeyCheckState::default()));
        let mut handler = SshHandler {
            forwarded_reg: Arc::new(std::sync::Mutex::new(HashMap::new())),
            expected_host_key: None,
            host_key_check: check.clone(),
        };
        assert!(!handler.check_server_key(&presented).await.unwrap());
        let error = host_key_verification_error("host", 22, None, &check).unwrap();
        assert!(error.contains("\"kind\":\"unknown\""));
        assert!(error.contains(&presented.fingerprint(Default::default()).to_string()));
    }

    // ===== parse_curl_progress =====

    #[test]
    fn parse_curl_progress_percentage() {
        // ponytail：此函数仅处理简单的 'N%' 模式；类似 '#=#=#' 的前缀已在上游通过 split('\r') 去除
        assert_eq!(parse_curl_progress("45.2%"), Some(45.2));
        assert_eq!(parse_curl_progress("100%"), Some(100.0));
        assert_eq!(parse_curl_progress("0.5%"), Some(0.5));
    }

    #[test]
    fn parse_curl_progress_no_percent() {
        assert_eq!(parse_curl_progress("downloading..."), None);
        assert_eq!(parse_curl_progress(""), None);
    }

    // ===== SshCache =====

    #[tokio::test]
    async fn cache_put_and_get() {
        let cache = SshCache::new();
        cache.put("s1", "system_info", "ubuntu".to_string());
        assert_eq!(cache.get("s1", "system_info", 60), Some("ubuntu".to_string()));
    }

    #[tokio::test]
    async fn cache_miss_returns_none() {
        let cache = SshCache::new();
        assert_eq!(cache.get("s1", "nonexistent", 60), None);
    }

    #[tokio::test]
    async fn cache_ttl_zero_always_valid() {
        // ttl_secs=0 表示不检查过期
        let cache = SshCache::new();
        cache.put("s1", "k", "v".to_string());
        assert_eq!(cache.get("s1", "k", 0), Some("v".to_string()));
    }

    #[tokio::test]
    async fn cache_invalidate_specific_keys() {
        let cache = SshCache::new();
        cache.put("s1", "a", "1".to_string());
        cache.put("s1", "b", "2".to_string());
        cache.invalidate("s1", &["a"]);
        assert_eq!(cache.get("s1", "a", 60), None);
        assert_eq!(cache.get("s1", "b", 60), Some("2".to_string()));
    }

    #[tokio::test]
    async fn cache_clear_session() {
        let cache = SshCache::new();
        cache.put("s1", "k1", "v1".to_string());
        cache.put("s1", "k2", "v2".to_string());
        cache.put("s2", "k1", "other".to_string());
        cache.clear_session("s1");
        assert_eq!(cache.get("s1", "k1", 60), None);
        assert_eq!(cache.get("s1", "k2", 60), None);
        assert_eq!(cache.get("s2", "k1", 60), Some("other".to_string()));
    }

    #[tokio::test]
    async fn cache_session_isolation() {
        let cache = SshCache::new();
        cache.put("s1", "key", "val1".to_string());
        cache.put("s2", "key", "val2".to_string());
        assert_eq!(cache.get("s1", "key", 60), Some("val1".to_string()));
        assert_eq!(cache.get("s2", "key", 60), Some("val2".to_string()));
    }
}
