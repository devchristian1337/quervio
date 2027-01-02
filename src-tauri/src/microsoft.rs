//! One-shot Microsoft operations. Credentials travel over stdin, never command arguments.
use crate::{
    explorer::{CommandResult, ExplorerState, message},
    management::{BridgeRequest, Progress},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::process::Stdio;
use tauri::ipc::Channel;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
};

/// A killed bridge cannot clean up: remove the `<path>.quervio-partial-*` files
/// it writes before moving a finished file into place.
fn remove_partial_files(arguments: &Value) {
    let Some(path) = arguments
        .get("path")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
    else {
        return;
    };
    let path = std::path::Path::new(path);
    let (Some(directory), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str()))
    else {
        return;
    };
    let prefix = format!("{name}.quervio-partial-");
    let Ok(entries) = std::fs::read_dir(if directory.as_os_str().is_empty() {
        std::path::Path::new(".")
    } else {
        directory
    }) else {
        return;
    };
    for entry in entries.flatten() {
        if entry
            .file_name()
            .to_str()
            .is_some_and(|file| file.starts_with(&prefix))
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// What the bridge can be asked to do. Anything else is refused before it starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BridgeAction {
    Version,
    Script,
    Export,
    Extract,
    BacpacExport,
    ImportPreview,
    DacPreview,
    AzureList,
    AzureBackups,
    Import,
    DacPublish,
    BacpacImport,
    AzureRestore,
    AzureRetention,
    ColumnEncryption,
    CreateColumnKeys,
    RotateMasterKey,
    EncryptedQuery,
}

impl BridgeAction {
    /// Whether it may change a server or Azure, and so needs a confirmed
    /// preview. Every action is named, so that a new one must be decided here.
    pub fn is_write(self) -> bool {
        match self {
            Self::Version
            | Self::Script
            | Self::Export
            | Self::Extract
            | Self::BacpacExport
            | Self::ImportPreview
            | Self::DacPreview
            | Self::AzureList
            | Self::AzureBackups => false,
            Self::Import
            | Self::DacPublish
            | Self::BacpacImport
            | Self::AzureRestore
            | Self::AzureRetention
            | Self::ColumnEncryption
            | Self::CreateColumnKeys
            | Self::RotateMasterKey
            | Self::EncryptedQuery => true,
        }
    }
}

pub async fn access_token(
    data_dir: &std::path::Path,
    resource_dir: &std::path::Path,
) -> CommandResult<(String, u64)> {
    crate::terms::require(data_dir)?;
    let path = crate::management::find_bridge(data_dir, resource_dir)
        .ok_or("Microsoft Entra authentication requires the Microsoft bridge. Open Tools > Microsoft Components.")?;
    let mut command = Command::new(path);
    command
        .arg("--access-token")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    crate::processes::configure(&mut command);
    let child = command.spawn().map_err(message)?;
    let _registration =
        crate::processes::Registration::new(child.id().ok_or("Entra process ID is missing.")?);
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(180),
        child.wait_with_output(),
    )
    .await
    .map_err(|_| "Microsoft Entra sign-in timed out.")?
    .map_err(message)?;
    let value: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "Invalid Microsoft Entra provider response.")?;
    if !output.status.success() {
        return Err(value["message"]
            .as_str()
            .unwrap_or("Microsoft Entra sign-in failed.")
            .into());
    }
    let token = value["accessToken"]
        .as_str()
        .ok_or("Microsoft Entra did not return an access token.")?
        .to_string();
    let expires = value["expiresOn"]
        .as_u64()
        .ok_or("Microsoft Entra token expiry is missing.")?;
    Ok((token, expires))
}

pub async fn run(
    app: &tauri::AppHandle,
    explorer: &ExplorerState,
    id: &str,
    database: Option<String>,
    request: BridgeRequest,
    on_event: Channel<Progress>,
    cancel: quervio_core::execution::CancelToken,
) -> CommandResult<Value> {
    if request.action.is_write() && !request.confirmed {
        return Err("Confirm the Microsoft operation before executing it.".into());
    }
    crate::terms::require(explorer.data_dir())?;
    let path = crate::management::selected_component(app, "bridge")
        .or_else(|| crate::management::bridge_path(app))
        .ok_or("The Microsoft bridge is not configured. Open Tools > Components.")?;
    let mut connection = explorer.connection(id)?;
    if let Some(db) = database {
        connection.default_database = Some(db);
    }
    let password = match connection.authentication {
        // Checked against the connection read above, should it change meanwhile.
        quervio_core::connection::Authentication::Sql { .. } => {
            explorer.credential(&connection, None).await?
        }
        _ => None,
    };
    let input = json!({"connection":connection,"password":password,"action":request.action,"arguments":request.arguments,"confirmed":request.confirmed});
    let mut command = Command::new(path);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    crate::processes::configure(&mut command);
    let mut child = command.spawn().map_err(message)?;
    let pid = child.id().ok_or("Microsoft process ID is missing.")?;
    let _registration = crate::processes::Registration::new(pid);
    let io_result: CommandResult<Option<CommandResult<Value>>> = async {
        let mut stdin = child.stdin.take().ok_or("Bridge stdin unavailable")?;
        stdin
            .write_all(&serde_json::to_vec(&input).map_err(message)?)
            .await
            .map_err(message)?;
        stdin.write_all(b"\n").await.map_err(message)?;
        drop(stdin);
        let mut lines =
            BufReader::new(child.stdout.take().ok_or("Bridge stdout unavailable")?).lines();
        let mut output = None;
        // A steady tick, not a sleep restarted by every line: frequent progress
        // lines must not keep a cancel from being seen.
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(200));
        loop {
            if cancel.is_cancelled() {
                return Err(
                    "Microsoft operation cancelled. Server and Azure changes may remain or continue."
                        .into(),
                );
            }
            let line = tokio::select! {
                line = lines.next_line() => line.map_err(message)?,
                _ = tick.tick() => continue,
            };
            let Some(line) = line else {
                break;
            };
            let event: Value =
                serde_json::from_str(&line).map_err(|_| "Invalid Microsoft bridge response.")?;
            match event["type"].as_str() {
                Some("progress") => {
                    let _ = on_event.send(Progress {
                        phase: event["phase"].as_str().unwrap_or("running").into(),
                        message: event["message"].as_str().unwrap_or("").into(),
                        completed: event["completed"].as_u64(),
                    });
                }
                Some("result") => output = Some(Ok(event["value"].clone())),
                Some("error") => {
                    output = Some(Err(event["message"]
                        .as_str()
                        .unwrap_or("Microsoft operation failed.")
                        .to_string()))
                }
                _ => {}
            }
        }
        Ok(output)
    }
    .await;
    let output = match io_result {
        Ok(output) => output,
        Err(error) => {
            crate::processes::terminate_tree(pid).await;
            let _ = child.kill().await;
            let _ = child.wait().await;
            remove_partial_files(&request.arguments);
            return Err(error);
        }
    };
    let status = child.wait().await.map_err(message)?;
    match output {
        Some(result) => result,
        None => {
            remove_partial_files(&request.arguments);
            Err(format!(
                "Microsoft bridge exited without a result ({status})."
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_have_the_names_the_page_and_the_bridge_use() {
        for (name, writes) in [
            ("version", false),
            ("script", false),
            ("export", false),
            ("extract", false),
            ("bacpacExport", false),
            ("importPreview", false),
            ("dacPreview", false),
            ("azureList", false),
            ("azureBackups", false),
            ("import", true),
            ("dacPublish", true),
            ("bacpacImport", true),
            ("azureRestore", true),
            ("azureRetention", true),
            ("columnEncryption", true),
            ("createColumnKeys", true),
            ("rotateMasterKey", true),
            ("encryptedQuery", true),
        ] {
            let action: BridgeAction = serde_json::from_value(json!(name)).unwrap();
            assert_eq!(action.is_write(), writes, "{name}");
            assert_eq!(json!(action), json!(name));
        }
        assert!(serde_json::from_value::<BridgeAction>(json!("dropEverything")).is_err());
    }
}
