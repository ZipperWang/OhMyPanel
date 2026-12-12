use std::sync::Arc;
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;
use crate::db::HostKeyStore;
use crate::config::ConfigManager;
use crate::ssh::{self, shell_arg, SshManager};
use crate::server;
use crate::tunnel::TunnelManager;
use crate::DbPool;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedKeyResult {
    pub key_path: String,
    pub auth_type: String,
}

#[tauri::command]
pub async fn ssh_connect(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>,
    db: tauri::State<'_, DbPool>,
    app: tauri::AppHandle,
    config: serde_json::Value,
) -> Result<String, String> {
    let session_id = uuid::Uuid::new_v4().to_string();
    let host = config["host"].as_str().unwrap_or("").to_string();
    let port_value = config["port"].as_u64().unwrap_or(22);
    let port = u16::try_from(port_value).map_err(|_| "Invalid SSH port".to_string())?;
    if port == 0 {
        return Err("Invalid SSH port".to_string());
    }
    let mut username = config["username"].as_str().unwrap_or("").to_string();
    let connection_id = config["connectionId"].as_str().map(|s| s.to_string());
    let mut password = config["password"].as_str().map(|s| s.to_string());
    let mut key_path = config["keyPath"].as_str().map(|s| s.to_string());
    let cols = config["cols"].as_u64().unwrap_or(80) as u32;
    let rows = config["rows"].as_u64().unwrap_or(24) as u32;
    if let Some(id) = connection_id.as_deref() {
        let saved = {
            let conn = db.lock().map_err(|_| "Connection database is unavailable".to_string())?;
            ConfigManager::get(&conn, id)?
                .ok_or_else(|| "Connection not found".to_string())?
        };
        if !saved.host.eq_ignore_ascii_case(&host) || saved.port != port {
            return Err("Saved connection endpoint does not match the SSH request".to_string());
        }
        username = saved.username;
        match saved.auth_type.as_str() {
            "password" => {
                password = saved.password;
                key_path = None;
            }
            "key" | "managed_key" => {
                password = None;
                key_path = saved.key_path;
            }
            "managed_key_password" => {
                password = saved.password;
                key_path = saved.key_path;
            }
            _ => return Err("Saved connection has an unsupported authentication mode".to_string()),
        }
    }
    let trusted_host_key = {
        let conn = db.lock().map_err(|_| "SSH host key database is unavailable".to_string())?;
        HostKeyStore::get(&conn, &host, port)?
    }
    .map(|record| {
        russh::keys::parse_public_key_base64(&record.key_base64)
            .map_err(|e| format!("Stored SSH host key is invalid: {}", e))
    })
    .transpose()?;
    // ponytail：网络操作不持有锁；仅在插入会话时短暂获取锁
    let session = SshManager::do_connect(
        session_id.clone(),
        host,
        port,
        username,
        connection_id,
        password,
        key_path,
        trusted_host_key,
        app.clone(),
        cols,
        rows,
    )
    .await?;
    let mgr = ssh_mgr.lock().await;
    mgr.insert_session(session_id.clone(), session);
    drop(mgr);
    Ok(session_id)
}

/// After a successful password bootstrap, create (or reuse) an app-managed
/// Ed25519 key, install it for the connected account, and update the saved
/// connection policy.
#[tauri::command]
pub async fn ssh_provision_managed_key(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>,
    db: tauri::State<'_, DbPool>,
    session_id: &str,
    connection_id: &str,
) -> Result<ManagedKeyResult, String> {
    if connection_id.is_empty()
        || connection_id.len() > 128
        || !connection_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Invalid connection id".to_string());
    }

    let connection = {
        let conn = db.lock().map_err(|_| "Connection database is unavailable".to_string())?;
        ConfigManager::get(&conn, connection_id)?
            .ok_or_else(|| "Connection not found".to_string())?
    };
    let (session, cache) = {
        let mgr = ssh_mgr.lock().await;
        (mgr.get_session(session_id)?, mgr.cache.clone())
    };
    let actual = &session.connect_info;
    if session.shell != ssh::RemoteShell::Posix {
        return Err("Use the saved Windows password or select an existing SSH key".into());
    }
    if !actual.host.eq_ignore_ascii_case(&connection.host)
        || actual.port != connection.port
        || actual.username != connection.username
    {
        return Err("The active SSH session does not match this saved connection".to_string());
    }

    let mut key_dir = crate::db::db_dir();
    key_dir.push("keys");
    std::fs::create_dir_all(&key_dir)
        .map_err(|e| format!("Failed to create managed key directory: {}", e))?;
    let key_path = key_dir.join(format!("{}.ed25519", connection_id));
    let public_key_openssh = if key_path.exists() {
        let key = crate::ssh::load_secret_key_protected(&key_path.to_string_lossy())?;
        let mut public = key.public_key().clone();
        public.set_comment(format!("ohmypanel:{}", connection_id));
        public
            .to_openssh()
            .map_err(|e| format!("Failed to encode managed public key: {}", e))?
    } else {
        let generated = crate::server::generate_ssh_keypair("ed25519", &key_path)?;
        format!("{} ohmypanel:{}", generated.public_key_openssh, connection_id)
    };

    crate::server::deploy_ssh_pubkey(&session, &cache, session_id, &public_key_openssh).await?;
    let is_root = connection.username == "root";
    let key_path_string = key_path.to_string_lossy().into_owned();
    SshManager::verify_credentials(
        &connection.host,
        connection.port,
        &connection.username,
        if is_root { None } else { connection.password.as_deref() },
        Some(&key_path_string),
        &actual.host_key,
    )
    .await
    .map_err(|e| format!(
        "Managed key was installed but independent login verification failed; saved credentials were not changed: {}",
        e
    ))?;
    {
        let conn = db.lock().map_err(|_| "Connection database is unavailable".to_string())?;
        ConfigManager::set_managed_key(&conn, connection_id, &key_path_string, is_root)?;
    }
    {
        let mgr = ssh_mgr.lock().await;
        mgr.update_session_auth(
            session_id,
            if is_root { None } else { connection.password.clone() },
            Some(key_path_string.clone()),
        )?;
    }

    Ok(ManagedKeyResult {
        key_path: key_path_string,
        auth_type: if is_root { "managed_key" } else { "managed_key_password" }.to_string(),
    })
}

#[tauri::command]
pub fn ssh_trust_host_key(
    db: tauri::State<'_, DbPool>,
    host: &str,
    port: u16,
    key_base64: &str,
    replace: bool,
) -> Result<(), String> {
    let conn = db.lock().map_err(|_| "SSH host key database is unavailable".to_string())?;
    HostKeyStore::trust(&conn, host, port, key_base64, replace)?;
    Ok(())
}

#[tauri::command]
pub async fn ssh_input(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>,
    session_id: &str,
    data: &str,
) -> Result<(), String> {
    // ponytail：快速提取会话，在网络操作前释放锁
    let mgr = ssh_mgr.lock().await;
    let _session = mgr.get_session(session_id)?;
    drop(mgr);
    _session.input_tx.send(data.as_bytes().to_vec()).await.map_err(|_| "Failed to send input".to_string())
}

#[tauri::command]
pub async fn ssh_resize(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>,
    session_id: &str,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await;
    let _session = mgr.get_session(session_id)?;
    drop(mgr);
    _session.resize_tx.send((cols, rows)).await.map_err(|_| "Failed to send resize".to_string())
}

#[tauri::command]
pub async fn ssh_disconnect(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>,
    tunnel_mgr: tauri::State<'_, Arc<AsyncMutex<TunnelManager>>>,
    session_id: &str,
) -> Result<(), String> {
    let session = {
        let mgr = ssh_mgr.lock().await;
        mgr.cache.clear_session(session_id);
        mgr.remove_session(session_id)
    };
    if let Some(session) = session {
        ssh::session_disconnect(&session).await?;
    }
    tunnel_mgr.lock().await.close_session_tunnels(session_id).await;
    Ok(())
}

#[tauri::command]
pub async fn ssh_get_shell(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str) -> Result<ssh::RemoteShell, String> {
    Ok(ssh_mgr.lock().await.get_session(session_id)?.shell)
}

#[tauri::command]
pub async fn ssh_get_cwd(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str) -> Result<String, String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_open_sftp(&session).await?.canonicalize(".").await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ssh_list_dir(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, path: &str) -> Result<String, String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_list_dir(&session, path).await
}

#[tauri::command]
pub async fn ssh_stat_file(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, path: &str) -> Result<serde_json::Value, String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_stat_file(&session, path).await
}

#[tauri::command]
pub async fn ssh_read_file(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, path: &str,
) -> Result<(String, String), String> {
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    let content = ssh::session_read_file(&session, path).await?;
    let revision = format!("{:x}", Sha256::digest(content.as_bytes()));
    Ok((content, revision))
}

#[tauri::command]
pub async fn ssh_write_file(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, path: &str,
    content: &str, expected_revision: Option<&str>,
) -> Result<String, String> {
    use russh_sftp::protocol::{FileAttributes, OpenFlags};
    use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
    if content.len() > ssh::MAX_EDITABLE_FILE_SIZE {
        return Err("Content exceeds the 3 MB editing limit".into());
    }
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    let sftp = ssh::session_open_sftp(&session).await?;
    let flags = if expected_revision.is_some() {
        OpenFlags::READ | OpenFlags::WRITE
    } else {
        OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE
    };
    let mut file = sftp.open_with_flags(path, flags).await.map_err(|e| format!("Failed to open file: {e}"))?;
    let mut original = Vec::new();
    if let Some(expected) = expected_revision {
        (&mut file).take(ssh::MAX_EDITABLE_FILE_SIZE as u64 + 1).read_to_end(&mut original)
            .await.map_err(|e| format!("Failed to check remote file: {e}"))?;
        if original.len() > ssh::MAX_EDITABLE_FILE_SIZE || original.contains(&0) || std::str::from_utf8(&original).is_err() {
            return Err("NOT_UTF8_TEXT".into());
        }
        let current = format!("{:x}", Sha256::digest(&original));
        if current != expected { return Err(format!("FILE_CHANGED:{current}")); }
        file.rewind().await.map_err(|e| e.to_string())?;
    }
    file.write_all(content.as_bytes()).await.map_err(|e| format!("Write failed: {e}"))?;
    file.flush().await.map_err(|e| format!("Flush failed: {e}"))?;
    if original.len() > content.len() {
        let mut attrs = FileAttributes::empty();
        attrs.size = Some(content.len() as u64);
        file.set_metadata(attrs).await.map_err(|e| format!("Resize failed: {e}"))?;
    }
    file.shutdown().await.map_err(|e| format!("Failed to finalize file: {e}"))?;
    Ok(format!("{:x}", Sha256::digest(content.as_bytes())))
}

#[tauri::command]
pub async fn ssh_delete_file(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, path: &str, is_dir: bool) -> Result<String, String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_delete_file(&session, path, is_dir).await
}

#[tauri::command]
pub async fn ssh_delete_files_batch(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, paths: Vec<String>, is_dir: bool) -> Result<String, String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_delete_files_batch(&session, &paths, is_dir).await
}

#[tauri::command]
pub async fn ssh_create_dir(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, path: &str) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_create_dir(&session, path).await
}

#[tauri::command]
pub async fn ssh_rename_file(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, old_path: &str, new_path: &str) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_rename_file(&session, old_path, new_path).await
}

#[tauri::command]
pub async fn ssh_rename_files_batch(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, renames: Vec<(String, String)>) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_rename_files_batch(&session, &renames).await
}

#[tauri::command]
pub async fn ssh_copy_files_batch(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, sources: Vec<String>, dest_dir: &str, is_move: bool) -> Result<String, String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_copy_files_batch(&session, &sources, dest_dir, is_move).await
}

#[tauri::command]
pub async fn ssh_set_permissions_batch(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, paths: Vec<String>, mode: &str) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_set_permissions_batch(&session, &paths, mode).await
}

#[tauri::command]
pub async fn ssh_copy_file(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, src: &str, dst: &str) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_copy_file(&session, session_id, src, dst, &app).await
}

#[tauri::command]
pub async fn ssh_copy_dir(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, src: &str, dst: &str) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_copy_dir(&session, session_id, src, dst, &app).await
}

#[tauri::command]
pub async fn ssh_set_permissions(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, path: &str, mode: &str) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_set_permissions(&session, path, mode).await
}

#[tauri::command]
pub async fn ssh_check_space(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, path: &str) -> Result<String, String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_check_space(&session, path).await
}

fn upload_directory(path: &str) -> Result<&str, String> {
    let (parent, name) = path.rsplit_once('/').ok_or("Missing upload directory")?;
    let id = name.strip_prefix(".ohmypanel-").and_then(|part| part.strip_suffix(".part"))
        .ok_or("Invalid upload filename")?;
    uuid::Uuid::parse_str(id).map_err(|_| "Invalid upload ID")?;
    if !path.starts_with('/') || path.contains('\0') { return Err("Invalid upload path".into()); }
    Ok(if parent.is_empty() { "/" } else { parent })
}

#[tauri::command]
pub async fn ssh_upload_chunk(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    use base64::Engine;
    use russh_sftp::protocol::OpenFlags;
    use tokio::io::{AsyncSeekExt, AsyncWriteExt};
    let headers = request.headers();
    let session_id = headers.get("x-session-id").and_then(|v| v.to_str().ok()).ok_or("Missing session ID")?;
    let encoded = headers.get("x-upload-path").ok_or("Missing upload path")?;
    let path = base64::engine::general_purpose::STANDARD.decode(encoded.as_bytes()).map_err(|e| e.to_string())?;
    let temp_path = std::str::from_utf8(&path).map_err(|e| e.to_string())?;
    upload_directory(temp_path)?;
    let offset = headers.get("x-offset").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok())
        .ok_or("Invalid upload offset")?;
    let fallback: Vec<u8>;
    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.as_slice(),
        tauri::ipc::InvokeBody::Json(value) => {
            fallback = serde::Deserialize::deserialize(value).map_err(|e: serde_json::Error| e.to_string())?;
            &fallback
        }
    };
    if data.len() > 1024 * 1024 { return Err("Upload chunk too large".into()); }
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    let sftp = ssh::session_open_sftp(&session).await?;
    let mut flags = OpenFlags::WRITE;
    if offset == 0 { flags |= OpenFlags::CREATE; }
    let mut file = sftp.open_with_flags(temp_path, flags).await.map_err(|e| format!("Open failed: {e}"))?;
    if offset != 0 {
        file.seek(std::io::SeekFrom::Start(offset)).await.map_err(|e| e.to_string())?;
    }
    file.write_all(data).await.map_err(|e| format!("Write failed: {e}"))?;
    file.shutdown().await.map_err(|e| format!("Failed to finalize: {e}"))
}

#[tauri::command]
pub async fn ssh_finish_upload(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str,
    temp_path: &str, remote_path: &str, size: u64, batch: bool, overwrite: bool,
) -> Result<(), String> {
    let dir = upload_directory(temp_path)?;
    let (parent, name) = remote_path.rsplit_once('/').ok_or("Invalid destination")?;
    if parent != temp_path.rsplit_once('/').unwrap().0 || matches!(name, "" | "." | "..") || temp_path == remote_path {
        return Err("Invalid upload destination".into());
    }
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    let sftp = ssh::session_open_sftp(&session).await?;
    let meta = sftp.symlink_metadata(temp_path).await.map_err(|e| e.to_string())?;
    if meta.is_symlink() || meta.size != Some(size) {
        return Err("Incomplete upload".into());
    }
    if !batch && !overwrite {
        return sftp.rename(temp_path, remote_path).await.map_err(|e| format!("Cannot create {name}: {e}"));
    }
    if session.shell == ssh::RemoteShell::Posix {
        let temp = shell_arg(temp_path);
        let dest = shell_arg(remote_path);
        let cmd = if batch {
            format!("tar --no-same-owner --keep-old-files -xf {temp} -C {}", shell_arg(dir))
        } else {
            format!("if [ -e {dest} ]; then cp -T -- {temp} {dest}; else mv -T -- {temp} {dest}; fi")
        };
        let (_, stderr, code) = ssh::session_exec_with_output(&session, &cmd, 300).await?;
        if code != 0 { return Err(format!("Failed to save upload (exit {code}): {}", stderr.trim())); }
        let _ = sftp.remove_file(temp_path).await;
    } else {
        if batch { return Err("Unsupported upload batch".into()); }
        let script = r#"
param($source, $target)
if ([IO.File]::Exists($target)) { [IO.File]::Replace($source, $target, $null) }
else { [IO.File]::Move($source, $target) }"#;
        crate::windows::run(&session, script, &[
            crate::windows::drive_path(temp_path)?, crate::windows::drive_path(remote_path)?,
        ], 300).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_discard_upload(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, temp_path: &str,
) -> Result<(), String> {
    upload_directory(temp_path)?;
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    let sftp = ssh::session_open_sftp(&session).await?;
    sftp.remove_file(temp_path).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ssh_sftp_reset(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str) -> Result<(), String> {
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    *session.sftp_cache.lock().await = None;
    Ok(())
}

#[tauri::command]
pub async fn ssh_create_dirs_batch(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, paths: Vec<String>) -> Result<(), String> {
    // ponytail：在执行 SSH 命令前释放锁
    let session = { let mgr = ssh_mgr.lock().await; mgr.get_session(session_id)? };
    if paths.is_empty() { return Ok(()); }
    if session.shell != ssh::RemoteShell::Posix {
        let dirs = paths.iter().map(|path| crate::windows::drive_path(path)).collect::<Result<Vec<_>, _>>()?;
        crate::windows::run(&session, "foreach ($dir in $args) { [void][IO.Directory]::CreateDirectory($dir) }", &dirs, 30).await?;
        return Ok(());
    }
    let escaped: Vec<String> = paths.iter().map(|p| format!("'{}'", p.replace('\'', "'\\''"))).collect();
    let cmd = format!("mkdir -p {}", escaped.join(" "));
    let (_, stderr, exit_code) = ssh::session_exec_with_output(&session, &cmd, 30).await?;
    if exit_code != 0 { return Err(format!("mkdir -p failed: {}", stderr)); }
    Ok(())
}

// ponytail：执行任意 SSH 命令；用于批量上传后的 tar 解压
#[tauri::command]
pub async fn ssh_exec(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, command: &str) -> Result<(String, String, i32), String> {
    let session = { let mgr = ssh_mgr.lock().await; mgr.get_session(session_id)? };
    ssh::session_exec_with_output(&session, command, 60).await
}

#[tauri::command]
pub async fn ssh_download_file(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, url: &str, dest: &str) -> Result<(), String> {
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    if session.shell != ssh::RemoteShell::Posix {
        let script = r#"
param([Uri]$url, $dest)
if ($url.Scheme -notin 'http','https') { throw 'Expected an HTTP or HTTPS URL' }
$tmp = [IO.Path]::Combine([IO.Path]::GetDirectoryName($dest), [IO.Path]::GetRandomFileName())
try {
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $tmp
    if ([IO.File]::Exists($dest)) { [IO.File]::Replace($tmp, $dest, $null) }
    else { [IO.File]::Move($tmp, $dest) }
} finally {
    [IO.File]::Delete($tmp)
}"#;
        crate::windows::run(&session, script, &[url.into(), crate::windows::drive_path(dest)?], 300).await?;
        return Ok(());
    }
    let target = tauri::Url::parse(url).map_err(|_| "Invalid URL")?;
    if !matches!(target.scheme(), "http" | "https") { return Err("Expected an HTTP or HTTPS URL".into()); }
    let parent = dest.rsplit_once('/').ok_or("Invalid download path")?.0;
    let cmd = format!(
        r#"tmp=$(mktemp -- {}) || exit 1
trap 'rm -f -- "$tmp"' EXIT
curl --proto '=http,https' -fLS# -o "$tmp" -- {} && mv -fT -- "$tmp" {}"#,
        shell_arg(&format!("{parent}/.ohmypanel-XXXXXXXX")), shell_arg(url), shell_arg(dest),
    );
    ssh::session_file_operation(&session, session_id, cmd, "downloading", &app).await
}

#[tauri::command]
pub async fn ssh_download_to_local(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, remote_path: &str, file_name: &str) -> Result<String, String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_download_to_local(&session, remote_path, file_name, &app, session_id).await
}

#[tauri::command]
pub async fn ssh_save_as_local(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, remote_path: &str, file_name: &str) -> Result<String, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<tauri_plugin_dialog::FilePath>>();
    let dialog = app.dialog().file();
    dialog.set_file_name(file_name).save_file(move |path| { let _ = tx.send(path); });
    let local_path = match rx.await.map_err(|_| "Dialog cancelled")? {
        Some(p) => p,
        None => return Err("Save cancelled".to_string()),
    };
    let local_path = local_path.into_path().map_err(|e| e.to_string())?;
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    let ctrl = Arc::new(ssh::TransferControl::default());
    {
        let mut active = session.save_ctrl.lock().unwrap();
        if active.upgrade().is_some() { return Err("A download is already active".into()); }
        *active = Arc::downgrade(&ctrl);
    }
    ssh::session_stream_file_to_local(&session, remote_path, &local_path, &app, session_id, Some(&ctrl)).await?;
    Ok(local_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn ssh_save_control(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, action: &str,
) -> Result<(), String> {
    use std::sync::atomic::Ordering;
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    if let Some(ctrl) = session.save_ctrl.lock().unwrap().upgrade() {
        match action {
            "pause" => ctrl.paused.store(true, Ordering::Relaxed),
            "resume" => ctrl.paused.store(false, Ordering::Relaxed),
            "stop" => ctrl.stopped.store(true, Ordering::Relaxed),
            _ => return Err("Invalid transfer action".into()),
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_compress(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, paths: Vec<String>, output: &str, format: &str) -> Result<(), String> {
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    if session.shell != ssh::RemoteShell::Posix {
        if paths.is_empty() { return Err("No paths to compress".into()); }
        let mut args = vec![crate::windows::drive_path(output)?];
        for path in paths { args.push(crate::windows::drive_path(&path)?); }
        let script = r#"
param($output)
$dir = [IO.Path]::GetDirectoryName($args[0])
$names = @(foreach ($path in $args) {
    if ([IO.Path]::GetDirectoryName($path) -ne $dir -or $path -eq $output) { throw 'Invalid archive source' }
    [IO.Path]::GetFileName($path)
})
& tar.exe -caf $output -C $dir -- @names
if ($LASTEXITCODE) { throw "tar exited with code $LASTEXITCODE" }"#;
        crate::windows::run(&session, script, &args, 300).await?;
        return Ok(());
    }
    let (parent, _) = paths.first().and_then(|path| path.rsplit_once('/')).ok_or("No archive sources")?;
    let mut names = Vec::with_capacity(paths.len());
    for path in &paths {
        let (dir, name) = path.rsplit_once('/').ok_or("Invalid archive source")?;
        if dir != parent || name.is_empty() || matches!(name, "." | "..") || path == output {
            return Err("Invalid archive source".into());
        }
        names.push(shell_arg(name));
    }
    let tool = match format {
        "zip" => "zip -r",
        "tar.gz" => "tar -czvf",
        "tar.bz2" => "tar -cjvf",
        "tar.xz" => "tar -cJvf",
        "tar" => "tar -cvf",
        _ => return Err(format!("Unsupported archive format: {format}")),
    };
    let dir = if parent.is_empty() { "/" } else { parent };
    let cmd = format!("cd {} && {tool} {} -- {}", shell_arg(dir), shell_arg(output), names.join(" "));
    ssh::session_file_operation(&session, session_id, cmd, "compressing", &app).await
}

#[tauri::command]
pub async fn ssh_extract(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, archive_path: &str, dest_dir: &str) -> Result<(), String> {
    let session = ssh_mgr.lock().await.get_session(session_id)?;
    if session.shell != ssh::RemoteShell::Posix {
        let script = r#"
param($archive, $dest)
[void][IO.Directory]::CreateDirectory($dest)
& tar.exe -xf $archive -C $dest
if ($LASTEXITCODE) { throw "tar exited with code $LASTEXITCODE" }"#;
        crate::windows::run(&session, script, &[crate::windows::drive_path(archive_path)?, crate::windows::drive_path(dest_dir)?], 300).await?;
        return Ok(());
    }
    let dest = shell_arg(dest_dir);
    let archive = shell_arg(archive_path);
    let cmd = if archive_path.to_ascii_lowercase().ends_with(".zip") {
        format!("mkdir -p -- {dest} && unzip -o {archive} -d {dest}")
    } else {
        format!("mkdir -p -- {dest} && tar -xvf {archive} -C {dest}")
    };
    ssh::session_file_operation(&session, session_id, cmd, "extracting", &app).await
}

#[tauri::command]
pub async fn ssh_reconnect(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>,
    tunnel_mgr: tauri::State<'_, Arc<AsyncMutex<TunnelManager>>>,
    app: tauri::AppHandle,
    session_id: &str,
) -> Result<ssh::RemoteShell, String> {
    tunnel_mgr.lock().await.close_session_tunnels(session_id).await;
    let mgr = ssh_mgr.lock().await.clone();
    mgr.reconnect(session_id, app).await
}

#[tauri::command]
pub async fn ssh_generate_keypair(
    app: tauri::AppHandle,
    algorithm: String,
) -> Result<server::SshKeyPair, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<tauri_plugin_dialog::FilePath>>();
    let dialog = app.dialog().file();
    dialog
        .set_file_name(format!("id_{}", algorithm))
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    let local_path = match rx.await.map_err(|_| "Dialog cancelled")? {
        Some(p) => p,
        None => return Err("Save cancelled".to_string()),
    };
    let local_path = local_path
        .into_path()
        .map_err(|_| "Private key must be saved to a local file".to_string())?;
    tokio::task::spawn_blocking(move || server::generate_ssh_keypair(&algorithm, &local_path))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}
