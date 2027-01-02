//! Writing files whole, and `.sql` files as SSMS writes them: UTF-8 or UTF-16
//! with a byte order mark, or older files in the Windows ANSI code page (1252).

use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};

use encoding_rs::{UTF_16BE, UTF_16LE, WINDOWS_1252};

use crate::error::Result;

/// Writes a file whole or not at all: `write` fills a flushed temporary file
/// beside `path`, which then takes its place. A crash, a full disk or an error
/// leaves the file that was there. A link keeps pointing to its file, which is
/// the one replaced, and on Unix the file keeps its permissions.
///
/// # Errors
///
/// Whatever `write` returns, and any error creating or replacing the file.
pub fn write_atomic(
    path: &Path,
    write: impl FnOnce(&mut BufWriter<File>) -> io::Result<()>,
) -> io::Result<()> {
    let target = link_target(path);
    let Some(name) = target.file_name() else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the path has no file name",
        ));
    };
    // Unique, so that two writers never share it, and never a file of the user's.
    let mut temporary = name.to_os_string();
    temporary.push(format!(".{}.tmp", uuid::Uuid::new_v4().simple()));
    let temporary = target.with_file_name(temporary);
    let written = (|| {
        let file = File::options()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        // On Windows a new file takes its access rights from the folder.
        #[cfg(unix)]
        if let Ok(replaced) = fs::metadata(&target) {
            file.set_permissions(replaced.permissions())?;
        }
        let mut writer = BufWriter::new(file);
        write(&mut writer)?;
        writer.into_inner()?.sync_all()?;
        fs::rename(&temporary, &target)
    })();
    if written.is_err() {
        // Best effort: what matters is the error that led here.
        let _ = fs::remove_file(&temporary);
    }
    written
}

/// [`write_atomic`] for the app's own files, whose folder may not exist yet.
///
/// # Errors
///
/// Any error creating the folder or replacing the file.
pub fn write_app_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    write_atomic(path, |out| out.write_all(bytes))
}

/// [`write_app_file`] over a file the app could not read, which first goes to
/// `<name>.bak`. If it cannot be kept there, it is not overwritten either.
///
/// # Errors
///
/// Any error copying the old file, creating the folder or replacing the file.
pub fn write_app_file_keeping_backup(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut backup = path.file_name().unwrap_or_default().to_os_string();
    backup.push(".bak");
    match fs::copy(path, path.with_file_name(backup)) {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    write_app_file(path, bytes)
}

/// The file a link leads to; any other path as it is.
fn link_target(path: &Path) -> PathBuf {
    let is_link = fs::symlink_metadata(path).is_ok_and(|found| found.file_type().is_symlink());
    if is_link && let Ok(target) = fs::canonicalize(path) {
        return target;
    }
    path.to_path_buf()
}

/// Reads a script, detecting its encoding.
pub fn read_script(path: &Path) -> Result<String> {
    Ok(decode(&fs::read(path)?))
}

/// Writes a script as UTF-8 with a BOM, which SSMS and Notepad both read
/// back correctly, with Windows line endings.
pub fn write_script(path: &Path, text: &str) -> Result<()> {
    let normalized = text
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\r\n");
    write_atomic(path, |out| {
        out.write_all(b"\xEF\xBB\xBF")?;
        out.write_all(normalized.as_bytes())
    })?;
    Ok(())
}

fn decode(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(b"\xEF\xBB\xBF") {
        return String::from_utf8_lossy(rest).into_owned();
    }
    if let Some(rest) = bytes.strip_prefix(b"\xFF\xFE") {
        return UTF_16LE.decode_without_bom_handling(rest).0.into_owned();
    }
    if let Some(rest) = bytes.strip_prefix(b"\xFE\xFF") {
        return UTF_16BE.decode_without_bom_handling(rest).0.into_owned();
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_string(),
        // Not UTF-8: an old script saved in the ANSI code page.
        Err(_) => WINDOWS_1252
            .decode_without_bom_handling(bytes)
            .0
            .into_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_every_encoding_ssms_writes() {
        let text = "SELECT N'àè€'";
        let utf16le: Vec<u8> = [0xFF, 0xFE]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        let utf16be: Vec<u8> = [0xFE, 0xFF]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_be_bytes))
            .collect();
        let utf8_bom = [b"\xEF\xBB\xBF".as_slice(), text.as_bytes()].concat();
        let ansi = WINDOWS_1252.encode(text).0.into_owned();

        for bytes in [utf16le, utf16be, utf8_bom, text.as_bytes().to_vec(), ansi] {
            assert_eq!(decode(&bytes), text);
        }
    }

    #[test]
    fn writes_utf8_with_bom_and_crlf_and_reads_it_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("q.sql");
        write_script(&path, "SELECT 'à'\nGO\r\nSELECT 2\rSELECT 3").unwrap();
        let bytes = fs::read(&path).unwrap();
        assert!(bytes.starts_with(b"\xEF\xBB\xBF"));
        assert_eq!(
            read_script(&path).unwrap(),
            "SELECT 'à'\r\nGO\r\nSELECT 2\r\nSELECT 3"
        );
        assert!(!dir.path().join("q.sql.tmp").exists());
    }

    #[test]
    fn write_script_preserves_bystander_tmp_files_and_cleans_up_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let bystander = dir.path().join("report.sql.tmp");
        fs::write(&bystander, "keep me").unwrap();
        let target = dir.path().join("report.txt");
        write_script(&target, "SELECT 1").unwrap();
        assert_eq!(fs::read_to_string(&bystander).unwrap(), "keep me");

        let blocked = dir.path().join("locked.sql");
        fs::create_dir(&blocked).unwrap();
        let err = write_script(&blocked, "SELECT 1").unwrap_err();
        assert!(!err.to_string().contains("saved connections"), "{err}");
        let leftover: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("locked.sql."))
            .collect();
        assert!(leftover.is_empty(), "leftover temp files: {leftover:?}");
    }

    #[test]
    fn a_failed_write_keeps_the_last_file_and_leaves_no_other() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("report.csv");
        fs::write(&path, "last").unwrap();
        let failed = write_atomic(&path, |out| {
            out.write_all(b"half of i")?;
            Err(io::Error::other("the disk is full"))
        });
        assert_eq!(failed.unwrap_err().to_string(), "the disk is full");
        assert_eq!(fs::read_to_string(&path).unwrap(), "last");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(write_atomic(Path::new("/"), |_| Ok(())).is_err());
    }

    #[test]
    fn the_app_s_own_files_create_their_folder() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("new").join("settings.json");
        write_app_file(&path, b"{}").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"{}");
    }

    #[cfg(unix)]
    #[test]
    fn saving_through_a_link_writes_its_file_with_its_permissions() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir().unwrap();
        let (real, link) = (dir.path().join("real.sql"), dir.path().join("link.sql"));
        fs::write(&real, "old").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o600)).unwrap();
        symlink("real.sql", &link).unwrap();
        write_script(&link, "SELECT 1").unwrap();
        assert!(
            fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(read_script(&real).unwrap(), "SELECT 1");
        assert_eq!(
            fs::metadata(&real).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
