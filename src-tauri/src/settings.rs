//! The user's settings, stored as JSON written by the frontend. Rust only
//! keeps the file; the shape and the defaults live in src/stores/settings.ts.

use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use tauri::State;

use crate::explorer::{CommandResult, message};

pub struct SettingsState {
    path: PathBuf,
    /// Set when the file could not be read as settings: the page then runs on
    /// the defaults, and saving them must not destroy what is in the file.
    unreadable: Mutex<bool>,
}

impl SettingsState {
    pub fn new(data_dir: &std::path::Path) -> Self {
        Self {
            path: data_dir.join("settings.json"),
            unreadable: Mutex::new(false),
        }
    }

    pub fn load(&self) -> CommandResult<Option<String>> {
        let mut unreadable = self.unreadable.lock().map_err(message)?;
        let loaded = match std::fs::read_to_string(&self.path) {
            // Tolerate a BOM, e.g. if the file was edited with Notepad.
            Ok(text) => {
                validate(text.trim_start_matches('\u{feff}')).map(|text| Some(text.to_string()))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(message(error)),
        };
        *unreadable = loaded.is_err();
        loaded
    }

    pub fn save(&self, settings: &str) -> CommandResult<()> {
        validate(settings)?;
        let mut unreadable = self.unreadable.lock().map_err(message)?;
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(message)?;
        }
        let temporary = self
            .path
            .with_file_name(format!("settings.json.tmp.{}", uuid::Uuid::new_v4()));
        let written = (|| -> CommandResult<()> {
            let mut file = std::fs::File::create(&temporary).map_err(message)?;
            file.write_all(settings.as_bytes()).map_err(message)?;
            file.sync_all().map_err(message)?;
            drop(file);
            if *unreadable && self.path.exists() {
                // If it cannot be set aside, it is not overwritten either.
                std::fs::rename(&self.path, self.path.with_file_name("settings.json.bak"))
                    .map_err(message)?;
            }
            std::fs::rename(&temporary, &self.path).map_err(message)
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&temporary);
        } else {
            *unreadable = false;
        }
        written
    }
}

fn validate(settings: &str) -> CommandResult<&str> {
    match serde_json::from_str::<serde_json::Value>(settings) {
        Ok(value) if value.is_object() => Ok(settings),
        _ => Err("Settings must be a valid JSON object.".into()),
    }
}

/// The saved settings, if any.
#[tauri::command]
pub fn settings_load(state: State<'_, SettingsState>) -> CommandResult<Option<String>> {
    state.load()
}

/// Saves the settings through a temporary file, so a crash never leaves
/// half of it.
#[tauri::command]
pub fn settings_save(state: State<'_, SettingsState>, settings: String) -> CommandResult<()> {
    state.save(&settings)
}

/// Where Quervio keeps its files, for the About page.
#[tauri::command]
pub fn settings_data_dir(state: State<'_, SettingsState>) -> String {
    state
        .path
        .parent()
        .map(|dir| dir.display().to_string())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn a_file_that_cannot_be_read_as_settings_is_kept_when_the_defaults_replace_it() {
        let dir = std::env::temp_dir().join(format!("quervio-settings-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (path, backup) = (dir.join("settings.json"), dir.join("settings.json.bak"));
        for broken in [
            &b"{\"theme\": \"dark\", // mine"[..],
            b"[]",
            &[0xff, 0xfe, 0x7b],
        ] {
            std::fs::write(&path, broken).unwrap();
            let state = SettingsState::new(&dir);
            assert!(state.load().is_err());
            state.save("{\"theme\":\"light\"}").unwrap();
            assert_eq!(std::fs::read(&backup).unwrap(), broken);
            // Only that once: from here on the file is the app's own.
            state.save("{\"theme\":\"system\"}").unwrap();
            assert_eq!(std::fs::read(&backup).unwrap(), broken);
            assert_eq!(
                state.load().unwrap().as_deref(),
                Some("{\"theme\":\"system\"}")
            );
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn settings_save_rejects_invalid_json_and_serializes_concurrent_writes() {
        let dir = std::env::temp_dir().join(format!("quervio-settings-{}", uuid::Uuid::new_v4()));
        let state = Arc::new(SettingsState::new(&dir));

        state.save("{\"theme\":\"dark\"}").unwrap();
        for bad in ["", "{corrupt", "[]", "null", "123"] {
            assert!(state.save(bad).is_err(), "expected rejection for {bad:?}");
        }
        assert_eq!(
            state.load().unwrap().as_deref(),
            Some("{\"theme\":\"dark\"}")
        );

        let mut handles = Vec::new();
        for t in 0..8 {
            let st = Arc::clone(&state);
            handles.push(std::thread::spawn(move || {
                for i in 0..50 {
                    let body = format!("{{\"thread\":{t},\"iter\":{i}}}");
                    st.save(&body).unwrap();
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        let final_text = state.load().unwrap().unwrap();
        assert!(
            serde_json::from_str::<serde_json::Value>(&final_text)
                .unwrap()
                .is_object()
        );
        // No leftover temp files.
        let leftover: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(
            leftover.is_empty(),
            "unexpected leftover temp files: {leftover:?}"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
