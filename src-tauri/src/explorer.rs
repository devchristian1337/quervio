//! Commands behind the Connect dialog and the Object Explorer. The Object
//! Explorer keeps one Session per connected Server, separate from the
//! Sessions of Query Tabs.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use quervio_core::catalog::{self, CatalogItem, ObjectFolder, TableFolder};
use quervio_core::connection::{Authentication, ConnectionStore, Environment, SavedConnection};
use quervio_core::scripting;
use quervio_core::secrets::{SecretStore, platform_store};
use quervio_core::session::{ServerInfo, Session};
use quervio_core::ssms::{self, SsmsConnection};
use serde::Deserialize;
use tauri::{AppHandle, Manager, State};

const APPLICATION_NAME: &str = "Quervio - Object Explorer";

/// How long the tree waits for one answer. Catalog queries take milliseconds,
/// a few seconds on a busy server with tens of thousands of Objects.
const READ_TIMEOUT: Duration = Duration::from_secs(60);

type SharedSession = Arc<tokio::sync::Mutex<Session>>;

pub struct ExplorerState {
    data_dir: PathBuf,
    resource_dir: PathBuf,
    token: tokio::sync::Mutex<Option<(String, u64)>>,
    connections: Mutex<ConnectionStore>,
    secrets: Box<dyn SecretStore>,
    /// Held while a Saved Connection and its password change, and while they
    /// are read together: a password is only ever paired with its own server.
    credentials: Mutex<()>,
    sessions: tokio::sync::Mutex<HashMap<String, SharedSession>>,
    /// Bumped when a Saved Connection is saved or deleted, so a Session opened
    /// with its previous settings is not kept.
    revisions: Mutex<HashMap<String, u64>>,
    /// Snapshot of the open Query Tabs, restored on the next start.
    tabs: Mutex<crate::tabs::TabSnapshots>,
}

impl ExplorerState {
    pub(crate) fn connection_from_server(&self, server: &str) -> CommandResult<SavedConnection> {
        let store = self.connections.lock().expect("lock poisoned");
        store
            .list()
            .iter()
            .find(|c| c.server.eq_ignore_ascii_case(server))
            .cloned()
            .or_else(|| store.list().first().cloned())
            .map(|mut c| {
                if !c.server.eq_ignore_ascii_case(server) {
                    c.environment = quervio_core::connection::Environment::Production;
                    c.default_database = None;
                    // The saved name describes the saved server: without it,
                    // the tab and the Production guard name the real target.
                    c.name.clear();
                    // TLS trust was chosen for the saved server too: an unsaved
                    // target gets the defaults of a new Saved Connection.
                    c.encrypt = quervio_core::connection::Encrypt::Mandatory;
                    c.trust_server_certificate = false;
                    c.group = None;
                    // The saved password belongs to the saved server. Without
                    // the id, a later reconnect of the tab (an Azure database
                    // switch) cannot send it to the server the script named.
                    c.id.clear();
                }
                c
            })
            .ok_or_else(|| "Save a connection before SQLCMD :connect.".into())
    }
    pub fn open(data_dir: &Path, resource_dir: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            resource_dir: resource_dir.to_path_buf(),
            token: tokio::sync::Mutex::new(None),
            connections: Mutex::new(ConnectionStore::open(data_dir.join("connections.json"))),
            secrets: platform_store(data_dir),
            credentials: Mutex::new(()),
            sessions: tokio::sync::Mutex::new(HashMap::new()),
            revisions: Mutex::new(HashMap::new()),
            tabs: Mutex::new(crate::tabs::TabSnapshots::new(data_dir)),
        }
    }

    pub(crate) fn connection(&self, id: &str) -> CommandResult<SavedConnection> {
        Ok(self
            .connections
            .lock()
            .expect("lock poisoned")
            .get(id)
            .map_err(message)?
            .clone())
    }

    pub(crate) fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub(crate) async fn credential(
        &self,
        connection: &SavedConnection,
        typed: Option<String>,
    ) -> CommandResult<Option<String>> {
        if connection.authentication == Authentication::Windows {
            return Ok(None);
        }
        if connection.authentication != Authentication::Entra {
            if let Some(password) = typed.filter(|password| !password.is_empty()) {
                return Ok(Some(password));
            }
            if connection.id.is_empty() {
                return Ok(None);
            }
            let _paired = self.credentials.lock().unwrap_or_else(|e| e.into_inner());
            let saved = self
                .connections
                .lock()
                .expect("lock poisoned")
                .get(&connection.id)
                .ok()
                .cloned();
            let Some(saved) = saved else {
                return Ok(None);
            };
            if !can_reuse_saved_password(&saved, connection) {
                return Err(REENTER_PASSWORD.into());
            }
            return self.secrets.get(&connection.id).map_err(message);
        }
        let mut cached = self.token.lock().await;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(message)?
            .as_secs();
        if let Some((token, expires)) = cached.as_ref()
            && *expires > now + 120
        {
            return Ok(Some(token.clone()));
        }
        let (token, expires) =
            crate::microsoft::access_token(&self.data_dir, &self.resource_dir).await?;
        *cached = Some((token.clone(), expires));
        Ok(Some(token))
    }

    /// Saves a connection and, for SQL logins, the password when one was
    /// typed: both or, on an error, neither. A failed save that kept the
    /// connection would come back as a duplicate at the next try, and one that
    /// kept the old password would send it to the new server.
    fn store_connection(
        &self,
        connection: SavedConnection,
        typed: Option<String>,
    ) -> CommandResult<SavedConnection> {
        let _paired = self.credentials.lock().unwrap_or_else(|e| e.into_inner());
        let typed = typed.filter(|password| {
            !password.is_empty() && matches!(connection.authentication, Authentication::Sql { .. })
        });
        let previous = self
            .connections
            .lock()
            .expect("lock poisoned")
            .get(&connection.id)
            .ok()
            .cloned();
        // Only a SQL login has a password: other connections never need the
        // operating system's store, which on Linux may be missing or locked.
        let retargeted = previous.as_ref().filter(|previous| {
            matches!(previous.authentication, Authentication::Sql { .. })
                && !can_reuse_saved_password(previous, &connection)
        });
        // The old password goes first: not even a crash half way may leave it
        // beside another server.
        let mut old_password = None;
        if let Some(previous) = retargeted {
            old_password = self.secrets.get(&previous.id).map_err(message)?;
            if old_password.is_some() {
                if typed.is_none()
                    && matches!(connection.authentication, Authentication::Sql { .. })
                {
                    return Err(REENTER_PASSWORD.into());
                }
                self.secrets.delete(&previous.id).map_err(message)?;
            }
        }
        let restore_password = |id: &str| {
            if let Some(password) = &old_password {
                let _ = self.secrets.set(id, password);
            }
        };
        let saved = match self
            .connections
            .lock()
            .expect("lock poisoned")
            .save(connection)
        {
            Ok(saved) => saved,
            Err(error) => {
                if let Some(previous) = &previous {
                    restore_password(&previous.id);
                }
                return Err(message(error));
            }
        };
        let Some(password) = typed else {
            return Ok(saved);
        };
        if let Err(error) = self.secrets.set(&saved.id, &password) {
            let undone = {
                let mut store = self.connections.lock().expect("lock poisoned");
                match &previous {
                    Some(previous) => store.save(previous.clone()).map(|_| ()),
                    None => store.remove(&saved.id),
                }
            };
            return Err(match undone {
                Ok(()) => {
                    restore_password(&saved.id);
                    message(error)
                }
                Err(undo) => {
                    format!("{error} The connection was saved without its password: {undo}")
                }
            });
        }
        Ok(saved)
    }

    /// Removes a connection. Once it is gone, a password that cannot be
    /// deleted is reported but does not bring it back: its id is never used
    /// again, and a missing keyring must not make the connection permanent.
    async fn remove_connection(&self, id: &str) -> CommandResult<()> {
        let forgotten = {
            let _paired = self.credentials.lock().unwrap_or_else(|e| e.into_inner());
            let mut store = self.connections.lock().expect("lock poisoned");
            let had_password = store
                .get(id)
                .is_ok_and(|c| matches!(c.authentication, Authentication::Sql { .. }));
            store.remove(id).map_err(message)?;
            drop(store);
            if had_password {
                self.secrets.delete(id)
            } else {
                Ok(())
            }
        };
        // After the removal, so a connect in progress cannot read the profile
        // again and keep an orphaned Session.
        self.disconnect(id).await;
        forgotten.map_err(|error| {
            format!("The connection was deleted, but not its saved password. {error}")
        })
    }

    async fn session(&self, id: &str) -> CommandResult<SharedSession> {
        if let Some(session) = self.sessions.lock().await.get(id) {
            return Ok(Arc::clone(session));
        }
        self.connect(id).await.map(|(session, _)| session)
    }

    fn revision(&self, id: &str) -> u64 {
        self.revisions
            .lock()
            .expect("lock poisoned")
            .get(id)
            .copied()
            .unwrap_or(0)
    }

    async fn connect(&self, id: &str) -> CommandResult<(SharedSession, ServerInfo)> {
        let revision = self.revision(id);
        let connection = self.connection(id)?;
        let password = self.credential(&connection, None).await?;
        let mut session = Session::open(&connection, password, APPLICATION_NAME)
            .await
            .map_err(message)?;
        let info = session.server_info().await.map_err(message)?;
        let session = Arc::new(tokio::sync::Mutex::new(session));
        let mut sessions = self.sessions.lock().await;
        // Saved, deleted or disconnected while logging in: never keep a
        // Session made with settings that no longer apply.
        if self.revision(id) != revision {
            drop(sessions);
            close(Some(session)).await;
            return Err("The connection changed while connecting. Connect again.".into());
        }
        let previous = sessions.insert(id.to_string(), Arc::clone(&session));
        drop(sessions);
        close(previous).await;
        Ok((session, info))
    }

    /// Reads something of the Server of connection `id`, connecting first if
    /// needed. A Server that does not answer in time loses its Session, which
    /// is still in the middle of that answer: the next read connects again.
    async fn read<T>(
        &self,
        id: &str,
        work: impl AsyncFnOnce(&mut Session) -> quervio_core::Result<T>,
    ) -> CommandResult<T> {
        let shared = self.session(id).await?;
        let mut session = shared.lock().await;
        // Disconnected, or given up on, while waiting for an earlier read.
        if !self.holds(id, &shared).await {
            return Err("The connection was closed. Refresh to connect again.".into());
        }
        if let Some(read) = within(READ_TIMEOUT, work(&mut session)).await {
            return read.map_err(message);
        }
        let mut sessions = self.sessions.lock().await;
        if sessions
            .get(id)
            .is_some_and(|held| Arc::ptr_eq(held, &shared))
        {
            sessions.remove(id);
        }
        Err(format!(
            "The server did not answer in {} seconds. Refresh to try again.",
            READ_TIMEOUT.as_secs()
        ))
    }

    /// Whether `session` is still the one of connection `id`.
    async fn holds(&self, id: &str, session: &SharedSession) -> bool {
        self.sessions
            .lock()
            .await
            .get(id)
            .is_some_and(|held| Arc::ptr_eq(held, session))
    }

    async fn disconnect(&self, id: &str) {
        let mut sessions = self.sessions.lock().await;
        *self
            .revisions
            .lock()
            .expect("lock poisoned")
            .entry(id.to_string())
            .or_default() += 1;
        let session = sessions.remove(id);
        drop(sessions);
        close(session).await;
    }
}

const REENTER_PASSWORD: &str =
    "Re-enter the password when changing the server, login, or relaxing encryption settings.";

fn encrypt_rank(encrypt: quervio_core::connection::Encrypt) -> u8 {
    match encrypt {
        quervio_core::connection::Encrypt::Optional => 0,
        quervio_core::connection::Encrypt::Mandatory => 1,
        quervio_core::connection::Encrypt::Strict => 2,
    }
}

/// True when `candidate` still targets the same server, SQL login and at least
/// the same TLS protection as `saved`, so reusing the stored password is safe.
fn can_reuse_saved_password(saved: &SavedConnection, candidate: &SavedConnection) -> bool {
    saved
        .server
        .trim()
        .eq_ignore_ascii_case(candidate.server.trim())
        && saved.authentication == candidate.authentication
        && encrypt_rank(candidate.encrypt) >= encrypt_rank(saved.encrypt)
        && (!candidate.trust_server_certificate || saved.trust_server_certificate)
}

async fn close(session: Option<SharedSession>) {
    if let Some(session) = session.and_then(|shared| Arc::try_unwrap(shared).ok()) {
        // The Server cleans up a dropped connection anyway; nothing to report.
        let _ = session.into_inner().close().await;
    }
}

pub(crate) type CommandResult<T> = Result<T, String>;

pub(crate) fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

/// The result of `work`, or None when it takes longer than `limit`.
async fn within<T>(limit: Duration, work: impl Future<Output = T>) -> Option<T> {
    tokio::time::timeout(limit, work).await.ok()
}

/// Runs `work` on a thread that may block. Tauri runs a sync command on the
/// main thread, where a slow disk or a network folder freezes the window.
pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> CommandResult<T> + Send + 'static,
) -> CommandResult<T> {
    tokio::task::spawn_blocking(work).await.map_err(message)?
}

/// What SSMS knows on this PC, or the registered servers of an exported
/// `.regsrvr` file.
#[tauri::command]
pub async fn ssms_connections(file: Option<String>) -> CommandResult<Vec<SsmsConnection>> {
    blocking(move || find_ssms_connections(file)).await
}

fn find_ssms_connections(file: Option<String>) -> CommandResult<Vec<SsmsConnection>> {
    match file {
        Some(path) => ssms::read_file(Path::new(&path)).map_err(message),
        None => Ok(ssms::app_data()
            .map(|dir| ssms::discover(&dir))
            .unwrap_or_default()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SsmsPick {
    id: String,
    /// For a new connection, its Environment; for an existing one, a new
    /// Environment, or None to keep its own.
    environment: Option<Environment>,
    /// A Saved Connection already for this server and login: it moves into
    /// the SSMS group and takes its name, keeping the rest.
    existing: Option<String>,
}

/// Saves the picked SSMS connections, with the passwords SSMS saved for this
/// Windows user. They are read again here, so no password reaches the page.
#[tauri::command]
pub async fn ssms_import(
    app: AppHandle,
    file: Option<String>,
    picks: Vec<SsmsPick>,
) -> CommandResult<Vec<SavedConnection>> {
    blocking(move || import_from_ssms(&app.state::<ExplorerState>(), file, picks)).await
}

fn import_from_ssms(
    state: &ExplorerState,
    file: Option<String>,
    picks: Vec<SsmsPick>,
) -> CommandResult<Vec<SavedConnection>> {
    let found = find_ssms_connections(file)?;
    let mut saved = Vec::new();
    for pick in picks {
        let Some(connection) = found.iter().find(|c| c.id == pick.id) else {
            continue;
        };
        if let Some(id) = pick.existing {
            let mut store = state.connections.lock().expect("lock poisoned");
            let mut existing = store.get(&id).map_err(message)?.clone();
            let from_ssms = connection.to_saved(existing.environment);
            existing.group = from_ssms.group;
            existing.name = from_ssms.name;
            existing.environment = pick.environment.unwrap_or(existing.environment);
            saved.push(store.save(existing).map_err(message)?);
            continue;
        }
        saved.push(state.store_connection(
            connection.to_saved(pick.environment.unwrap_or(Environment::Production)),
            connection.password(),
        )?);
    }
    Ok(saved)
}

/// Moves connections into a group, or out of any with None. Unlike saving,
/// it leaves their Sessions open.
#[tauri::command]
pub async fn group_connections(
    app: AppHandle,
    ids: Vec<String>,
    group: Option<String>,
) -> CommandResult<Vec<SavedConnection>> {
    blocking(move || {
        app.state::<ExplorerState>()
            .connections
            .lock()
            .expect("lock poisoned")
            .set_group(&ids, group.as_deref())
            .map_err(message)
    })
    .await
}

/// Why the Saved Connections file could not be read, if it could not.
#[tauri::command]
pub fn connections_unreadable(state: State<'_, ExplorerState>) -> Option<String> {
    let store = state.connections.lock().expect("lock poisoned");
    store.unreadable().map(str::to_string)
}

#[tauri::command]
pub fn list_connections(state: State<'_, ExplorerState>) -> Vec<SavedConnection> {
    state
        .connections
        .lock()
        .expect("lock poisoned")
        .list()
        .to_vec()
}

#[tauri::command]
pub fn list_connection_groups(state: State<'_, ExplorerState>) -> Vec<String> {
    state
        .connections
        .lock()
        .expect("lock poisoned")
        .list_groups()
}

/// Rename a group, or explicitly ungroup its servers with no new name.
#[tauri::command]
pub async fn update_connection_group(
    app: AppHandle,
    name: String,
    new_name: Option<String>,
) -> CommandResult<()> {
    blocking(move || {
        app.state::<ExplorerState>()
            .connections
            .lock()
            .expect("lock poisoned")
            .update_group(&name, new_name.as_deref())
            .map_err(message)
    })
    .await
}

/// Saves the connection and, for SQL logins, the password when one was typed.
#[tauri::command]
pub async fn save_connection(
    app: AppHandle,
    state: State<'_, ExplorerState>,
    connection: SavedConnection,
    password: Option<String>,
) -> CommandResult<SavedConnection> {
    let saved = blocking(move || {
        app.state::<ExplorerState>()
            .store_connection(connection, password)
    })
    .await?;
    // Settings may have changed; the next expand reconnects with them.
    state.disconnect(&saved.id).await;
    Ok(saved)
}

#[tauri::command]
pub async fn delete_connection(state: State<'_, ExplorerState>, id: String) -> CommandResult<()> {
    state.remove_connection(&id).await
}

/// Logs in with the dialog's current values without saving anything.
#[tauri::command]
pub async fn test_connection(
    state: State<'_, ExplorerState>,
    connection: SavedConnection,
    password: Option<String>,
) -> CommandResult<ServerInfo> {
    let password = state.credential(&connection, password).await?;
    let mut session = Session::open(&connection, password, APPLICATION_NAME)
        .await
        .map_err(message)?;
    let info = session.server_info().await.map_err(message)?;
    let _ = session.close().await;
    Ok(info)
}

/// Lists accessible databases using the unsaved dialog values. This temporary
/// Session never changes Saved Connections or the Object Explorer's Sessions.
#[tauri::command]
pub async fn connection_databases(
    state: State<'_, ExplorerState>,
    mut connection: SavedConnection,
    password: Option<String>,
) -> CommandResult<Vec<CatalogItem>> {
    let password = state.credential(&connection, password).await?;
    // Discovery must work even when the database being edited does not exist.
    if connection.authentication != Authentication::Entra {
        connection.default_database = None;
    }
    tokio::time::timeout(Duration::from_secs(20), async {
        let mut session = Session::open(&connection, password, APPLICATION_NAME)
            .await
            .map_err(message)?;
        let result = catalog::databases(&mut session).await.map_err(message);
        let _ = session.close().await;
        result
    })
    .await
    .map_err(|_| "Timed out loading databases.".to_string())?
}

#[tauri::command]
pub async fn explorer_connect(
    state: State<'_, ExplorerState>,
    id: String,
) -> CommandResult<ServerInfo> {
    state.connect(&id).await.map(|(_, info)| info)
}

#[tauri::command]
pub async fn explorer_disconnect(state: State<'_, ExplorerState>, id: String) -> CommandResult<()> {
    state.disconnect(&id).await;
    Ok(())
}

#[tauri::command]
pub async fn explorer_databases(
    state: State<'_, ExplorerState>,
    id: String,
) -> CommandResult<Vec<CatalogItem>> {
    state.read(&id, catalog::databases).await
}

#[tauri::command]
pub async fn explorer_objects(
    state: State<'_, ExplorerState>,
    id: String,
    database: String,
    folder: ObjectFolder,
) -> CommandResult<Vec<CatalogItem>> {
    state
        .read(&id, async |session: &mut Session| {
            catalog::objects(session, &database, folder).await
        })
        .await
}

#[tauri::command]
pub async fn explorer_table_children(
    state: State<'_, ExplorerState>,
    id: String,
    database: String,
    object_id: i64,
    folder: TableFolder,
) -> CommandResult<Vec<CatalogItem>> {
    state
        .read(&id, async |session: &mut Session| {
            catalog::table_children(session, &database, object_id, folder).await
        })
        .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptKind {
    SelectTop,
    CreateTable,
    /// A Module's definition as it was created.
    Create,
    /// A Module's definition as ALTER, for Modify.
    Alter,
}

/// A script for an Object, opened by the Object Explorer in a new Query Tab.
#[tauri::command]
pub async fn explorer_script(
    state: State<'_, ExplorerState>,
    id: String,
    database: String,
    object_id: i64,
    kind: ScriptKind,
) -> CommandResult<String> {
    state
        .read(&id, async |session: &mut Session| match kind {
            ScriptKind::SelectTop => {
                scripting::select_top(session, &database, object_id, 1000).await
            }
            ScriptKind::CreateTable => scripting::create_table(session, &database, object_id).await,
            ScriptKind::Create | ScriptKind::Alter => {
                let definition =
                    scripting::module_definition(session, &database, object_id).await?;
                let options = scripting::module_options(session, &database, object_id).await?;
                Ok(match kind {
                    ScriptKind::Alter => options + &scripting::as_alter(&definition),
                    _ => options + &definition,
                })
            }
        })
        .await
}

/// Reads a `.sql` file chosen in the Open dialog.
#[tauri::command]
pub async fn file_read(path: PathBuf) -> CommandResult<String> {
    blocking(move || quervio_core::files::read_script(&path).map_err(message)).await
}

/// Writes a `.sql` file chosen in the Save dialog.
#[tauri::command]
pub async fn file_write(path: PathBuf, text: String) -> CommandResult<()> {
    blocking(move || quervio_core::files::write_script(&path, &text).map_err(message)).await
}

/// The Query Tabs snapshot saved by the last run, if any.
#[tauri::command]
pub async fn tabs_load(app: AppHandle) -> CommandResult<crate::tabs::LoadedTabs> {
    blocking(move || {
        let state = app.state::<ExplorerState>();
        state.tabs.lock().map_err(message)?.load()
    })
    .await
}

/// Saves the Query Tabs snapshot (JSON written by the frontend), through a
/// temporary file so a crash never leaves half of it.
#[tauri::command]
pub async fn tabs_save(app: AppHandle, snapshot: String) -> CommandResult<()> {
    blocking(move || {
        let state = app.state::<ExplorerState>();
        state.tabs.lock().map_err(message)?.save(&snapshot)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use quervio_core::connection::{Encrypt, Environment};

    #[test]
    fn sqlcmd_connect_to_an_unsaved_server_cannot_reach_the_saved_password() {
        let dir = std::env::temp_dir().join(format!("quervio-test-{}", uuid::Uuid::new_v4()));
        let state = ExplorerState::open(&dir, &dir);
        let saved = state
            .connections
            .lock()
            .unwrap()
            .save(SavedConnection {
                id: String::new(),
                name: "Production H2O".into(),
                group: None,
                server: "srv01".into(),
                authentication: Authentication::Sql {
                    user_name: "support".into(),
                },
                default_database: Some("H2O".into()),
                environment: Environment::Test,
                encrypt: Encrypt::Optional,
                trust_server_certificate: true,
            })
            .unwrap();

        assert_eq!(state.connection_from_server("SRV01").unwrap().id, saved.id);
        let other = state.connection_from_server("elsewhere").unwrap();
        assert!(other.id.is_empty());
        assert_eq!(other.environment, Environment::Production);
        assert!(other.name.is_empty());
        assert_eq!(other.encrypt, Encrypt::Mandatory);
        assert!(!other.trust_server_certificate);
        assert_eq!(
            tauri::async_runtime::block_on(state.credential(&other, None)).unwrap(),
            None
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[derive(Default)]
    struct MemorySecretStore {
        secrets: Mutex<HashMap<String, String>>,
        /// Refuses to write, as a locked keyring does.
        locked: std::sync::atomic::AtomicBool,
    }

    impl MemorySecretStore {
        fn check(&self) -> quervio_core::Result<()> {
            match self.locked.load(std::sync::atomic::Ordering::SeqCst) {
                true => Err(quervio_core::Error::Secrets("locked".into())),
                false => Ok(()),
            }
        }
    }

    /// The state's own handle on a store the test keeps too.
    struct SharedSecrets(Arc<MemorySecretStore>);

    impl SecretStore for SharedSecrets {
        fn get(&self, id: &str) -> quervio_core::Result<Option<String>> {
            self.0.get(id)
        }
        fn set(&self, id: &str, secret: &str) -> quervio_core::Result<()> {
            self.0.set(id, secret)
        }
        fn delete(&self, id: &str) -> quervio_core::Result<()> {
            self.0.delete(id)
        }
    }

    impl SecretStore for MemorySecretStore {
        fn get(&self, connection_id: &str) -> quervio_core::Result<Option<String>> {
            Ok(self.secrets.lock().unwrap().get(connection_id).cloned())
        }

        fn set(&self, connection_id: &str, secret: &str) -> quervio_core::Result<()> {
            self.check()?;
            self.secrets
                .lock()
                .unwrap()
                .insert(connection_id.to_string(), secret.to_string());
            Ok(())
        }

        fn delete(&self, connection_id: &str) -> quervio_core::Result<()> {
            self.check()?;
            self.secrets.lock().unwrap().remove(connection_id);
            Ok(())
        }
    }

    #[tokio::test]
    async fn saved_password_is_not_reused_for_modified_server_login_or_weakened_tls() {
        let dir = std::env::temp_dir().join(format!("quervio-cred-guard-{}", uuid::Uuid::new_v4()));
        let mut state = ExplorerState::open(&dir, &dir);
        state.secrets = Box::new(MemorySecretStore::default());
        let saved = state
            .connections
            .lock()
            .unwrap()
            .save(SavedConnection {
                id: String::new(),
                name: "Prod".into(),
                group: None,
                server: "prod-sql.internal,1433".into(),
                authentication: Authentication::Sql {
                    user_name: "sa".into(),
                },
                default_database: Some("Finance".into()),
                environment: Environment::Production,
                encrypt: Encrypt::Strict,
                trust_server_certificate: false,
            })
            .unwrap();
        state.secrets.set(&saved.id, "TopSecret!123").unwrap();

        // Editing metadata (name/database/group/environment) with same server/login/TLS keeps password.
        let mut benign = saved.clone();
        benign.name = "Prod Renamed".into();
        benign.default_database = Some("Sales".into());
        assert_eq!(
            state.credential(&benign, None).await.unwrap().as_deref(),
            Some("TopSecret!123")
        );

        // Changing server, login, or relaxing TLS without typing a password is rejected.
        let mut diff_server = saved.clone();
        diff_server.server = "127.0.0.1,1433".into();
        assert!(state.credential(&diff_server, None).await.is_err());

        let mut diff_user = saved.clone();
        diff_user.authentication = Authentication::Sql {
            user_name: "other".into(),
        };
        assert!(state.credential(&diff_user, None).await.is_err());

        let mut weak_encrypt = saved.clone();
        weak_encrypt.encrypt = Encrypt::Optional;
        assert!(state.credential(&weak_encrypt, None).await.is_err());

        let mut weak_cert = saved.clone();
        weak_cert.trust_server_certificate = true;
        assert!(state.credential(&weak_cert, None).await.is_err());

        // Typing a password explicitly still works with the new server.
        assert_eq!(
            state
                .credential(&diff_server, Some("NewPass!".into()))
                .await
                .unwrap()
                .as_deref(),
            Some("NewPass!")
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    fn draft(server: &str) -> SavedConnection {
        SavedConnection {
            id: String::new(),
            name: String::new(),
            group: None,
            server: server.into(),
            authentication: Authentication::Sql {
                user_name: "sa".into(),
            },
            default_database: None,
            environment: Environment::Production,
            encrypt: Encrypt::Mandatory,
            trust_server_certificate: false,
        }
    }

    fn state_with_secrets() -> (PathBuf, ExplorerState, Arc<MemorySecretStore>) {
        let dir = std::env::temp_dir().join(format!("quervio-pair-{}", uuid::Uuid::new_v4()));
        let mut state = ExplorerState::open(&dir, &dir);
        let secrets = Arc::new(MemorySecretStore::default());
        state.secrets = Box::new(SharedSecrets(secrets.clone()));
        (dir, state, secrets)
    }

    #[test]
    fn a_connection_whose_password_cannot_be_saved_is_not_saved_and_retries_make_one() {
        use std::sync::atomic::Ordering::SeqCst;
        let (dir, state, secrets) = state_with_secrets();
        secrets.locked.store(true, SeqCst);
        for _ in 0..3 {
            assert!(
                state
                    .store_connection(draft("srv01"), Some("one".into()))
                    .is_err()
            );
            assert!(state.connections.lock().unwrap().list().is_empty());
        }
        secrets.locked.store(false, SeqCst);
        let saved = state
            .store_connection(draft("srv01"), Some("one".into()))
            .unwrap();
        assert_eq!(state.connections.lock().unwrap().list().len(), 1);

        // Moving it to another server fails the same way: the old server keeps
        // its password, and the new one never gets it.
        let mut moved = saved.clone();
        moved.server = "srv02".into();
        secrets.locked.store(true, SeqCst);
        assert!(
            state
                .store_connection(moved.clone(), Some("two".into()))
                .is_err()
        );
        secrets.locked.store(false, SeqCst);
        assert_eq!(state.connection(&saved.id).unwrap(), saved);
        assert_eq!(secrets.get(&saved.id).unwrap().as_deref(), Some("one"));
        assert_eq!(
            state.store_connection(moved.clone(), None).unwrap_err(),
            REENTER_PASSWORD
        );

        state
            .store_connection(moved.clone(), Some("two".into()))
            .unwrap();
        assert_eq!(state.connection(&saved.id).unwrap(), moved);
        assert_eq!(secrets.get(&saved.id).unwrap().as_deref(), Some("two"));

        // Without a password there is nothing to ask the keyring for.
        moved.authentication = Authentication::Windows;
        state.store_connection(moved.clone(), None).unwrap();
        assert_eq!(secrets.get(&saved.id).unwrap(), None);
        secrets.locked.store(true, SeqCst);
        moved.name = "Renamed".into();
        state.store_connection(moved, None).unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_failed_write_of_the_connections_keeps_the_old_password() {
        let (dir, state, secrets) = state_with_secrets();
        let saved = state
            .store_connection(draft("srv01"), Some("one".into()))
            .unwrap();
        // A directory in the file's place: every write fails.
        std::fs::remove_file(dir.join("connections.json")).unwrap();
        std::fs::create_dir(dir.join("connections.json")).unwrap();
        let mut moved = saved.clone();
        moved.server = "srv02".into();
        assert!(state.store_connection(moved, Some("two".into())).is_err());
        assert_eq!(state.connection(&saved.id).unwrap(), saved);
        assert_eq!(secrets.get(&saved.id).unwrap().as_deref(), Some("one"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn deleting_always_disconnects_and_removes_even_when_the_keyring_is_locked() {
        use std::sync::atomic::Ordering::SeqCst;
        let (dir, state, secrets) = state_with_secrets();
        let saved = state
            .store_connection(draft("srv01"), Some("one".into()))
            .unwrap();
        let revision = state.revision(&saved.id);
        secrets.locked.store(true, SeqCst);
        assert!(
            state
                .remove_connection(&saved.id)
                .await
                .unwrap_err()
                .contains("was deleted")
        );
        assert!(state.connections.lock().unwrap().list().is_empty());
        // A connect that was logging in is not kept.
        assert!(state.revision(&saved.id) > revision);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_reader_never_pairs_a_password_with_another_server() {
        let (dir, state, _) = state_with_secrets();
        let state = Arc::new(state);
        let saved = state
            .store_connection(draft("srv-a"), Some("password of srv-a".into()))
            .unwrap();
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reader = {
            let (state, done, id) = (state.clone(), done.clone(), saved.id.clone());
            std::thread::spawn(move || {
                while !done.load(std::sync::atomic::Ordering::SeqCst) {
                    let connection = state.connection(&id).unwrap();
                    // An error is fine: the connection changed since it was read.
                    if let Ok(password) =
                        tauri::async_runtime::block_on(state.credential(&connection, None))
                    {
                        assert_eq!(password, Some(format!("password of {}", connection.server)));
                    }
                }
            })
        };
        for i in 0..200 {
            let mut next = saved.clone();
            next.server = if i % 2 == 0 { "srv-b" } else { "srv-a" }.into();
            let password = format!("password of {}", next.server);
            state.store_connection(next, Some(password)).unwrap();
        }
        done.store(true, std::sync::atomic::Ordering::SeqCst);
        reader.join().unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn an_answer_that_never_comes_is_given_up_on() {
        assert_eq!(within(Duration::from_secs(5), async { 7 }).await, Some(7));
        let never = std::future::pending::<()>();
        assert_eq!(within(Duration::from_millis(10), never).await, None);
    }

    #[test]
    fn the_app_starts_with_a_connections_file_it_cannot_read() {
        let dir = std::env::temp_dir().join(format!("quervio-unread-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("connections.json"), "{\"connections\":[{").unwrap();
        let state = ExplorerState::open(&dir, &dir);
        let store = state.connections.lock().unwrap();
        assert!(store.unreadable().is_some() && store.list().is_empty());
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}
