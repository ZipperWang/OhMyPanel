use std::sync::Arc;
use tauri::Emitter;
use tokio::sync::Mutex as AsyncMutex;
use crate::db::HostKeyStore;
use crate::config::ConfigManager;
use crate::ssh::{self, SshManager};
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
    mgr.insert_session(session_id.clone(), session, app);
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
    // ponytail：获取锁设置超时；如果其他操作持锁 3 秒，则在本地强制断开
    match tokio::time::timeout(std::time::Duration::from_secs(3), ssh_mgr.lock()).await {
        Ok(mgr) => {
            mgr.cache.clear_session(session_id);
            let session = mgr.get_session(session_id).ok();
            drop(mgr);
            if let Some(ref s) = session {
                ssh::session_disconnect(s).await.ok();
            }
            let mgr = ssh_mgr.lock().await;
            mgr.remove_session(session_id);
            drop(mgr);
            // 关闭此会话的所有隧道
            tunnel_mgr.lock().await.close_session_tunnels(session_id).await;
            Ok(())
        }
        Err(_) => {
            eprintln!("ssh_disconnect: lock timeout, forcing session removal for {}", session_id);
            Ok(())
        }
    }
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
pub async fn ssh_read_file(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, path: &str) -> Result<String, String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_read_file(&session, path).await
}

#[tauri::command]
pub async fn ssh_write_file(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, path: &str, content: &str) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    ssh::session_write_file(&session, path, content).await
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

#[tauri::command]
pub async fn ssh_upload(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, remote_path: &str, data: Vec<u8>) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await;
    mgr.upload(session_id, remote_path, &data, &app).await
}

#[tauri::command]
pub async fn ssh_upload_chunk(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str, remote_path: &str, data: Vec<u8>, offset: u64) -> Result<(), String> {
    // ponytail：在 I/O 前释放 SshManager 锁；使用缓存的 SFTP 会话
    let session = { let mgr = ssh_mgr.lock().await; mgr.get_session(session_id)? };
    let sftp = ssh::session_open_sftp(&session).await?;
    use russh_sftp::protocol::OpenFlags;
    let mut file = if offset == 0 {
        sftp.create(remote_path).await
    } else {
        sftp.open_with_flags(remote_path, OpenFlags::WRITE).await
    }.map_err(|e| format!("Failed to open file: {}", e))?;
    use tokio::io::{AsyncSeekExt, AsyncWriteExt};
    if offset != 0 {
        file.seek(std::io::SeekFrom::Start(offset)).await.map_err(|e| e.to_string())?;
    }
    file.write_all(&data).await.map_err(|e| format!("Write failed: {}", e))?;
    file.shutdown().await.map_err(|e| format!("Failed to finalize: {}", e))?;
    Ok(())
}

#[tauri::command]
pub async fn ssh_sftp_reset(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, session_id: &str) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await;
    mgr.sftp_reset(session_id);
    Ok(())
}

#[tauri::command]
pub async fn ssh_upload_files_batch(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, files: Vec<(String, Vec<u8>)>) -> Result<u32, String> {
    // ponytail：在锁内获取会话，然后为所有 I/O 操作释放锁
    let session = { let mgr = ssh_mgr.lock().await; mgr.get_session(session_id)? };
    let sftp = ssh::session_open_sftp(&session).await?;
    let semaphore = Arc::new(tokio::sync::Semaphore::new(3));
    let mut handles = vec![];
    for (remote_path, data) in files {
        let sftp = sftp.clone(); let sem = semaphore.clone(); let app = app.clone(); let sid = session_id.to_string();
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire().await.unwrap();
            use tokio::io::AsyncWriteExt;
            let mut file = sftp.create(&remote_path).await.map_err(|e| format!("Failed to create {}: {}", remote_path, e))?;
            file.write_all(&data).await.map_err(|e| format!("Write failed for {}: {}", remote_path, e))?;
            file.shutdown().await.map_err(|e| format!("Finalize failed for {}: {}", remote_path, e))?;
            let _ = app.emit("upload-file-done", serde_json::json!({"sessionId": sid, "remotePath": remote_path}));
            Ok::<(), String>(())
        }));
    }
    let mut success = 0u32;
    for h in handles {
        match h.await {
            Ok(Ok(())) => success += 1,
            Ok(Err(e)) => { let _ = app.emit("upload-file-error", serde_json::json!({"error": e})); }
            Err(e) => { let _ = app.emit("upload-file-error", serde_json::json!({"error": e.to_string()})); }
        }
    }
    Ok(success)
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
    let mgr = ssh_mgr.lock().await;
    let session = mgr.get_session(session_id)?;
    if session.shell != ssh::RemoteShell::Posix {
        drop(mgr);
        let script = r#"
param([Uri]$url, $dest)
if ($url.Scheme -notin 'http','https') { throw 'Expected an HTTP or HTTPS URL' }
Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $dest"#;
        crate::windows::run(&session, script, &[url.into(), crate::windows::drive_path(dest)?], 300).await?;
        return Ok(());
    }
    mgr.download_file(session_id, url, dest, &app).await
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
    let local_str = local_path.to_string();
    // ponytail：获取会话后释放锁；传输期间不持有全局互斥锁
    let mgr = ssh_mgr.lock().await; let session = mgr.get_session(session_id)?; drop(mgr);
    // 创建用于支持暂停或停止的传输控制
    let ctrl = Arc::new(ssh::TransferControl { paused: std::sync::atomic::AtomicBool::new(false), stopped: std::sync::atomic::AtomicBool::new(false) });
    { let mgr = ssh_mgr.lock().await; *mgr.transfer_ctrl.lock().unwrap() = Some(ctrl.clone()); }
    let result = ssh::session_stream_file_to_local(&session, remote_path, &local_str, &app, session_id, ctrl).await;
    { let mgr = ssh_mgr.lock().await; *mgr.transfer_ctrl.lock().unwrap() = None; }
    result?;
    Ok(local_str)
}

#[tauri::command]
pub async fn ssh_save_pause(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await;
    if let Some(ctrl) = mgr.transfer_ctrl.lock().unwrap().as_ref() {
        ctrl.paused.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_save_resume(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await;
    if let Some(ctrl) = mgr.transfer_ctrl.lock().unwrap().as_ref() {
        ctrl.paused.store(false, std::sync::atomic::Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_save_stop(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await;
    if let Some(ctrl) = mgr.transfer_ctrl.lock().unwrap().as_ref() {
        ctrl.stopped.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_compress(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, paths: Vec<String>, output: &str, format: &str) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await;
    let session = mgr.get_session(session_id)?;
    if session.shell != ssh::RemoteShell::Posix {
        drop(mgr);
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
    mgr.compress(session_id, &paths, output, format, &app).await
}

#[tauri::command]
pub async fn ssh_extract(ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>, app: tauri::AppHandle, session_id: &str, archive_path: &str, dest_dir: &str) -> Result<(), String> {
    let mgr = ssh_mgr.lock().await;
    let session = mgr.get_session(session_id)?;
    if session.shell != ssh::RemoteShell::Posix {
        drop(mgr);
        let script = r#"
param($archive, $dest)
[void][IO.Directory]::CreateDirectory($dest)
& tar.exe -xf $archive -C $dest
if ($LASTEXITCODE) { throw "tar exited with code $LASTEXITCODE" }"#;
        crate::windows::run(&session, script, &[crate::windows::drive_path(archive_path)?, crate::windows::drive_path(dest_dir)?], 300).await?;
        return Ok(());
    }
    mgr.extract(session_id, archive_path, dest_dir, &app).await
}

#[tauri::command]
pub async fn ssh_reconnect(
    ssh_mgr: tauri::State<'_, Arc<AsyncMutex<SshManager>>>,
    tunnel_mgr: tauri::State<'_, Arc<AsyncMutex<TunnelManager>>>,
    app: tauri::AppHandle,
    session_id: &str,
) -> Result<(), String> {
    // 关闭此会话的所有隧道（旧连接即将被丢弃）
    tunnel_mgr.lock().await.close_session_tunnels(session_id).await;
    // ponytail：重连会修改 sessions 映射，因此断开或连接时需要短暂获取 mgr 锁
    let mgr = ssh_mgr.lock().await;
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
