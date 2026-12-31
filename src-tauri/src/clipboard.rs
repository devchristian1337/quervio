//! Text on the system clipboard, for the page and for result copies.
//!
//! On Linux it is GTK's clipboard, the one the window itself uses. The
//! clipboard plugin speaks X11 there, or a Wayland protocol GNOME lacks: in a
//! Wayland session it fails wherever XWayland is missing, as in the Flatpak.
use crate::explorer::{message, CommandResult};

#[tauri::command]
pub async fn clipboard_write(app: tauri::AppHandle, text: String) -> CommandResult<()> {
    write_text(&app, text).await
}

/// Without text on the clipboard: empty on Linux, an error from the plugin elsewhere.
/// GTK gives line ends as LF.
#[tauri::command]
pub async fn clipboard_read(app: tauri::AppHandle) -> CommandResult<String> {
    read_text(&app).await
}

#[cfg(target_os = "linux")]
pub async fn write_text(app: &tauri::AppHandle, text: String) -> CommandResult<()> {
    let (done, written) = tokio::sync::oneshot::channel();
    // GTK belongs to the main thread.
    app.run_on_main_thread(move || {
        gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).set_text(&text);
        let _ = done.send(());
    })
    .map_err(message)?;
    written.await.map_err(message)
}

#[cfg(target_os = "linux")]
async fn read_text(app: &tauri::AppHandle) -> CommandResult<String> {
    let (done, read) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        // Asynchronous: the owner may be this very window, which must keep
        // answering while the text is on its way.
        gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).request_text(move |_, text| {
            let _ = done.send(text.unwrap_or_default().to_owned());
        });
    })
    .map_err(message)?;
    read.await.map_err(message)
}

#[cfg(not(target_os = "linux"))]
pub async fn write_text(app: &tauri::AppHandle, text: String) -> CommandResult<()> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard().write_text(text).map_err(message)
}

#[cfg(not(target_os = "linux"))]
async fn read_text(app: &tauri::AppHandle) -> CommandResult<String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard().read_text().map_err(message)
}
