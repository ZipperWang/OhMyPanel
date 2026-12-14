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
    let (prefix, _) = line.rsplit_once('%')?;
    let number = prefix.split_whitespace().next_back()?.parse::<f64>().ok()?;
    (0.0..=100.0).contains(&number).then_some(number)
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
        presented_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let server_public_key = presented_key.public_key();
        let accepted = self
            .expected_host_key
            .as_ref()
            .is_some_and(|expected| expected == &server_public_key);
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

#[derive(Clone)]
pub struct SshSession {
    pub shell: RemoteShell,
    terminal: bool,
    pub handle: Arc<Mutex<client::Handle<SshHandler>>>,
    pub input_tx: mpsc::Sender<Vec<u8>>,
    pub resize_tx: mpsc::Sender<(u32, u32)>,
    retired: Arc<AtomicBool>,
    pub connect_info: ConnectInfo,
    pub save_ctrl: Arc<std::sync::Mutex<std::sync::Weak<TransferControl>>>,
    preview_dir: Arc<tokio::sync::OnceCell<tempfile::TempDir>>,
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
#[derive(Default)]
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

#[derive(Clone)]
pub struct SshManager {
    sessions: Arc<std::sync::RwLock<HashMap<String, SshSession>>>,
    pub cache: Arc<SshCache>,
}

impl SshManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::default(),
            cache: Arc::new(SshCache::new()),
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
        let addr = (host.trim_matches(['[', ']']), port);
        let mut handle = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            client::connect(Arc::new(config), addr, handler),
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

    pub fn insert_session(&self, session_id: String, session: SshSession) {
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

    pub fn file_cache_key(&self, session_id: &str) -> Result<String, String> {
        let sessions = self.sessions.read().unwrap();
        let info = &sessions.get(session_id).ok_or("Session not found")?.connect_info;
        serde_json::to_string(&(info.host.to_lowercase(), info.port, &info.username)).map_err(|e| e.to_string())
    }

    pub fn remove_session(&self, session_id: &str) -> Option<SshSession> {
        self.sessions.write().unwrap().remove(session_id)
    }

    // 网络操作；无需锁
    pub async fn do_connect<R: tauri::Runtime>(
        session_id: String,
        host: String,
        port: u16,
        username: String,
        connection_id: Option<String>,
        password: Option<String>,
        key_path: Option<String>,
        trusted_host_key: Option<PublicKey>,
        app_handle: impl Into<Option<AppHandle<R>>>,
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
        let addr = (host.trim_matches(['[', ']']), port);
        // ponytail：TCP+SSH 握手超时 15 秒，防止无法访问服务器时无限等待
        let mut sh = match tokio::time::timeout(
            std::time::Duration::from_secs(15),
            client::connect(config, addr, handler),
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

        let (input_tx, mut input_rx) = mpsc::channel::<Vec<u8>>(256);
        let (resize_tx, mut resize_rx) = mpsc::channel::<(u32, u32)>(32);
        let app_handle = app_handle.into();
        let terminal = app_handle.is_some();
        let retired = Arc::new(AtomicBool::new(false));
        if let Some(app_handle) = app_handle {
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

            let inactive = retired.clone();
            tokio::spawn(async move {
                let mut decoder = encoding_rs::UTF_8.new_decoder_without_bom_handling();
                let reason = loop {
                    tokio::select! {
                        msg = channel.wait() => {
                            match msg {
                                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, ext: 1 }) => {
                                    if inactive.load(Ordering::Relaxed) { return; }
                                    let mut text = String::with_capacity(decoder.max_utf8_buffer_length(data.len()).unwrap());
                                    let _ = decoder.decode_to_string(&data, &mut text, false);
                                    if !text.is_empty() {
                                        let _ = app_handle.emit("ssh-output", serde_json::json!({
                                            "sessionId": session_id, "data": text,
                                        }));
                                    }
                                }
                                Some(ChannelMsg::Close) | Some(ChannelMsg::Eof) | None => break "Connection lost",
                                _ => {}
                            }
                        }
                        input = input_rx.recv() => {
                            let Some(data) = input else { return };
                            if channel.data(&mut Cursor::new(&data)).await.is_err() {
                                break "Send failed";
                            }
                        }
                        Some((cols, rows)) = resize_rx.recv() => {
                            let _ = channel.window_change(cols, rows, 0, 0).await;
                        }
                    }
                };
                if !inactive.load(Ordering::Relaxed) {
                    let _ = app_handle.emit("ssh-disconnected", serde_json::json!({
                        "sessionId": session_id, "reason": reason,
                    }));
                    if let Some(tm) = app_handle.try_state::<Arc<tokio::sync::Mutex<TunnelManager>>>() {
                        tm.lock().await.close_session_tunnels(&session_id).await;
                    }
                }
            });
        }
        let handle = Arc::new(Mutex::new(sh));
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
            terminal,
            handle,
            input_tx,
            resize_tx,
            retired,
            connect_info,
            save_ctrl: Arc::default(),
            preview_dir: Arc::default(),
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
        if terminal && session.input_tx.is_closed() {
            return Err("SSH shell closed during connection".into());
        }
        Ok(session)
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

    pub async fn reconnect(&self, session_id: &str, app_handle: AppHandle<impl tauri::Runtime>) -> Result<RemoteShell, String> {
        let previous = self.get_session(session_id)?;
        self.cache.clear_session(session_id);
        session_disconnect(&previous).await?;
        let info = previous.connect_info;
        let session = tokio::time::timeout(std::time::Duration::from_secs(40), Self::do_connect(
            session_id.into(), info.host, info.port, info.username, info.connection_id,
            info.password, info.key_path, Some(info.host_key), app_handle, info.cols, info.rows,
        )).await.map_err(|_| "Reconnect timed out (40s)")??;
        let shell = session.shell;
        {
            let mut sessions = self.sessions.write().unwrap();
            if let Some(current) = sessions.get_mut(session_id) {
                if Arc::ptr_eq(&current.handle, &previous.handle) {
                    *current = session;
                    return Ok(shell);
                }
            }
        }
        session_disconnect(&session).await?;
        Err("Reconnect cancelled".into())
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
pub const MAX_EDITABLE_FILE_SIZE: usize = 3 * 1024 * 1024;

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
    if buf.contains(&0) {
        return Err("NOT_UTF8_TEXT".into());
    }
    String::from_utf8(buf).map_err(|_| "NOT_UTF8_TEXT".into())
}

pub fn shell_arg(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub async fn session_file_operation(
    session: &SshSession, session_id: &str, command: String, operation: &str, app: &AppHandle<impl tauri::Runtime>,
) -> Result<(), String> {
    let mut channel = session_open_channel(session).await?;
    channel.exec(true, command).await.map_err(|e| format!("Exec failed: {e}"))?;
    let download = operation == "downloading";
    let event = if operation == "copying" { "copy-progress" } else { "archive-progress" };
    let duration = std::time::Duration::from_secs(if download { 3600 } else { 300 });
    let mut messages = String::new();
    let mut decoder = encoding_rs::UTF_8.new_decoder_without_bom_handling();
    let mut code = None;
    tokio::time::timeout(duration, async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, ext: 1 } => {
                    let mut text = String::with_capacity(decoder.max_utf8_buffer_length(data.len()).unwrap());
                    let _ = decoder.decode_to_string(&data, &mut text, false);
                    messages.push_str(&text);
                    if messages.len() > 8192 {
                        let mut start = messages.len() - 4096;
                        while !messages.is_char_boundary(start) { start += 1; }
                        messages.drain(..start);
                    }
                    if download {
                        if let Some(progress) = text.rsplit('\r').find_map(parse_curl_progress) {
                            let _ = app.emit("download-progress", serde_json::json!({
                                "sessionId": session_id, "progress": progress, "status": operation,
                            }));
                        }
                    } else if !text.trim().is_empty() {
                        let _ = app.emit(event, serde_json::json!({
                            "sessionId": session_id, "line": text.trim_end(), "status": operation,
                        }));
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
    }).await.map_err(|_| format!("Timed out while {operation}"))?;
    match code {
        Some(0) => Ok(()),
        Some(code) => Err(format!("{operation} failed (exit {code}): {}", messages.trim())),
        None => Err(format!("Connection closed while {operation}")),
    }
}

pub async fn session_delete_file(session: &SshSession, path: &str, is_dir: bool) -> Result<String, String> {
    session_delete_files_batch(session, &[path.into()], is_dir).await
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
    let args = paths.iter().map(|path| shell_arg(path)).collect::<Vec<_>>().join(" ");
    let cmd = if is_dir { format!("rm -rfv -- {args}") } else { format!("rm -fv -- {args}") };
    let (stdout, stderr, code) = session_exec_with_output(session, &cmd, 60).await?;
    if code != 0 { return Err(format!("Delete failed (exit {code}): {}", stderr.trim())); }
    Ok(stdout)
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
    let args = sources.iter().map(|src| shell_arg(src)).collect::<Vec<_>>().join(" ");
    let action = if is_move { "mv" } else { "cp -R" };
    let cmd = format!("{action} -- {args} {}", shell_arg(dest_dir));
    let (stdout, stderr, code) = session_exec_with_output(session, &cmd, 300).await?;
    if code != 0 { return Err(format!("{action} failed (exit {code}): {}", stderr.trim())); }
    Ok(stdout)
}

pub async fn session_copy_file(session: &SshSession, session_id: &str, src: &str, dst: &str, app_handle: &AppHandle) -> Result<(), String> {
    if session.shell != RemoteShell::Posix {
        windows::run(session, "[IO.File]::Copy($args[0], $args[1], $true)", &[windows::drive_path(src)?, windows::drive_path(dst)?], 300).await?;
        return Ok(());
    }
    let cmd = format!("cp -vT -- {} {}", shell_arg(src), shell_arg(dst));
    session_file_operation(session, session_id, cmd, "copying", app_handle).await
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
    let cmd = format!("cp -rvT -- {} {}", shell_arg(src), shell_arg(dst));
    session_file_operation(session, session_id, cmd, "copying", app_handle).await
}

pub async fn session_set_permissions(session: &SshSession, path: &str, mode: &str) -> Result<(), String> {
    session_set_permissions_batch(session, &[path.into()], mode).await
}

pub async fn session_set_permissions_batch(session: &SshSession, paths: &[String], mode: &str) -> Result<(), String> {
    if paths.is_empty() { return Ok(()); }
    if !(3..=4).contains(&mode.len()) || !mode.bytes().all(|digit| matches!(digit, b'0'..=b'7')) {
        return Err("Expected an octal permission mode".into());
    }
    let args = paths.iter().map(|p| shell_arg(p)).collect::<Vec<_>>().join(" ");
    let cmd = format!("chmod {mode} -- {args}");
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
    let dir = shell_arg(path);
    let cmd = format!(
        "df -B1 -- {dir} | tail -1 | awk '{{print $4}}'; echo '---'; \
         if [ -w {dir} ] && [ -x {dir} ]; then echo OK; else echo DENIED; fi; \
         echo '---'; find {dir} -maxdepth 1 -mindepth 1 -printf '%f|%y\\n'"
    );
    let (stdout, stderr, code) = session_exec_with_output(session, &cmd, 15).await?;
    if code != 0 { return Err(format!("Directory check failed: {}", stderr.trim())); }
    Ok(stdout)
}

pub async fn session_read_file_bytes(session: &SshSession, path: &str) -> Result<Vec<u8>, String> {
    use tokio::io::AsyncReadExt;
    let sftp = session_open_sftp(session).await?;
    let mut file = sftp.open(path).await.map_err(|e| format!("Failed to open remote file: {}", e))?;
    let mut content = Vec::new();
    file.read_to_end(&mut content).await.map_err(|e| format!("Failed to read remote file: {}", e))?;
    Ok(content)
}

pub async fn session_stream_file_to_local(
    session: &SshSession, remote_path: &str, local_path: &std::path::Path,
    app_handle: &AppHandle<impl tauri::Runtime>, session_id: &str, ctrl: Option<&TransferControl>,
) -> Result<(), String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let sftp = session_open_sftp(session).await?;
    let mut file = sftp.open(remote_path).await.map_err(|e| format!("Failed to open remote file: {e}"))?;
    let expected = file.metadata().await.ok().and_then(|meta| meta.size);
    let parent = local_path.parent().ok_or("Invalid local path")?;
    let (output, temp_path) = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| format!("Failed to create temporary file: {e}"))?.into_parts();
    let mut out = tokio::fs::File::from_std(output);
    let mut buf = vec![0u8; 256 * 1024];
    let mut sent = 0u64;
    let mut last_event = None;
    loop {
        if let Some(ctrl) = ctrl {
            while ctrl.paused.load(Ordering::Relaxed) && !ctrl.stopped.load(Ordering::Relaxed) {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            if ctrl.stopped.load(Ordering::Relaxed) {
                return Err("Transfer stopped".into());
            }
        }
        let n = file.read(&mut buf).await.map_err(|e| format!("Read failed: {e}"))?;
        if n == 0 { break; }
        out.write_all(&buf[..n]).await.map_err(|e| format!("Write failed: {e}"))?;
        sent += n as u64;
        if ctrl.is_some() && (last_event.is_none_or(|t: std::time::Instant| t.elapsed().as_millis() >= 100) || expected == Some(sent)) {
            last_event = Some(std::time::Instant::now());
            let _ = app_handle.emit("save-local-progress", serde_json::json!({
                "sessionId": session_id, "uploaded": sent, "total": expected.unwrap_or(0)
            }));
        }
    }
    if expected.is_some_and(|size| size != sent) {
        return Err("Remote file size changed during download".into());
    }
    out.flush().await.map_err(|e| format!("Flush failed: {e}"))?;
    out.sync_all().await.map_err(|e| format!("Sync failed: {e}"))?;
    drop(out);
    if ctrl.is_some_and(|c| c.stopped.load(Ordering::Relaxed)) {
        return Err("Transfer stopped".into());
    }
    temp_path.persist(local_path).map_err(|e| format!("Failed to save file: {e}"))?;
    Ok(())
}

pub async fn session_download_to_local(session: &SshSession, remote_path: &str, file_name: &str, app_handle: &AppHandle, session_id: &str) -> Result<String, String> {
    let extension = file_name.rsplit_once('.').ok_or("Missing image extension")?.1.to_ascii_lowercase();
    if !matches!(extension.as_str(), "png" | "jpg" | "jpeg" | "gif" | "bmp" | "webp" | "svg" | "ico" | "tiff" | "tif") {
        return Err("Unsupported image format".into());
    }
    let dir = session.preview_dir.get_or_try_init(|| async {
        tempfile::Builder::new().prefix("ohmypanel-preview-").tempdir()
    }).await.map_err(|e| format!("Failed to create preview directory: {e}"))?;
    let local_path = dir.path().join(format!("{}.{}", uuid::Uuid::new_v4(), extension));
    session_stream_file_to_local(session, remote_path, &local_path, app_handle, session_id, None).await?;
    open::that(&local_path).map_err(|e| format!("Failed to open image: {e}"))?;
    Ok(local_path.to_string_lossy().into_owned())
}

// ===== Free functions for session-level operations (no manager lock required) =====

pub async fn session_open_channel(session: &SshSession) -> Result<russh::Channel<client::Msg>, String> {
    if session.retired.load(Ordering::Relaxed) || (session.terminal && session.input_tx.is_closed()) {
        return Err("SSH session disconnected".into());
    }
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        session.handle.lock().await.channel_open_session().await
    }).await.map_err(|_| "Opening SSH channel timed out")?
        .map_err(|e| format!("Failed to open SSH channel: {e}"))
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
                        if !session.terminal && stdout.len()+stderr.len()+data.len()>4*1024*1024 {
                            return Err("Agent command output exceeds 4 MiB".into());
                        }
                        stdout.extend_from_slice(&data);
                    }
                    Some(ChannelMsg::ExtendedData { data, ext }) => {
                        if ext == 1 {
                            if !session.terminal && stdout.len()+stderr.len()+data.len()>4*1024*1024 {
                                return Err("Agent command output exceeds 4 MiB".into());
                            }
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
    if session.retired.swap(true, Ordering::Relaxed) { return Ok(()); }
    if let Some(ctrl) = session.save_ctrl.lock().unwrap().upgrade() {
        ctrl.stopped.store(true, Ordering::Relaxed);
    }
    let h = session.handle.clone();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let h = h.lock().await;
        let _ = h.disconnect(russh::Disconnect::ByApplication, "", "en").await;
    }).await;
    Ok(())
}

#[cfg(test)]
#[path = "../tests/ssh/regression.rs"]
mod regression;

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
        assert!(handler.check_server_key(&trusted.clone().into()).await.unwrap());
        assert!(!handler.check_server_key(&changed.clone().into()).await.unwrap());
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
        assert!(!handler.check_server_key(&presented.clone().into()).await.unwrap());
        let error = host_key_verification_error("host", 22, None, &check).unwrap();
        assert!(error.contains("\"kind\":\"unknown\""));
        assert!(error.contains(&presented.fingerprint(Default::default()).to_string()));
    }

    // ===== parse_curl_progress =====

    #[test]
    fn parse_curl_progress_percentage() {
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
