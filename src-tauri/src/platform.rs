//! Names and commands that differ between the supported desktop platforms.
#[cfg(windows)]
use std::path::PathBuf;

pub const BRIDGE: &str = if cfg!(windows) {
    "Quervio.MicrosoftBridge.exe"
} else {
    "Quervio.MicrosoftBridge"
};

pub const SQLTOOLS: &[&str] = if cfg!(windows) {
    &[
        "MicrosoftSqlToolsServiceLayer.exe",
        "Microsoft.SqlTools.ServiceLayer.exe",
    ]
} else {
    &[
        "MicrosoftSqlToolsServiceLayer",
        "Microsoft.SqlTools.ServiceLayer",
    ]
};

pub fn microsoft_resources() -> &'static str {
    if cfg!(target_os = "linux") {
        "resources/linux/microsoft"
    } else {
        "resources/microsoft"
    }
}

pub fn local_shell(text: &str) -> tokio::process::Command {
    #[cfg(windows)]
    let mut command = {
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| r"C:\Windows".into());
        // cmd.exe parses its own command line and misreads argv[0] when it
        // contains a forward slash. Build the path with native separators.
        let mut command = tokio::process::Command::new(root.join("System32").join("cmd.exe"));
        // cmd.exe reads its command line itself. Passed as an argument, the
        // text would be quoted for CommandLineToArgvW and every `"` would
        // become `\"`, which cmd.exe does not undo. With /S it removes only
        // the outer quotes added here and runs the rest exactly as written.
        command
            .args(["/D", "/S", "/C"])
            .raw_arg(format!("\"{text}\""));
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = system_command("/bin/sh");
        command.args(["-c", text]);
        command
    };
    crate::processes::configure(&mut command);
    command
}

/// A program of the system, not one of the package.
///
/// The AppImage launcher points variables such as `LD_LIBRARY_PATH` and `PATH`
/// at the package, and child processes inherit them. The system's `curl` then
/// loads the package's older `libcurl` and stops: leave those folders out.
#[cfg(not(windows))]
pub fn system_command(program: &str) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(program);
    let Some(package) = std::env::var_os("APPDIR").filter(|package| !package.is_empty()) else {
        return command;
    };
    for (name, value) in std::env::vars_os() {
        match without_package(&value, package.as_ref()) {
            Some(rest) if rest.is_empty() => command.env_remove(name),
            Some(rest) => command.env(name, rest),
            None => continue,
        };
    }
    command
}

/// The folders of a list outside the package; None when all of them are.
#[cfg(not(windows))]
fn without_package(
    value: &std::ffi::OsStr,
    package: &std::path::Path,
) -> Option<std::ffi::OsString> {
    let folders: Vec<_> = std::env::split_paths(value).collect();
    if !folders.iter().any(|folder| folder.starts_with(package)) {
        return None;
    }
    // An empty entry would mean the current folder, which is in the package.
    let outside = folders
        .iter()
        .filter(|folder| !folder.as_os_str().is_empty() && !folder.starts_with(package));
    std::env::join_paths(outside).ok()
}

pub fn component_name(kind: &str, path: &std::path::Path) -> bool {
    let name = path.file_name().and_then(|name| name.to_str());
    match kind {
        "bridge" => name == Some(BRIDGE),
        "language" => name.is_some_and(|name| SQLTOOLS.contains(&name)),
        _ => false,
    }
}

/// The folder a Save dialog starts in, when the system's own choice is wrong.
///
/// The AppImage launcher makes the package's own `usr` folder the current one,
/// and WebKit needs it there to find its processes. GTK opens Save dialogs in
/// the current folder: that is a read-only mount, or a copy left in `/tmp`.
#[tauri::command]
pub fn save_folder(app: tauri::AppHandle) -> Option<std::path::PathBuf> {
    use tauri::Manager;
    let package = std::env::var_os("APPDIR")?;
    let current = std::env::current_dir().ok()?;
    if !inside(&current, package.as_ref()) {
        return None;
    }
    app.path().home_dir().ok()
}

fn inside(folder: &std::path::Path, package: &std::path::Path) -> bool {
    match (folder.canonicalize(), package.canonicalize()) {
        (Ok(folder), Ok(package)) => folder.starts_with(package),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    #[cfg(not(windows))]
    #[test]
    fn system_programs_do_not_get_the_folders_of_the_package() {
        let rest = |value: &str| super::without_package(value.as_ref(), "/tmp/.mount_Q".as_ref());
        assert_eq!(
            rest("/tmp/.mount_Q/usr/lib/:/tmp/.mount_Q//lib64:"),
            Some("".into())
        );
        assert_eq!(
            rest("/tmp/.mount_Q/usr/lib:/opt/oracle/lib:"),
            Some("/opt/oracle/lib".into())
        );
        assert_eq!(rest("/tmp/.mount_Q"), Some("".into()));
        // Whatever does not name the package stays as it is.
        for value in [
            "/usr/bin:/bin",
            "/tmp/.mount_Quervio/usr/lib",
            "Adwaita:dark",
            "https://proxy:8080",
            "",
        ] {
            assert_eq!(rest(value), None, "{value}");
        }
    }

    #[test]
    fn save_dialogs_leave_only_the_package_folder() {
        let package = std::env::temp_dir().join(format!("quervio-appdir-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(package.join("usr")).unwrap();
        assert!(super::inside(&package.join("usr"), &package));
        assert!(!super::inside(&std::env::temp_dir(), &package));
        assert!(!super::inside(&package, &package.join("missing")));
        std::fs::remove_dir_all(package).unwrap();
    }

    #[tokio::test]
    async fn local_shell_executes_and_reports_failure() {
        let result = super::local_shell("echo quervio-shell")
            .output()
            .await
            .unwrap();
        assert!(
            result.status.success(),
            "status={} stderr={}",
            result.status,
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(String::from_utf8_lossy(&result.stdout).contains("quervio-shell"));
        assert!(
            !super::local_shell("exit 7")
                .status()
                .await
                .unwrap()
                .success()
        );
    }

    #[tokio::test]
    async fn local_shell_runs_quotes_as_written() {
        // The previewed SQLCMD `!!` text is what runs: quotes stay quotes.
        let result = super::local_shell(r#"echo "quervio shell""#)
            .output()
            .await
            .unwrap();
        assert!(result.status.success());
        let text = String::from_utf8_lossy(&result.stdout);
        assert!(!text.contains('\\'), "{text}");
        assert!(text.contains("quervio shell"), "{text}");
    }
}
