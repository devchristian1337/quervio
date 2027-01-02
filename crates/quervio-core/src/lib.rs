//! Quervio domain logic: talking to the Server, splitting scripts into
//! Batches, spotting Destructive Statements, scripting Objects and holding
//! Result Sets. Nothing in here depends on Tauri, so it can be tested
//! against a real SQL Server without starting the app.
//!
//! Terms follow `GLOSSARY.md` at the repository root.

pub mod batch;
pub mod catalog;
pub mod connection;
pub mod error;
pub mod execution;
pub mod files;
pub mod format;
pub mod guard;
pub mod management;
pub mod results;
pub mod scripting;
pub mod secrets;
pub mod session;
pub mod sql_format;
pub mod sqlcmd;
pub mod ssms;
mod tsql;
mod xlsx;

pub use error::{Error, Result};
