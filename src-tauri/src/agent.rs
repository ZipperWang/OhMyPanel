use crate::DbPool;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

pub const ENABLED_MODES: [&str; 3] = ["individual", "read", "full"];
pub const FIELDS: &[&str] = &[
    "name",
    "description",
    "tags",
    "notes",
    "address",
    "username",
    "os",
    "hardware",
    "monitor",
    "services",
    "containers",
    "databases",
    "firewall",
];
pub const ACTIONS: &[&str] = &[
    "read", "write", "transfer", "service", "docker", "database", "firewall", "exec",
];
pub const EDITS: &[&str] = &[
    "name",
    "description",
    "tags",
    "notes",
    "address",
    "username",
    "auth",
];

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Global {
    pub mode: String,
    pub future: bool,
    pub create: bool,
    pub delete: bool,
    pub individual_create: bool,
    pub individual_delete: bool,
    pub scope: Vec<String>,
    #[serde(skip_serializing)]
    pub refresh_scope: bool,
    pub revision: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Policy {
    pub level: String,
    pub visible: Vec<String>,
    pub actions: Vec<String>,
    pub edit: bool,
    pub fields: Vec<String>,
    pub auto_connect: bool,
    pub confirm: bool,
    pub audit: bool,
    pub history: bool,
    pub expires: i64,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            level: "off".into(),
            visible: FIELDS[..8].iter().map(|v| v.to_string()).collect(),
            actions: vec![],
            edit: false,
            fields: EDITS[..4].iter().map(|v| v.to_string()).collect(),
            auto_connect: true,
            confirm: false,
            audit: true,
            history: true,
            expires: 0,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct Profile {
    pub notes: String,
    pub tags: String,
    pub policy: Policy,
}

#[derive(Clone, Serialize)]
pub struct Entry {
    pub id: String,
    pub revision: i64,
    pub name: String,
    pub description: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub profile: Profile,
    pub effective: Policy,
}

pub fn global(db: &Connection) -> Result<Global, String> {
    let data = db
        .query_row(
            "SELECT value FROM settings WHERE key='agent_global'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match data {
        Some(data) => serde_json::from_str(&data).map_err(|e| e.to_string()),
        None => Ok(Global {
            mode: "off".into(),
            future: true,
            ..Global::default()
        }),
    }
}

pub fn entries(db: &Connection, g: &Global, id: Option<&str>) -> Result<Vec<Entry>, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let mut stmt = db.prepare("SELECT id,revision,name,description,host,port,username,agent_profile FROM connections WHERE ?1 IS NULL OR id=?1 ORDER BY name,id")
        .map_err(|e|e.to_string())?;
    let mut rows = stmt.query([id]).map_err(|e| e.to_string())?;
    let mut result = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let id: String = row.get(0).map_err(|e| e.to_string())?;
        let profile: Profile =
            serde_json::from_str(&row.get::<_, String>(7).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        let mut effective = match g.mode.as_str() {
            "individual" if profile.policy.expires == 0 || profile.policy.expires > now => {
                profile.policy.clone()
            }
            "read" | "full" if g.future || g.scope.contains(&id) => Policy {
                level: g.mode.clone(),
                visible: FIELDS.iter().map(|v| v.to_string()).collect(),
                edit: g.mode == "full",
                fields: EDITS.iter().map(|v| v.to_string()).collect(),
                ..Policy::default()
            },
            _ => Policy::default(),
        };
        match effective.level.as_str() {
            "full" => effective.actions = ACTIONS.iter().map(|v| v.to_string()).collect(),
            "custom" => effective
                .actions
                .retain(|key| key != "exec" && ACTIONS.contains(&key.as_str())),
            "read" => {
                effective.actions.clear();
                effective.edit = false;
            }
            _ => {
                effective.level = "off".into();
                effective.visible.clear();
                effective.actions.clear();
                effective.edit = false;
            }
        }
        if !effective.edit {
            effective.fields.clear();
        }
        result.push(Entry {
            id,
            revision: row.get(1).map_err(|e| e.to_string())?,
            name: row.get(2).map_err(|e| e.to_string())?,
            description: row.get(3).map_err(|e| e.to_string())?,
            host: row.get(4).map_err(|e| e.to_string())?,
            port: row.get(5).map_err(|e| e.to_string())?,
            username: row.get(6).map_err(|e| e.to_string())?,
            profile,
            effective,
        });
    }
    Ok(result)
}

impl Entry {
    pub fn preview(&self) -> Value {
        let p = &self.effective;
        if p.level == "off" {
            return Value::Null;
        }
        let mut data = json!({"id":self.id,"revision":self.revision,"level":p.level,"visible":p.visible,
            "actions":p.actions,"editable":p.fields,"auto_connect":p.auto_connect,"confirmation":p.confirm});
        for key in &p.visible {
            match key.as_str() {
                "name" => data["name"] = json!(self.name),
                "description" => data["description"] = json!(self.description),
                "tags" => data["tags"] = json!(self.profile.tags),
                "notes" => data["notes"] = json!(self.profile.notes),
                "address" => {
                    data["host"] = json!(self.host);
                    data["port"] = json!(self.port);
                }
                "username" => data["username"] = json!(self.username),
                _ => (),
            }
        }
        data
    }

    pub fn save_info(&self, db: &Connection) -> Result<(), String> {
        if self.name.len() > 1024
            || self.description.len() > 8192
            || self.profile.tags.len() > 2048
            || self.profile.notes.len() > 262144
        {
            return Err("Server information exceeds size limit".into());
        }
        let count=db.execute("UPDATE connections SET name=?1,description=?2,agent_profile=?3 WHERE id=?4 AND revision=?5",
            params![self.name,self.description,json!(self.profile).to_string(),self.id,self.revision]).map_err(|e|e.to_string())?;
        if count != 1 {
            return Err("VERSION_CONFLICT".into());
        }
        Ok(())
    }
}

pub fn record(
    db: &Connection,
    id: &str,
    action: &str,
    success: bool,
    old: Option<&Entry>,
) -> Result<(), String> {
    let snapshot=old.filter(|item|item.effective.history).map(|item|json!({
        "name":item.name,"description":item.description,"tags":item.profile.tags,"notes":item.profile.notes
    }).to_string());
    db.execute(
        "INSERT INTO agent_log(server_id,action,success,snapshot) VALUES (?1,?2,?3,?4)",
        params![id, action, success, snapshot],
    )
    .map_err(|e| e.to_string())?;
    db.execute(
        "DELETE FROM agent_log WHERE seq <= (SELECT MAX(seq)-5000 FROM agent_log)",
        [],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn agent_changes(db: tauri::State<'_, DbPool>) -> Result<String, String> {
    db.lock()
        .unwrap()
        .query_row("SELECT json_array((SELECT value FROM settings WHERE key='agent_changes'),
            (SELECT json_extract(value,'$.revision') FROM settings WHERE key='agent_global'),
            (SELECT COUNT(*) FROM connections WHERE json_extract(agent_profile,'$.policy.expires') BETWEEN 1 AND unixepoch()))",
            [], |row| row.get(0))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn agent_state(db: tauri::State<'_, DbPool>) -> Result<Value, String> {
    let db = db.lock().unwrap();
    let g = global(&db)?;
    let servers=entries(&db,&g,None)?.into_iter().map(|entry|{
        json!({"id":entry.id,"revision":entry.revision,"profile":entry.profile,"effective":entry.effective,"preview":entry.preview()})
    }).collect::<Vec<_>>();
    let mut exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if let Some(path) = std::env::var_os("APPIMAGE").filter(|_| cfg!(target_os = "linux")) {
        exe = path.into();
    }
    Ok(
        json!({"global":g,"servers":servers,"command":exe,"visible":FIELDS,"actions":ACTIONS,"fields":EDITS}),
    )
}

#[tauri::command]
pub fn agent_set_global(db: tauri::State<'_, DbPool>, mut settings: Global) -> Result<(), String> {
    let mut db = db.lock().unwrap();
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let current = global(&tx)?;
    if current.revision != settings.revision {
        return Err("VERSION_CONFLICT".into());
    }
    if settings.mode != "off" && !ENABLED_MODES.contains(&settings.mode.as_str()) {
        return Err("Invalid mode".into());
    }
    settings.individual_create = current.individual_create;
    settings.individual_delete = current.individual_delete;
    if current.mode == "individual" {
        settings.individual_create = current.create;
        settings.individual_delete = current.delete;
    }
    if settings.mode != current.mode {
        settings.create = settings.mode == "full"
            || (settings.mode == "individual" && settings.individual_create);
        settings.delete = settings.mode == "full"
            || (settings.mode == "individual" && settings.individual_delete);
    }
    settings.scope = if settings.future || !matches!(settings.mode.as_str(), "read" | "full") {
        Vec::new()
    } else if current.mode != settings.mode || current.future || settings.refresh_scope {
        entries(&tx, &current, None)?
            .into_iter()
            .map(|s| s.id)
            .collect()
    } else {
        current.scope
    };
    settings.revision += 1;
    tx.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES('agent_global',?1)",
        [json!(settings).to_string()],
    )
    .map_err(|e| e.to_string())?;
    record(&tx, "", &settings.mode, true, None)?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn agent_save_profile(
    db: tauri::State<'_, DbPool>,
    id: String,
    revision: i64,
    description: String,
    profile: Profile,
) -> Result<(), String> {
    let mut db = db.lock().unwrap();
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut item = entries(&tx, &global(&tx)?, Some(&id))?
        .pop()
        .ok_or("VERSION_CONFLICT")?;
    if item.revision != revision {
        return Err("VERSION_CONFLICT".into());
    }
    if !matches!(
        profile.policy.level.as_str(),
        "off" | "read" | "custom" | "full"
    ) {
        return Err("Invalid level".into());
    }
    if profile.policy.history
        && (item.description != description
            || item.profile.notes != profile.notes
            || item.profile.tags != profile.tags)
    {
        item.effective.history = true;
        record(&tx, &id, "save_profile", true, Some(&item))?;
    }
    item.description = description;
    item.profile = profile;
    item.save_info(&tx)?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn agent_log(
    db: tauri::State<'_, DbPool>,
    id: Option<String>,
    before: Option<i64>,
) -> Result<Vec<Value>, String> {
    let db = db.lock().unwrap();
    let mut stmt = db
        .prepare(
            "SELECT seq,time,server_id,action,success,snapshot FROM agent_log
        WHERE (?1 IS NULL OR server_id=?1) AND (?2 IS NULL OR seq<?2) ORDER BY seq DESC LIMIT 100",
        )
        .map_err(|e| e.to_string())?;
    let rows=stmt.query_map(params![id,before],|row|{
        let snapshot:Option<String>=row.get(5)?;
        Ok(json!({"seq":row.get::<_,i64>(0)?,"time":row.get::<_,i64>(1)?,"id":row.get::<_,String>(2)?,
            "action":row.get::<_,String>(3)?,"success":row.get::<_,bool>(4)?,
            "snapshot":snapshot.and_then(|s|serde_json::from_str::<Value>(&s).ok())}))
    }).map_err(|e|e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn agent_restore(
    db: tauri::State<'_, DbPool>,
    id: String,
    revision: i64,
    seq: i64,
) -> Result<(), String> {
    let mut db = db.lock().unwrap();
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut item = entries(&tx, &global(&tx)?, Some(&id))?
        .pop()
        .ok_or("VERSION_CONFLICT")?;
    if item.revision != revision {
        return Err("VERSION_CONFLICT".into());
    }
    let raw: String = tx
        .query_row(
            "SELECT snapshot FROM agent_log WHERE server_id=?1 AND seq=?2",
            params![id, seq],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let snapshot: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    record(&tx, &id, "restore", true, Some(&item))?;
    item.name = snapshot["name"].as_str().ok_or("Missing name")?.into();
    item.description = snapshot["description"]
        .as_str()
        .ok_or("Missing description")?
        .into();
    item.profile.tags = snapshot["tags"].as_str().ok_or("Missing tags")?.into();
    item.profile.notes = snapshot["notes"].as_str().ok_or("Missing notes")?.into();
    item.save_info(&tx)?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn agent_install(client: String) -> Result<String, String> {
    let home = dirs::home_dir().ok_or("Home directory unavailable")?;
    let mut exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if let Some(appimage) = std::env::var_os("APPIMAGE").filter(|_| cfg!(target_os = "linux")) {
        exe = appimage.into();
    }
    let exe = exe.to_str().ok_or("Invalid application path")?;
    match client.as_str() {
        "Codex" => {
            let dir = std::env::var_os("CODEX_HOME")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"));
            install_config(dir.join("config.toml"), exe)
        }
        "Claude Code" => {
            let dir = std::env::var_os("CLAUDE_CONFIG_DIR")
                .map(std::path::PathBuf::from)
                .unwrap_or(home);
            install_config(dir.join(".claude.json"), exe)
        }
        "Cursor" => install_config(home.join(".cursor/mcp.json"), exe),
        _ => Err("Unsupported client".into()),
    }
}

fn install_config(path: std::path::PathBuf, exe: &str) -> Result<String, String> {
    use std::io::Write;
    let dir = path.parent().ok_or("Invalid path")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    if path.is_symlink() {
        return Err("Cannot replace a symbolic link".into());
    }
    let exists = path.try_exists().map_err(|e| e.to_string())?;
    let original = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    let raw = original.trim_start_matches('\u{feff}');
    let output = if path.extension().is_some_and(|ext| ext == "toml") {
        use toml_edit::{value, Array, DocumentMut, Item, Table};
        let mut doc = raw
            .parse::<DocumentMut>()
            .map_err(|_| "Invalid TOML configuration")?;
        let servers = doc
            .entry("mcp_servers")
            .or_insert(Item::Table(Table::new()))
            .as_table_like_mut()
            .ok_or("Invalid mcp_servers")?;
        let mut entry = Table::new();
        entry["command"] = value(exe);
        entry["args"] = value(Array::from_iter(["--mcp"]));
        servers.insert("ohmypanel", Item::Table(entry));
        doc.to_string()
    } else {
        let mut doc: Value = if raw.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(raw).map_err(|_| "Invalid JSON configuration")?
        };
        let servers = doc
            .as_object_mut()
            .ok_or("Invalid configuration")?
            .entry("mcpServers")
            .or_insert(json!({}));
        if !servers.is_object() {
            return Err("Invalid mcpServers".into());
        }
        servers["ohmypanel"] = json!({"type":"stdio","command":exe,"args":["--mcp"]});
        serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
    };
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    file.write_all(output.as_bytes())
        .map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    if path.try_exists().map_err(|e| e.to_string())? != exists
        || (exists && std::fs::read_to_string(&path).map_err(|e| e.to_string())? != original)
    {
        return Err("VERSION_CONFLICT".into());
    }
    file.persist(&path).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_client_config_without_losing_other_servers() {
        let dir = tempfile::tempdir().unwrap();
        let exe = r"C:\Program Files\OhMyPanel\ohmypanel.exe";
        let codex = dir.path().join("config.toml");
        std::fs::write(
            &codex,
            "model = 'example'\n[mcp_servers.other]\ncommand = 'existing'\n",
        )
        .unwrap();
        for _ in 0..2 {
            install_config(codex.clone(), exe).unwrap();
        }
        let doc = std::fs::read_to_string(&codex)
            .unwrap()
            .parse::<toml_edit::DocumentMut>()
            .unwrap();
        assert_eq!(doc["model"].as_str(), Some("example"));
        assert_eq!(
            doc["mcp_servers"]["other"]["command"].as_str(),
            Some("existing")
        );
        assert_eq!(
            doc["mcp_servers"]["ohmypanel"]["command"].as_str(),
            Some(exe)
        );
        for path in [
            dir.path().join(".claude.json"),
            dir.path().join(".cursor/mcp.json"),
        ] {
            install_config(path.clone(), exe).unwrap();
            std::fs::write(
                &path,
                r#"{"mcpServers":{"other":{"command":"existing"}},"theme":"dark"}"#,
            )
            .unwrap();
            install_config(path.clone(), exe).unwrap();
            let value: Value =
                serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            assert_eq!(value["mcpServers"]["other"]["command"], "existing");
            assert_eq!(value["mcpServers"]["ohmypanel"]["args"][0], "--mcp");
            assert_eq!(value["theme"], "dark");
            std::fs::write(&path, "{invalid").unwrap();
            assert!(install_config(path.clone(), exe).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "{invalid");
        }
    }
}
