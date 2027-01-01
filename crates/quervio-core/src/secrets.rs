//! Saved Connection passwords: DPAPI on Windows, Secret Service on Linux.
//! Neither backend writes plaintext credentials to the connection file.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::error::{Error, Result};

/// Where Saved Connection passwords are kept, keyed by connection id.
pub trait SecretStore: Send + Sync {
    fn get(&self, connection_id: &str) -> Result<Option<String>>;
    fn set(&self, connection_id: &str, secret: &str) -> Result<()>;
    fn delete(&self, connection_id: &str) -> Result<()>;
}

pub fn platform_store(data_dir: &std::path::Path) -> Box<dyn SecretStore> {
    #[cfg(target_os = "linux")]
    {
        Box::new(LinuxSecretStore::new(data_dir))
    }
    #[cfg(not(target_os = "linux"))]
    {
        Box::new(DpapiSecretStore::new(data_dir.join("secrets.json")))
    }
}

/// GNOME Keyring, KWallet (with Secret Service enabled), or another provider
/// of org.freedesktop.secrets on the user's session bus. Profiles are isolated
/// by their data directory, including temporary profiles used by tests.
#[cfg(target_os = "linux")]
pub struct LinuxSecretStore {
    service: String,
    lock: Mutex<()>,
}

#[cfg(target_os = "linux")]
impl LinuxSecretStore {
    pub fn new(data_dir: &std::path::Path) -> Self {
        Self {
            service: format!("com.quervio.app:{}", data_dir.display()),
            lock: Mutex::new(()),
        }
    }

    fn entry(&self, id: &str) -> Result<keyring::Entry> {
        keyring::Entry::new(&self.service, id).map_err(Self::error)
    }

    // Do not format arbitrary backend errors: a malformed credential can
    // include its raw contents in an error (e.g. BadEncoding).
    fn error(_: keyring::Error) -> Error {
        Error::Secrets("Cannot access the Linux keyring. Unlock or enable a Secret Service provider (GNOME Keyring or KWallet) in your desktop session. Passwords are never saved as plaintext.".into())
    }
}

#[cfg(target_os = "linux")]
impl SecretStore for LinuxSecretStore {
    fn get(&self, id: &str) -> Result<Option<String>> {
        let _guard = self.lock.lock().expect("secret store lock");
        match self.entry(id)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(Self::error(error)),
        }
    }

    fn set(&self, id: &str, secret: &str) -> Result<()> {
        let _guard = self.lock.lock().expect("secret store lock");
        self.entry(id)?.set_password(secret).map_err(Self::error)
    }

    fn delete(&self, id: &str) -> Result<()> {
        let _guard = self.lock.lock().expect("secret store lock");
        match self.entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(Self::error(error)),
        }
    }
}

/// A JSON file of DPAPI-encrypted passwords. Only the Windows user who wrote
/// it can decrypt it.
pub struct DpapiSecretStore {
    path: PathBuf,
    // Serialises read-modify-write of the file.
    lock: Mutex<()>,
}

impl DpapiSecretStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            lock: Mutex::new(()),
        }
    }

    fn read(&self) -> Result<BTreeMap<String, String>> {
        match fs::read(&self.path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(error) => Err(error.into()),
        }
    }

    fn write(&self, entries: &BTreeMap<String, String>) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let temporary = unique_temp_path(&self.path);
        let bytes = serde_json::to_vec_pretty(entries)?;
        let write_result = (|| -> std::io::Result<()> {
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temporary)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            Ok(())
        })();
        if let Err(error) = write_result {
            let _ = fs::remove_file(&temporary);
            return Err(error.into());
        }
        if let Err(error) = fs::rename(&temporary, &self.path) {
            let _ = fs::remove_file(&temporary);
            return Err(error.into());
        }
        Ok(())
    }
}

fn unique_temp_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}.tmp", uuid::Uuid::new_v4().simple()));
    path.with_file_name(name)
}

fn zeroize_bytes(bytes: &mut [u8]) {
    for byte in bytes.iter_mut() {
        // SAFETY: `byte` is a valid, aligned mutable reference to a `u8`.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

impl SecretStore for DpapiSecretStore {
    fn get(&self, connection_id: &str) -> Result<Option<String>> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let Some(encoded) = self.read()?.remove(connection_id) else {
            return Ok(None);
        };
        let encrypted = from_hex(&encoded)
            .ok_or_else(|| Error::Secrets("stored password is not valid hex".into()))?;
        let plain = dpapi::unprotect(&encrypted)?;
        String::from_utf8(plain).map(Some).map_err(|error| {
            let mut bytes = error.into_bytes();
            zeroize_bytes(&mut bytes);
            Error::Secrets("stored password is not valid UTF-8".into())
        })
    }

    fn set(&self, connection_id: &str, secret: &str) -> Result<()> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries = self.read()?;
        entries.insert(
            connection_id.to_string(),
            to_hex(&dpapi::protect(secret.as_bytes())?),
        );
        self.write(&entries)
    }

    fn delete(&self, connection_id: &str) -> Result<()> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries = self.read()?;
        if entries.remove(connection_id).is_some() {
            self.write(&entries)?;
        }
        Ok(())
    }
}

/// Decrypts a DPAPI blob another app wrote for the current Windows user
/// without entropy, such as a password SSMS saved.
pub fn unprotect_for_current_user(encrypted: &[u8]) -> Result<Vec<u8>> {
    dpapi::unprotect_with(encrypted, &[])
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn from_hex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect()
}

#[cfg(windows)]
mod dpapi {
    use std::ptr;

    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    };

    use crate::error::{Error, Result};

    /// Ties the ciphertext to Quervio, so another app's DPAPI blob for the
    /// same user cannot be swapped in. It still says Querydeck, the app's
    /// first name: changing it would make every saved password unreadable.
    const ENTROPY: &[u8] = b"Querydeck saved connection";

    fn blob(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_ptr().cast_mut(),
        }
    }

    /// Copies DPAPI's output, wipes the LocalAlloc buffer, and frees it.
    unsafe fn take(output: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let slice =
            unsafe { std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize) };
        let bytes = slice.to_vec();
        super::zeroize_bytes(slice);
        unsafe { LocalFree(output.pbData.cast()) };
        bytes
    }

    pub fn protect(plain: &[u8]) -> Result<Vec<u8>> {
        let input = blob(plain);
        let entropy = blob(ENTROPY);
        let mut output = CRYPT_INTEGER_BLOB::default();
        // SAFETY: input and entropy point at live slices for the call; DPAPI
        // allocates output with LocalAlloc, which `take` frees.
        let ok = unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                &entropy,
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(Error::Secrets(format!(
                "could not encrypt: {}",
                std::io::Error::last_os_error()
            )));
        }
        Ok(unsafe { take(output) })
    }

    pub fn unprotect(encrypted: &[u8]) -> Result<Vec<u8>> {
        unprotect_with(encrypted, ENTROPY)
    }

    /// Decrypts a blob written with the given entropy; empty for none.
    pub fn unprotect_with(encrypted: &[u8], entropy: &[u8]) -> Result<Vec<u8>> {
        let input = blob(encrypted);
        let entropy_blob = blob(entropy);
        let entropy = if entropy.is_empty() {
            ptr::null()
        } else {
            &raw const entropy_blob
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        // SAFETY: as in `protect`.
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                entropy,
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(Error::Secrets(format!(
                "could not decrypt: {}",
                std::io::Error::last_os_error()
            )));
        }
        Ok(unsafe { take(output) })
    }
}

#[cfg(not(windows))]
mod dpapi {
    use crate::error::{Error, Result};

    pub fn protect(_: &[u8]) -> Result<Vec<u8>> {
        Err(Error::Secrets("DPAPI needs Windows".into()))
    }

    pub fn unprotect(_: &[u8]) -> Result<Vec<u8>> {
        Err(Error::Secrets("DPAPI needs Windows".into()))
    }

    pub fn unprotect_with(_: &[u8], _: &[u8]) -> Result<Vec<u8>> {
        Err(Error::Secrets("DPAPI needs Windows".into()))
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_never_stores_plain_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("secrets.json");
        let store = DpapiSecretStore::new(&path);

        assert_eq!(store.get("a").unwrap(), None);
        store.set("a", "pässword").unwrap();
        store.set("b", "other").unwrap();
        assert_eq!(store.get("a").unwrap().as_deref(), Some("pässword"));

        let on_disk = fs::read_to_string(&path).unwrap();
        assert!(!on_disk.contains("other"));
        assert!(!on_disk.contains(&to_hex("other".as_bytes())));

        store.delete("a").unwrap();
        store.delete("a").unwrap();
        assert_eq!(store.get("a").unwrap(), None);
        assert_eq!(
            DpapiSecretStore::new(&path).get("b").unwrap().as_deref(),
            Some("other")
        );
    }

    #[test]
    fn hex_round_trips() {
        assert_eq!(from_hex(&to_hex(&[0, 15, 255])), Some(vec![0, 15, 255]));
        assert_eq!(from_hex("abc"), None);
        assert_eq!(from_hex("zz"), None);
    }

    #[test]
    fn tmp_extension_path_and_failed_write_cleanup_work() {
        let dir = tempfile::tempdir().unwrap();
        let tmp_named = dir.path().join("secrets.tmp");
        let store = DpapiSecretStore::new(&tmp_named);
        store.set("k", "val").unwrap();
        assert_eq!(store.get("k").unwrap().as_deref(), Some("val"));

        let blocked = dir.path().join("blocked.json");
        fs::create_dir(&blocked).unwrap();
        let blocked_store = DpapiSecretStore::new(&blocked);
        assert!(blocked_store.set("k", "v").is_err());
        let leftover: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("blocked.json."))
            .collect();
        assert!(leftover.is_empty(), "leftover temp files: {leftover:?}");
    }
}

#[cfg(all(test, target_os = "linux"))]
mod linux_tests {
    use super::*;

    #[test]
    #[ignore = "requires an isolated, unlocked Secret Service; scripts/test-linux-keyring.sh"]
    fn linux_keyring_round_trip_and_profile_isolation() {
        assert_eq!(std::env::var("QUERVIO_TEST_KEYRING").as_deref(), Ok("1"));
        let profile = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let store = LinuxSecretStore::new(profile.path());
        let id = uuid::Uuid::new_v4().to_string();
        assert_eq!(store.get(&id).unwrap(), None);
        store.set(&id, "test-only-pässword-漢字").unwrap();
        assert_eq!(
            LinuxSecretStore::new(profile.path())
                .get(&id)
                .unwrap()
                .as_deref(),
            Some("test-only-pässword-漢字")
        );
        assert_eq!(LinuxSecretStore::new(other.path()).get(&id).unwrap(), None);
        store.set(&id, "replacement").unwrap();
        assert_eq!(store.get(&id).unwrap().as_deref(), Some("replacement"));
        store.delete(&id).unwrap();
        store.delete(&id).unwrap();
        assert_eq!(store.get(&id).unwrap(), None);
        assert_eq!(fs::read_dir(profile.path()).unwrap().count(), 0);
    }
}
