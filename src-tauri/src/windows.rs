use crate::ssh::{session_exec_with_input, RemoteShell, SshSession};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::de::DeserializeOwned;

const POWERSHELL_INPUT: &str = r#"
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
    $request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
    $arguments = $request.arguments
    & ([scriptblock]::Create($request.script)) @arguments
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
"#;

pub async fn run(session: &SshSession, script: &str, arguments: &[String], timeout: u64) -> Result<String, String> {
    if session.shell == RemoteShell::Posix {
        return Err("This operation requires a Windows SSH session".into());
    }
    let encoded = STANDARD.encode(POWERSHELL_INPUT.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>());
    let command = format!("powershell.exe -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand {encoded}");
    let input = serde_json::to_vec(&serde_json::json!({ "script": script, "arguments": arguments }))
        .map_err(|e| e.to_string())?;
    let (out, err, status) = session_exec_with_input(session, &command, Some(&input), timeout).await?;
    if status != 0 {
        return Err(format!("PowerShell ({status}): {}", err.trim()));
    }
    Ok(out.trim().to_string())
}

pub async fn query<T: DeserializeOwned>(session: &SshSession, script: &str, args: &[String]) -> Result<T, String> {
    let json = run(session, script, args, 30).await?;
    serde_json::from_str(&json).map_err(|e| format!("Invalid Windows response: {e}"))
}

pub fn drive_path(sftp_path: &str) -> Result<String, String> {
    let path = sftp_path.strip_prefix('/').unwrap_or(sftp_path);
    let bytes = path.as_bytes();
    if bytes.len() < 2 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':'
        || bytes.get(2).is_some_and(|c| *c != b'/' && *c != b'\\') {
        return Err("Select a directory on a Windows drive".into());
    }
    if bytes.len() == 2 {
        return Ok(format!("{path}\\"));
    }
    Ok(path.replace('/', "\\"))
}
