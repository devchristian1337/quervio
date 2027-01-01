//! The license terms of the Microsoft components in the bridge.
//!
//! DacFx, the SNI library and, on Windows, the .NET runtime may be distributed
//! only to users who agree to terms that protect them as much as their own. So
//! the bridge starts only once these were accepted, on this profile. A change
//! in the texts asks again.
use crate::explorer::{CommandResult, ExplorerState, message};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::State;

/// How the page recognizes the refusal (src/lib/invoke.ts). What follows is for
/// the places that only show it.
pub const REQUIRED: &str =
    "MICROSOFT_TERMS_REQUIRED: The terms of the Microsoft components were not accepted.";

const TEXTS: &[(&str, &str)] = &[
    (
        "Terms for the Microsoft components in Quervio",
        include_str!("../../licenses/microsoft/END_USER_TERMS.txt"),
    ),
    (
        "SQL Server Data-Tier Application Framework (DacFx)",
        include_str!("../../licenses/microsoft/DacFx.txt"),
    ),
    #[cfg(windows)]
    (
        "Microsoft.Data.SqlClient.SNI library",
        include_str!("../../licenses/microsoft/SqlClient-SNI.txt"),
    ),
    #[cfg(windows)]
    (
        "Microsoft .NET Library",
        include_str!("../../licenses/microsoft/dotnet-library.txt"),
    ),
];

#[derive(Serialize)]
pub struct Text {
    title: &'static str,
    text: &'static str,
}

#[derive(Serialize)]
pub struct Terms {
    /// Names these texts: accepting sends it back.
    id: String,
    accepted: bool,
    texts: Vec<Text>,
}

/// FNV-1a over the texts. It tells versions apart, it does not protect them.
fn id() -> String {
    let hash = TEXTS
        .iter()
        // A checkout with CRLF line ends holds the same terms.
        .flat_map(|(_, text)| text.bytes().filter(|byte| *byte != b'\r'))
        .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
    format!("{hash:016x}")
}

fn file(data_dir: &Path) -> PathBuf {
    data_dir.join("components/microsoft-terms.json")
}

fn accepted(data_dir: &Path) -> bool {
    std::fs::read(file(data_dir))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .is_some_and(|saved| saved["accepted"] == id())
}

/// Refuses to start the bridge before the terms are accepted.
pub fn require(data_dir: &Path) -> CommandResult<()> {
    if accepted(data_dir) {
        Ok(())
    } else {
        Err(REQUIRED.into())
    }
}

fn accept(data_dir: &Path, shown: &str) -> CommandResult<()> {
    let id = id();
    if shown != id {
        return Err("The terms changed. Read them again.".into());
    }
    let file = file(data_dir);
    std::fs::create_dir_all(data_dir.join("components")).map_err(message)?;
    std::fs::write(file, serde_json::json!({ "accepted": id }).to_string()).map_err(message)
}

#[tauri::command]
pub fn microsoft_terms(explorer: State<'_, ExplorerState>) -> Terms {
    Terms {
        id: id(),
        accepted: accepted(explorer.data_dir()),
        texts: TEXTS
            .iter()
            .map(|&(title, text)| Text { title, text })
            .collect(),
    }
}

#[tauri::command]
pub fn microsoft_terms_accept(explorer: State<'_, ExplorerState>, id: String) -> CommandResult<()> {
    accept(explorer.data_dir(), &id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bridge_waits_for_the_terms_that_were_shown() {
        let dir = std::env::temp_dir().join(format!("quervio-terms-{}", uuid::Uuid::new_v4()));
        assert_eq!(require(&dir).unwrap_err(), REQUIRED);
        assert!(accept(&dir, "an older text").is_err());
        assert!(require(&dir).is_err());
        accept(&dir, &id()).unwrap();
        require(&dir).unwrap();
        // Terms accepted before a change in the texts do not count.
        std::fs::write(file(&dir), r#"{"accepted":"0000000000000000"}"#).unwrap();
        assert!(require(&dir).is_err());
        std::fs::write(file(&dir), "damaged").unwrap();
        assert!(require(&dir).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn entra_sign_in_also_waits_for_the_terms() {
        let dir = std::env::temp_dir().join(format!("quervio-terms-{}", uuid::Uuid::new_v4()));
        let refused = tauri::async_runtime::block_on(crate::microsoft::access_token(&dir, &dir));
        assert_eq!(refused.unwrap_err(), REQUIRED);
    }
}
