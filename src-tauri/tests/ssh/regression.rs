use super::*;
use crate::commands::ssh::{ssh_discard_upload, ssh_finish_upload, ssh_read_file, ssh_write_file};
use base64::Engine;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use tauri::Listener;

#[cfg(target_env = "msvc")]
#[link(name = "resource", kind = "static", modifiers = "-bundle")]
extern "C" {}

#[test]
fn quotes_remote_paths_and_parses_real_progress_lines() {
    assert_eq!(shell_arg("/tmp/it's here"), "'/tmp/it'\\''s here'");
    assert_eq!(parse_curl_progress("#####              68.2%"), Some(68.2));
    assert_eq!(parse_curl_progress("################ 100%"), Some(100.0));
    assert_eq!(parse_curl_progress("123%"), None);
    assert_eq!(parse_curl_progress("#=#=#"), None);
}

#[tokio::test]
#[ignore = "需要Python和AsyncSSH"]
async fn loopback_ssh_sftp() {
    let dir = tempfile::tempdir().unwrap();
    let remote = dir.path().join("remote.txt");
    let local = dir.path().join("local.txt");
    let mut server = Command::new("python")
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/ssh/fixture.py"))
        .current_dir(dir.path()).stdin(Stdio::piped()).stdout(Stdio::piped())
        .spawn().unwrap();
    let secret = uuid::Uuid::new_v4().to_string();
    writeln!(server.stdin.as_mut().unwrap(), "{secret}").unwrap();
    let mut info = String::new();
    BufReader::new(server.stdout.take().unwrap()).read_line(&mut info).unwrap();
    let (port, public_key) = info.trim().split_once(' ').expect("SSH fixture did not start");
    let key = russh::keys::parse_public_key_base64(public_key).unwrap();
    let app = tauri::test::mock_builder()
        .invoke_handler(tauri::generate_handler![crate::commands::ssh::ssh_upload_chunk])
        .build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
    let handle = app.handle();
    let (tx, mut rx) = mpsc::unbounded_channel();
    handle.listen("ssh-output", move |event| {
        let payload: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
        let _ = tx.send(payload["data"].as_str().unwrap().to_string());
    });
    let session = SshManager::do_connect(
        "local".into(), "127.0.0.1".into(), port.parse().unwrap(), "demo".into(),
        None, Some(secret), None, Some(key), handle.clone(), 80, 24,
    ).await.unwrap();
    let manager = SshManager::new();
    manager.insert_session("local".into(), session.clone());
    handle.manage(Arc::new(Mutex::new(manager.clone())));
    let mut alternate = session.clone();
    alternate.connect_info.username = "another".into();
    manager.insert_session("other".into(), alternate.clone());
    assert_ne!(manager.file_cache_key("local"), manager.file_cache_key("other"));
    alternate.connect_info.username = "demo".into();
    alternate.connect_info.port = 0;
    manager.insert_session("other".into(), alternate);
    assert_ne!(manager.file_cache_key("local"), manager.file_cache_key("other"));
    manager.remove_session("other");
    assert!(manager.file_cache_key("other").is_err());
    let mut output = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !output.contains('🙂') {
            output.push_str(&rx.recv().await.unwrap());
        }
    }).await.unwrap();
    assert_eq!(output, "终端已连接🙂");

    let error = session_file_operation(&session, "local", "failure".into(), "compressing", handle).await.unwrap_err();
    assert!(error.contains("exit 3") && error.contains("archive failed"), "{error}");
    session_file_operation(&session, "local", "success".into(), "extracting", handle).await.unwrap();

    std::fs::write(&remote, "original\r\n").unwrap();
    let (text, revision) = ssh_read_file(handle.state(), "local", "/remote.txt").await.unwrap();
    assert_eq!(text, "original\r\n");
    assert!(ssh_write_file(handle.state(), "local", "/remote.txt", "", None).await.is_err());
    assert_eq!(std::fs::read_to_string(&remote).unwrap(), text);
    std::fs::write(&remote, "external\r\n").unwrap();
    let conflict = ssh_write_file(handle.state(), "local", "/remote.txt", "new", Some(&revision)).await.unwrap_err();
    let current = conflict.strip_prefix("FILE_CHANGED:").unwrap();
    assert_eq!(std::fs::read_to_string(&remote).unwrap(), "external\r\n");
    let saved = ssh_write_file(handle.state(), "local", "/remote.txt", "新", Some(current)).await.unwrap();
    assert_eq!(std::fs::read_to_string(&remote).unwrap(), "新");
    ssh_write_file(handle.state(), "local", "/remote.txt", "", Some(&saved)).await.unwrap();
    assert!(std::fs::read(&remote).unwrap().is_empty());
    std::fs::write(&remote, [0xff, 0xfe]).unwrap();
    assert_eq!(session_read_file(&session, "/remote.txt").await.unwrap_err(), "NOT_UTF8_TEXT");
    std::fs::write(&remote, [0, 42]).unwrap();
    assert_eq!(session_read_file(&session, "/remote.txt").await.unwrap_err(), "NOT_UTF8_TEXT");
    let large = vec![b'f'; MAX_EDITABLE_FILE_SIZE + 1];
    std::fs::write(&remote, &large).unwrap();
    assert!(session_read_file(&session, "/remote.txt").await.is_err());

    std::fs::write(&local, "previous").unwrap();
    let ctrl = TransferControl::default();
    ctrl.stopped.store(true, Ordering::Relaxed);
    let stopped = session_stream_file_to_local(&session, "/remote.txt", &local, handle, "local", Some(&ctrl)).await;
    assert_eq!(stopped.unwrap_err(), "Transfer stopped");
    assert_eq!(std::fs::read_to_string(&local).unwrap(), "previous");
    assert_eq!(dir.path().read_dir().unwrap().count(), 2);
    ctrl.stopped.store(false, Ordering::Relaxed);
    session_stream_file_to_local(&session, "/remote.txt", &local, handle, "local", Some(&ctrl)).await.unwrap();
    assert_eq!(std::fs::read(&local).unwrap(), large);
    assert_eq!(dir.path().read_dir().unwrap().count(), 2);

    let temp = format!("/.ohmypanel-{}.part", uuid::Uuid::new_v4());
    let encoded = base64::engine::general_purpose::STANDARD.encode(&temp);
    let writes = [
        ("0", tauri::ipc::InvokeBody::Raw(vec![0, 255, 127])),
        ("3", tauri::ipc::InvokeBody::Raw(vec![17, 33])),
        ("3", tauri::ipc::InvokeBody::Json(serde_json::json!([17, 33]))),
    ];
    for (offset, body) in writes {
        let mut request = tauri::webview::InvokeRequest {
            cmd: "ssh_upload_chunk".into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" }.parse().unwrap(),
            body,
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.to_string(),
        };
        request.headers.insert("x-session-id", "local".parse().unwrap());
        request.headers.insert("x-upload-path", encoded.parse().unwrap());
        request.headers.insert("x-offset", offset.parse().unwrap());
        let window = webview.clone();
        tokio::task::spawn_blocking(move || tauri::test::get_ipc_response(&window, request)).await.unwrap().unwrap();
    }
    assert!(ssh_finish_upload(handle.state(), "local", &temp, "/data.bin", 6, false, false).await.is_err());
    assert!(!dir.path().join("data.bin").exists());
    ssh_finish_upload(handle.state(), "local", &temp, "/data.bin", 5, false, false).await.unwrap();
    assert_eq!(std::fs::read(dir.path().join("data.bin")).unwrap(), [0, 255, 127, 17, 33]);
    assert!(ssh_discard_upload(handle.state(), "local", "/data.bin").await.is_err());
    std::fs::write(dir.path().join(&temp[1..]), "partial").unwrap();
    ssh_discard_upload(handle.state(), "local", &temp).await.unwrap();
    assert!(!dir.path().join(&temp[1..]).exists());

    assert!(manager.reconnect("local", handle.clone()).await.is_err());
    assert!(manager.get_session("local").is_ok());
    manager.reconnect("local", handle.clone()).await.unwrap();
    let connected = manager.remove_session("local").unwrap();
    assert!(!Arc::ptr_eq(&connected.handle, &session.handle));
    session_disconnect(&connected).await.unwrap();
    assert!(manager.reconnect("local", handle.clone()).await.is_err());
    drop(server.stdin.take());
    for _ in 0..200 {
        if let Some(status) = server.try_wait().unwrap() {
            assert!(status.success());
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let _ = server.kill();
    let _ = server.wait();
    panic!("SSH fixture did not stop");
}
