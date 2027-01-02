//! Administrative work uses separate Sessions and single-use, target-bound previews.
use crate::explorer::{CommandResult, ExplorerState, message};
use crate::microsoft::BridgeAction;
use quervio_core::{
    management::{self, DataTable, Resource, ServerCapabilities},
    session::Session,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{Manager, State, ipc::Channel};

struct Pending {
    session: Session,
    script: String,
    created: Instant,
}
struct BridgePending {
    id: String,
    database: Option<String>,
    action: BridgeAction,
    arguments: serde_json::Value,
    connection: serde_json::Value,
    created: Instant,
}
#[derive(Default)]
pub struct ManagementState {
    pending: Arc<Mutex<HashMap<String, Pending>>>,
    bridge: Arc<Mutex<HashMap<String, BridgePending>>>,
    running: Mutex<HashMap<String, quervio_core::execution::CancelToken>>,
}

/// How long a preview can be confirmed.
const PREVIEW_LIFETIME: Duration = Duration::from_secs(300);

/// Drops an unanswered preview when its time is up, and with it the Session
/// or the script it holds, rather than when another one is prepared.
pub(crate) fn expire_after<T: Send + 'static>(
    previews: &Arc<Mutex<HashMap<String, T>>>,
    token: &str,
    lifetime: Duration,
) {
    let previews = Arc::downgrade(previews);
    let token = token.to_string();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(lifetime).await;
        if let Some(previews) = previews.upgrade() {
            let expired = previews.lock().expect("lock poisoned").remove(&token);
            drop(expired);
        }
    });
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    token: String,
    server: String,
    database: String,
    script: String,
    expires_in_seconds: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub phase: String,
    pub message: String,
    pub completed: Option<u64>,
}

pub(crate) async fn session(
    explorer: &ExplorerState,
    id: &str,
    database: Option<&str>,
) -> CommandResult<Session> {
    let mut connection = explorer.connection(id)?;
    if let Some(db) = database {
        connection.default_database = Some(db.into());
    }
    let password = explorer.credential(&connection, None).await?;
    Session::open(&connection, password, "Quervio - Management")
        .await
        .map_err(message)
}

#[tauri::command]
pub async fn management_capabilities(
    explorer: State<'_, ExplorerState>,
    id: String,
    database: Option<String>,
) -> CommandResult<ServerCapabilities> {
    let mut session = session(&explorer, &id, database.as_deref()).await?;
    let result = management::capabilities(&mut session)
        .await
        .map_err(message);
    let _ = session.close().await;
    result
}

#[tauri::command]
pub async fn management_read(
    explorer: State<'_, ExplorerState>,
    id: String,
    database: Option<String>,
    resource: Resource,
) -> CommandResult<DataTable> {
    let mut session = session(&explorer, &id, database.as_deref()).await?;
    let result = tokio::time::timeout(
        Duration::from_secs(30),
        management::read(&mut session, resource),
    )
    .await;
    // Dropping the Session on timeout terminates work; no shared editor lock.
    match result {
        Ok(result) => {
            let _ = session.close().await;
            result.map_err(message)
        }
        Err(_) => Err("Management read timed out after 30 seconds.".into()),
    }
}

#[tauri::command]
pub async fn management_prepare(
    explorer: State<'_, ExplorerState>,
    state: State<'_, ManagementState>,
    id: String,
    database: Option<String>,
    script: String,
) -> CommandResult<Preview> {
    if script.trim().is_empty() {
        return Err("There is no operation to preview.".into());
    }
    if script.len() > 8 * 1024 * 1024 {
        return Err("The administrative script exceeds 8 MB.".into());
    }
    let mut session = session(&explorer, &id, database.as_deref()).await?;
    let info = session.server_info().await.map_err(message)?;
    let token = uuid::Uuid::new_v4().to_string();
    let preview = Preview {
        token: token.clone(),
        server: info.server_name,
        database: info.database,
        script: script.clone(),
        expires_in_seconds: 300,
    };
    let mut pending = state.pending.lock().expect("lock poisoned");
    pending.retain(|_, p| p.created.elapsed() < PREVIEW_LIFETIME);
    if pending.len() >= 16 {
        return Err("Close an existing operation preview before preparing another.".into());
    }
    pending.insert(
        token.clone(),
        Pending {
            session,
            script,
            created: Instant::now(),
        },
    );
    expire_after(&state.pending, &token, PREVIEW_LIFETIME);
    Ok(preview)
}

#[tauri::command]
pub fn management_discard(state: State<'_, ManagementState>, token: String) {
    state.pending.lock().expect("lock poisoned").remove(&token);
    state.bridge.lock().expect("lock poisoned").remove(&token);
}

#[tauri::command]
pub async fn management_apply(
    state: State<'_, ManagementState>,
    token: String,
    confirmed: bool,
    on_event: Channel<Progress>,
) -> CommandResult<Vec<String>> {
    if !confirmed {
        return Err("The operation has not been confirmed; nothing was run.".into());
    }
    let mut pending = state
        .pending
        .lock()
        .expect("lock poisoned")
        .remove(&token)
        .ok_or("The operation preview is missing or already used.")?;
    if pending.created.elapsed() >= PREVIEW_LIFETIME {
        return Err("The preview expired. Prepare it again.".into());
    }
    let _ = on_event.send(Progress {
        phase: "running".into(),
        message: "Executing the confirmed script on the previewed Session.".into(),
        completed: None,
    });
    let cancel = quervio_core::execution::CancelToken::new();
    state
        .running
        .lock()
        .expect("lock poisoned")
        .insert(token.clone(), cancel.clone());
    let mut messages = Vec::new();
    let result = pending
        .session
        .command_controlled(&pending.script, &cancel, |text| {
            messages.push(text.clone());
            let _ = on_event.send(Progress {
                phase: "running".into(),
                message: text,
                completed: None,
            });
        })
        .await
        .map(|_| messages)
        .map_err(message);
    state.running.lock().expect("lock poisoned").remove(&token);
    let _ = pending.session.close().await;
    let _ = on_event.send(Progress {
        phase: if result.is_ok() {
            "completed"
        } else {
            "failed"
        }
        .into(),
        message: if result.is_ok() {
            "Operation completed."
        } else {
            "Operation failed; subsequent batches were not submitted."
        }
        .into(),
        completed: None,
    });
    result
}

#[tauri::command]
pub fn management_cancel(state: State<'_, ManagementState>, token: String) -> CommandResult<()> {
    let running = state.running.lock().expect("lock poisoned");
    if let Some(cancel) = running.get(&token) {
        cancel.cancel();
    }
    Ok(())
}

#[tauri::command]
pub async fn management_shutdown(state: State<'_, ManagementState>) -> CommandResult<()> {
    for cancel in state.running.lock().expect("lock poisoned").values() {
        cancel.cancel();
    }
    crate::processes::shutdown().await;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dependency {
    name: String,
    path: Option<String>,
    available: bool,
    help: String,
}

/// The source tree, where `pnpm tauri dev` finds the components. Only debug
/// builds look there: a release build would carry the build machine's path,
/// and whoever can create that folder on a user's PC could plant a program
/// that Quervio runs and hands the connection passwords.
pub(crate) fn source_dir() -> Option<PathBuf> {
    cfg!(debug_assertions).then(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")))
}

pub(crate) fn bridge_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    find_bridge(
        &app.path().app_data_dir().ok()?,
        &app.path().resource_dir().ok()?,
    )
}

pub(crate) fn find_bridge(
    data_dir: &std::path::Path,
    resource_dir: &std::path::Path,
) -> Option<PathBuf> {
    let mut paths: Vec<PathBuf> = vec![];
    if let Ok(bytes) = std::fs::read(data_dir.join("components/bridge.json"))
        && let Ok(path) = serde_json::from_slice(&bytes)
    {
        paths.push(path);
    }
    if let Some(path) = std::env::var_os("QUERVIO_MICROSOFT_BRIDGE") {
        paths.push(PathBuf::from(path));
    }
    paths.push(resource_dir.join("microsoft").join(crate::platform::BRIDGE));
    if let Some(source) = source_dir() {
        paths.push(
            source
                .join(crate::platform::microsoft_resources())
                .join(crate::platform::BRIDGE),
        );
    }
    paths.push(
        data_dir
            .join("components/microsoft")
            .join(crate::platform::BRIDGE),
    );
    #[cfg(windows)]
    if let Some(source) = source_dir() {
        paths.push(source.join("../tools/Quervio.MicrosoftBridge/bin/Release/net10.0/win-x64/publish/Quervio.MicrosoftBridge.exe"));
    }
    paths.into_iter().find(|p| p.is_file())
}

#[tauri::command]
pub fn management_dependencies(app: tauri::AppHandle) -> Vec<Dependency> {
    let bridge = bridge_path(&app);
    let sts = crate::language::service_path(&app);
    vec![
        Dependency {
            name: "Microsoft bridge (.NET 10, SMO, DacFx, SqlClient)".into(),
            available: bridge.is_some(),
            path: bridge.map(|p| p.display().to_string()),
            help: format!(
                "Select a published {} for this platform.",
                crate::platform::BRIDGE
            ),
        },
        Dependency {
            name: "SQL Tools Service".into(),
            available: sts.is_some(),
            path: sts.map(|p| p.display().to_string()),
            help: format!(
                "Install SQL Tools Service or select {} from an official distribution for this platform.",
                crate::platform::SQLTOOLS[0]
            ),
        },
    ]
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BridgeRequest {
    pub action: BridgeAction,
    pub arguments: serde_json::Value,
    pub confirmed: bool,
}

#[tauri::command]
pub fn management_bridge_prepare(
    explorer: State<'_, ExplorerState>,
    state: State<'_, ManagementState>,
    id: String,
    database: Option<String>,
    request: BridgeRequest,
) -> CommandResult<serde_json::Value> {
    // Before the preview: accepting them later would leave it half used.
    crate::terms::require(explorer.data_dir())?;
    let connection = explorer.connection(&id)?;
    let snapshot = serde_json::to_value(&connection).map_err(message)?;
    let token = uuid::Uuid::new_v4().to_string();
    let result = serde_json::json!({"token":token,"server":connection.server,"database":database.clone().or(connection.default_database.clone()).unwrap_or("master".into()),"action":request.action});
    let mut pending = state.bridge.lock().expect("lock poisoned");
    pending.retain(|_, p| p.created.elapsed() < PREVIEW_LIFETIME);
    if pending.len() >= 16 {
        return Err("Too many pending Microsoft operations.".into());
    }
    pending.insert(
        token.clone(),
        BridgePending {
            id,
            database,
            action: request.action,
            arguments: request.arguments,
            connection: snapshot,
            created: Instant::now(),
        },
    );
    expire_after(&state.bridge, &token, PREVIEW_LIFETIME);
    Ok(result)
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "each is a named argument of the page's call"
)]
pub async fn management_bridge(
    app: tauri::AppHandle,
    explorer: State<'_, ExplorerState>,
    state: State<'_, ManagementState>,
    id: String,
    database: Option<String>,
    request: BridgeRequest,
    preview_token: Option<String>,
    on_event: Channel<Progress>,
) -> CommandResult<serde_json::Value> {
    let operation_id = preview_token
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    if request.action.is_write() {
        if !request.confirmed {
            return Err("The Microsoft operation was not confirmed.".into());
        }
        let token =
            preview_token.ok_or("Prepare a Microsoft operation preview before confirming it.")?;
        let pending = state
            .bridge
            .lock()
            .expect("lock poisoned")
            .remove(&token)
            .ok_or("Microsoft preview expired or already used.")?;
        let snapshot = serde_json::to_value(explorer.connection(&id)?).map_err(message)?;
        if pending.created.elapsed() >= PREVIEW_LIFETIME
            || pending.id != id
            || pending.database != database
            || pending.action != request.action
            || pending.arguments != request.arguments
            || pending.connection != snapshot
        {
            return Err("The destination or operation changed. Generate a new preview.".into());
        }
    }
    let cancel = quervio_core::execution::CancelToken::new();
    {
        let mut running = state.running.lock().expect("lock poisoned");
        if running.contains_key(&operation_id) {
            return Err("This operation is already running.".into());
        }
        running.insert(operation_id.clone(), cancel.clone());
    }
    let result =
        crate::microsoft::run(&app, &explorer, &id, database, request, on_event, cancel).await;
    state
        .running
        .lock()
        .expect("lock poisoned")
        .remove(&operation_id);
    result
}

#[tauri::command]
pub async fn management_component_select(
    app: tauri::AppHandle,
    language: State<'_, crate::language::LanguageState>,
    kind: String,
    path: PathBuf,
) -> CommandResult<()> {
    let expected = match kind.as_str() {
        "bridge" => crate::platform::BRIDGE,
        "language" => crate::platform::SQLTOOLS[0],
        _ => return Err("Unknown component.".into()),
    };
    if !path.is_file() || !crate::platform::component_name(&kind, &path) {
        return Err(format!("Select {expected}."));
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(message)?
        .join("components");
    quervio_core::files::write_app_file(
        &dir.join(format!("{kind}.json")),
        &serde_json::to_vec(&path).map_err(message)?,
    )
    .map_err(message)?;
    if kind == "language" {
        language.reset().await;
    }
    Ok(())
}

/// About 90 MB: fifteen minutes are enough at 1 Mbit/s.
const LANGUAGE_INSTALL_LIMIT: Duration = Duration::from_secs(900);

#[tauri::command]
pub async fn management_install_language(
    app: tauri::AppHandle,
    language: State<'_, crate::language::LanguageState>,
    on_event: Channel<Progress>,
) -> CommandResult<()> {
    let installer = if cfg!(windows) {
        "install-sqltools.ps1"
    } else {
        "install-sqltools.sh"
    };
    let resource = app.path().resource_dir().map_err(message)?.join(installer);
    let script = Some(resource)
        .filter(|p| p.is_file())
        .or_else(|| source_dir().map(|source| source.join("../scripts").join(installer)))
        .filter(|p| p.is_file())
        .ok_or("SQL Tools Service installer script is missing.")?;
    let root = app
        .path()
        .app_data_dir()
        .map_err(message)?
        .join("components");
    #[cfg(windows)]
    let shell = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| "C:\\Windows".into())
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    #[cfg(windows)]
    let mut command = {
        let mut command = tokio::process::Command::new(shell);
        command
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ])
            .arg(script)
            .arg("-ComponentsRoot")
            .arg(&root);
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = crate::platform::system_command("/bin/bash");
        command.arg(script).arg(&root);
        command
    };
    command
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    crate::processes::configure(&mut command);
    let _ = on_event.send(Progress {
        phase: "installing".into(),
        message: "Downloading the official versioned SQL Tools Service and checking SHA-256."
            .into(),
        completed: None,
    });
    let child = command.spawn().map_err(message)?;
    let pid = child
        .id()
        .ok_or("SQL Tools Service installer process ID is missing.")?;
    let _registration = crate::processes::Registration::new(pid);
    let result = match tokio::time::timeout(LANGUAGE_INSTALL_LIMIT, child.wait_with_output()).await
    {
        Ok(output) => output.map_err(message)?,
        Err(_) => {
            crate::processes::terminate_tree(pid).await;
            return Err("SQL Tools Service installation timed out.".into());
        }
    };
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr).into_owned());
    }
    language.reset().await;
    let _ = on_event.send(Progress {
        phase: "completed".into(),
        message: String::from_utf8_lossy(&result.stdout).into_owned(),
        completed: None,
    });
    Ok(())
}

pub(crate) fn selected_component(app: &tauri::AppHandle, kind: &str) -> Option<PathBuf> {
    let path = app
        .path()
        .app_data_dir()
        .ok()?
        .join("components")
        .join(format!("{kind}.json"));
    let selected: PathBuf = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    selected.is_file().then_some(selected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_unanswered_preview_frees_what_it_holds_when_it_expires() {
        // Stands for the Session: alive while the preview holds it.
        let held = Arc::new(());
        let previews = Arc::new(Mutex::new(HashMap::new()));
        for token in ["left open", "just prepared"] {
            previews
                .lock()
                .unwrap()
                .insert(token.to_string(), held.clone());
        }
        expire_after(&previews, "left open", Duration::from_millis(20));
        expire_after(&previews, "just prepared", Duration::from_secs(300));
        // One confirmed or discarded before its time has nothing left to drop.
        expire_after(&previews, "confirmed", Duration::from_millis(1));
        assert_eq!(Arc::strong_count(&held), 3);
        for _ in 0..200 {
            if Arc::strong_count(&held) == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            previews.lock().unwrap().keys().collect::<Vec<_>>(),
            ["just prepared"]
        );
        assert_eq!(Arc::strong_count(&held), 2);
    }
}
