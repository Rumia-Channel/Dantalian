//! Server-profile runtime configuration: profile/backend selection, S3
//! connection settings, multipart-session/server options, and cache cleanup.
//! All settings are read from environment variables. This module must stay
//! free of native-only dependencies so the Worker build can use the port
//! helpers it re-exports.

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

use crate::application::error::AppError;
use crate::ports::object_storage::{ObjectKind, object_key, validate_object_key};

pub const DEFAULT_PRESIGN_GET_TTL_SECONDS: u64 = 300;
pub const MIN_PRESIGN_GET_TTL_SECONDS: u64 = 30;
pub const MAX_PRESIGN_GET_TTL_SECONDS: u64 = 604_800;
pub const DEFAULT_PRESIGN_PUT_TTL_SECONDS: u64 = 600;
pub const MIN_PRESIGN_PUT_TTL_SECONDS: u64 = 30;
pub const MAX_PRESIGN_PUT_TTL_SECONDS: u64 = 86_400;
pub const DEFAULT_MULTIPART_SESSION_TTL_SECONDS: u64 = 86_400;
pub const DEFAULT_CLEANUP_INTERVAL_SECONDS: u64 = 3_600;
pub const DEFAULT_CACHE_MAX_MB: u64 = 512;

/// Runtime profile selected by DANTALIAN_PROFILE.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeProfile {
    Local,
    Server,
}

impl RuntimeProfile {
    pub fn from_env() -> Result<Self, String> {
        match env_first(&["DANTALIAN_PROFILE"]) {
            None => Ok(Self::Local),
            Some(value) => match value.to_ascii_lowercase().as_str() {
                "local" => Ok(Self::Local),
                "server" => Ok(Self::Server),
                other => Err(format!(
                    "unknown DANTALIAN_PROFILE value: {other} (expected local or server)"
                )),
            },
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Server => "server",
        }
    }

    pub fn is_server(self) -> bool {
        matches!(self, Self::Server)
    }
}

/// Media storage backend selected by DANTALIAN_STORAGE_BACKEND
/// (alias STORAGE_BACKEND).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StorageBackend {
    Local,
    S3,
}

impl StorageBackend {
    pub fn from_env(profile: RuntimeProfile) -> Result<Self, String> {
        match env_first(&["DANTALIAN_STORAGE_BACKEND", "STORAGE_BACKEND"]) {
            Some(value) => match value.to_ascii_lowercase().as_str() {
                "local" => {
                    if profile.is_server() {
                        return Err(
                            "server profile requires S3 storage (DANTALIAN_STORAGE_BACKEND=local is not allowed)"
                                .to_string(),
                        );
                    }
                    Ok(Self::Local)
                }
                "s3" => {
                    S3Config::from_env()?.ok_or_else(|| {
                        "DANTALIAN_STORAGE_BACKEND=s3 requires S3 configuration environment variables"
                            .to_string()
                    })?;
                    Ok(Self::S3)
                }
                other => Err(format!(
                    "unknown storage backend value: {other} (expected local or s3)"
                )),
            },
            None => match profile {
                RuntimeProfile::Local => Ok(Self::Local),
                RuntimeProfile::Server => {
                    S3Config::from_env()?.ok_or_else(|| {
                        "server profile requires S3 configuration environment variables".to_string()
                    })?;
                    Ok(Self::S3)
                }
            },
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::S3 => "s3",
        }
    }

    pub fn is_s3(self) -> bool {
        matches!(self, Self::S3)
    }
}

const S3_ENDPOINT_ENV: [&str; 3] = ["WASABI_ENDPOINT", "S3_ENDPOINT", "DANTALIAN_S3_ENDPOINT"];
const S3_REGION_ENV: [&str; 3] = ["WASABI_REGION", "S3_REGION", "DANTALIAN_S3_REGION"];
const S3_BUCKET_ENV: [&str; 4] = [
    "WASABI_BUCKET",
    "DANTALIAN_BUCKET",
    "S3_BUCKET",
    "DANTALIAN_S3_BUCKET",
];
const S3_PREFIX_ENV: [&str; 3] = ["WASABI_PREFIX", "S3_PREFIX", "DANTALIAN_S3_PREFIX"];
const S3_ACCESS_KEY_ENV: [&str; 3] = [
    "WASABI_ACCESS_KEY_ID",
    "S3_ACCESS_KEY_ID",
    "DANTALIAN_S3_ACCESS_KEY_ID",
];
const S3_ACCESS_KEY_FILE_ENV: [&str; 3] = [
    "WASABI_ACCESS_KEY_ID_FILE",
    "S3_ACCESS_KEY_ID_FILE",
    "DANTALIAN_S3_ACCESS_KEY_ID_FILE",
];
const S3_SECRET_KEY_ENV: [&str; 3] = [
    "WASABI_SECRET_ACCESS_KEY",
    "S3_SECRET_ACCESS_KEY",
    "DANTALIAN_S3_SECRET_ACCESS_KEY",
];
const S3_SECRET_KEY_FILE_ENV: [&str; 3] = [
    "WASABI_SECRET_ACCESS_KEY_FILE",
    "S3_SECRET_ACCESS_KEY_FILE",
    "DANTALIAN_S3_SECRET_ACCESS_KEY_FILE",
];
const S3_PRESIGN_GET_TTL_ENV: &str = "DANTALIAN_S3_PRESIGN_GET_TTL_SECONDS";
const S3_PRESIGN_PUT_TTL_ENV: &str = "DANTALIAN_S3_PRESIGN_PUT_TTL_SECONDS";

/// S3/Wasabi connection settings. Secrets are redacted in Debug output.
#[derive(Clone, PartialEq, Eq)]
pub struct S3Config {
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub prefix: Option<String>,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub presign_get_ttl_seconds: u64,
    pub presign_put_ttl_seconds: u64,
}

impl fmt::Debug for S3Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3Config")
            .field("endpoint", &self.endpoint)
            .field("region", &self.region)
            .field("bucket", &self.bucket)
            .field("prefix", &self.prefix)
            .field("access_key_id", &"<redacted>")
            .field("secret_access_key", &"<redacted>")
            .field("presign_get_ttl_seconds", &self.presign_get_ttl_seconds)
            .field("presign_put_ttl_seconds", &self.presign_put_ttl_seconds)
            .finish()
    }
}

impl S3Config {
    /// Reads S3 settings from the environment. Returns None only when no S3
    /// variable is set at all; a partial or invalid configuration is Err.
    pub fn from_env() -> Result<Option<Self>, String> {
        if !any_env_set(&[
            &S3_ENDPOINT_ENV[..],
            &S3_REGION_ENV[..],
            &S3_BUCKET_ENV[..],
            &S3_PREFIX_ENV[..],
            &S3_ACCESS_KEY_ENV[..],
            &S3_ACCESS_KEY_FILE_ENV[..],
            &S3_SECRET_KEY_ENV[..],
            &S3_SECRET_KEY_FILE_ENV[..],
            &[S3_PRESIGN_GET_TTL_ENV][..],
            &[S3_PRESIGN_PUT_TTL_ENV][..],
        ]) {
            return Ok(None);
        }
        let endpoint = env_first(&S3_ENDPOINT_ENV)
            .ok_or_else(|| missing_env(&S3_ENDPOINT_ENV, "S3 endpoint"))?;
        let bucket =
            env_first(&S3_BUCKET_ENV).ok_or_else(|| missing_env(&S3_BUCKET_ENV, "S3 bucket"))?;
        let access_key_id = secret_from_env(
            &S3_ACCESS_KEY_ENV,
            &S3_ACCESS_KEY_FILE_ENV,
            "S3 access key ID",
        )?
        .ok_or_else(|| missing_env(&S3_ACCESS_KEY_ENV, "S3 access key ID"))?;
        let secret_access_key = secret_from_env(
            &S3_SECRET_KEY_ENV,
            &S3_SECRET_KEY_FILE_ENV,
            "S3 secret access key",
        )?
        .ok_or_else(|| missing_env(&S3_SECRET_KEY_ENV, "S3 secret access key"))?;
        let region = env_first(&S3_REGION_ENV).unwrap_or_else(|| "us-east-1".to_string());
        let prefix = env_first(&S3_PREFIX_ENV)
            .map(|value| normalize_prefix(&value))
            .filter(|value| !value.is_empty());
        let presign_get_ttl_seconds = parse_bounded_env(
            S3_PRESIGN_GET_TTL_ENV,
            DEFAULT_PRESIGN_GET_TTL_SECONDS,
            MIN_PRESIGN_GET_TTL_SECONDS,
            MAX_PRESIGN_GET_TTL_SECONDS,
        )?;
        let presign_put_ttl_seconds = parse_bounded_env(
            S3_PRESIGN_PUT_TTL_ENV,
            DEFAULT_PRESIGN_PUT_TTL_SECONDS,
            MIN_PRESIGN_PUT_TTL_SECONDS,
            MAX_PRESIGN_PUT_TTL_SECONDS,
        )?;
        let config = Self {
            endpoint,
            region,
            bucket,
            prefix,
            access_key_id,
            secret_access_key,
            presign_get_ttl_seconds,
            presign_put_ttl_seconds,
        };
        config.validate()?;
        Ok(Some(config))
    }

    pub fn validate(&self) -> Result<(), String> {
        validate_endpoint(&self.endpoint)?;
        ensure_clean_value(&self.region, "S3 region")?;
        ensure_clean_value(&self.bucket, "S3 bucket")?;
        if self.bucket.contains('/') || self.bucket.contains('\\') {
            return Err("S3 bucket must not contain a path separator".to_string());
        }
        ensure_clean_value(&self.access_key_id, "S3 access key ID")?;
        ensure_clean_value(&self.secret_access_key, "S3 secret access key")?;
        if !(MIN_PRESIGN_GET_TTL_SECONDS..=MAX_PRESIGN_GET_TTL_SECONDS)
            .contains(&self.presign_get_ttl_seconds)
        {
            return Err(format!(
                "S3 presign GET TTL must be between {MIN_PRESIGN_GET_TTL_SECONDS} and {MAX_PRESIGN_GET_TTL_SECONDS} seconds"
            ));
        }
        if !(MIN_PRESIGN_PUT_TTL_SECONDS..=MAX_PRESIGN_PUT_TTL_SECONDS)
            .contains(&self.presign_put_ttl_seconds)
        {
            return Err(format!(
                "S3 presign PUT TTL must be between {MIN_PRESIGN_PUT_TTL_SECONDS} and {MAX_PRESIGN_PUT_TTL_SECONDS} seconds"
            ));
        }
        if let Some(prefix) = self.normalized_prefix() {
            validate_prefix(&prefix)?;
        }
        Ok(())
    }

    /// Normalized prefix with surrounding whitespace/slashes removed; None
    /// when the configured prefix is blank.
    pub fn normalized_prefix(&self) -> Option<String> {
        self.prefix
            .as_deref()
            .map(normalize_prefix)
            .filter(|value| !value.is_empty())
    }

    /// Full S3 object key for a media object, including the configured prefix.
    pub fn key(
        &self,
        kind: ObjectKind,
        object_id: &str,
        extension: &str,
    ) -> Result<String, AppError> {
        object_key(self.prefix.as_deref(), kind, object_id, extension)
    }

    /// Prepends the configured prefix to a logical (unprefixed) object key.
    pub fn storage_key(&self, logical: &str) -> Result<String, AppError> {
        validate_object_key(logical)?;
        match self.normalized_prefix() {
            Some(prefix) => {
                validate_prefix(&prefix).map_err(AppError::Validation)?;
                Ok(format!("{prefix}/{logical}"))
            }
            None => Ok(logical.to_string()),
        }
    }

    pub fn presign_get_ttl(&self) -> Duration {
        Duration::from_secs(self.presign_get_ttl_seconds)
    }

    pub fn presign_put_ttl(&self) -> Duration {
        Duration::from_secs(self.presign_put_ttl_seconds)
    }
}

/// Multipart-session, cleanup, and local cache options for the server profile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerOptions {
    pub multipart_session_ttl_seconds: u64,
    pub cleanup_interval_seconds: u64,
    pub cache_dir: PathBuf,
    pub cache_max_mb: u64,
}

impl ServerOptions {
    pub fn from_env(data_dir: &Path) -> Result<Self, String> {
        let multipart_session_ttl_seconds = parse_bounded_env(
            "DANTALIAN_MULTIPART_SESSION_TTL_SECONDS",
            DEFAULT_MULTIPART_SESSION_TTL_SECONDS,
            300,
            604_800,
        )?;
        let cleanup_interval_seconds = parse_bounded_env(
            "DANTALIAN_MULTIPART_CLEANUP_INTERVAL_SECONDS",
            DEFAULT_CLEANUP_INTERVAL_SECONDS,
            30,
            86_400,
        )?;
        let cache_max_mb =
            parse_bounded_env("DANTALIAN_CACHE_MAX_MB", DEFAULT_CACHE_MAX_MB, 0, 1_048_576)?;
        let cache_dir = env_first(&["DANTALIAN_CACHE_DIR"])
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("cache"));
        Ok(Self {
            multipart_session_ttl_seconds,
            cleanup_interval_seconds,
            cache_dir,
            cache_max_mb,
        })
    }

    pub fn cache_max_bytes(&self) -> u64 {
        self.cache_max_mb.saturating_mul(1024 * 1024)
    }
}

/// Deletes oldest regular files directly inside dir until the total size is
/// at or below max_bytes. Symlinks (and anything outside dir) are never
/// followed or deleted; directories are left alone. Returns bytes freed.
/// A missing dir is a no-op. Best effort per file: individual failures are
/// skipped rather than aborting the sweep.
pub fn cleanup_cache_dir(dir: &Path, max_bytes: u64) -> std::io::Result<u64> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    let mut candidates: Vec<(SystemTime, PathBuf, u64)> = Vec::new();
    let mut total: u64 = 0;
    for entry in entries {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        let file_type = metadata.file_type();
        if file_type.is_symlink() || !file_type.is_file() {
            continue;
        }
        let modified = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        total = total.saturating_add(metadata.len());
        candidates.push((modified, path, metadata.len()));
    }
    if total <= max_bytes {
        return Ok(0);
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut freed: u64 = 0;
    for (_, path, size) in candidates {
        if total <= max_bytes {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            freed = freed.saturating_add(size);
            total = total.saturating_sub(size);
        }
    }
    Ok(freed)
}

fn env_first(names: &[&str]) -> Option<String> {
    names.iter().find_map(|name| {
        std::env::var(name)
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    })
}

fn any_env_set(groups: &[&[&str]]) -> bool {
    groups
        .iter()
        .flat_map(|group| group.iter())
        .any(|name| std::env::var_os(name).is_some())
}

fn missing_env(names: &[&str], label: &str) -> String {
    format!(
        "{label} is not configured (set one of: {})",
        names.join(", ")
    )
}

/// Direct env value wins over the *_FILE variant. File contents are trimmed;
/// unreadable or empty files are errors (paths are named, contents never are).
fn secret_from_env(
    direct_names: &[&str],
    file_names: &[&str],
    label: &str,
) -> Result<Option<String>, String> {
    if let Some(value) = env_first(direct_names) {
        return Ok(Some(value));
    }
    if let Some(path) = env_first(file_names) {
        let contents = fs::read_to_string(&path)
            .map_err(|_| format!("{label} file could not be read: {path}"))?;
        let trimmed = contents.trim().to_string();
        if trimmed.is_empty() {
            return Err(format!("{label} file is empty: {path}"));
        }
        return Ok(Some(trimmed));
    }
    Ok(None)
}

fn parse_bounded_env(name: &str, default: u64, min: u64, max: u64) -> Result<u64, String> {
    match env_first(&[name]) {
        None => Ok(default),
        Some(value) => {
            let parsed: u64 = value
                .parse()
                .map_err(|_| format!("{name} must be an integer"))?;
            if !(min..=max).contains(&parsed) {
                return Err(format!("{name} must be between {min} and {max}"));
            }
            Ok(parsed)
        }
    }
}

fn normalize_prefix(value: &str) -> String {
    value.trim().trim_matches('/').to_string()
}

fn validate_prefix(prefix: &str) -> Result<(), String> {
    if prefix.is_empty()
        || !prefix.split('/').all(|component| {
            !component.is_empty()
                && component
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
    {
        return Err("invalid S3 object prefix".to_string());
    }
    Ok(())
}

fn ensure_clean_value(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || value.trim() != value
        || value
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(format!(
            "{label} must be a non-empty value without whitespace"
        ));
    }
    Ok(())
}

/// Hand-rolled endpoint check (no url crate in the root lib): http/https
/// scheme, non-empty host, no query, fragment, or userinfo. Error messages
/// never echo the endpoint, which could carry embedded credentials.
fn validate_endpoint(endpoint: &str) -> Result<(), String> {
    let invalid = || {
        "invalid S3 endpoint: expected an http or https URL with a host and no query, fragment, or userinfo".to_string()
    };
    if endpoint.is_empty()
        || endpoint.trim() != endpoint
        || endpoint
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
        || endpoint.contains('?')
        || endpoint.contains('#')
        || endpoint.contains('\\')
    {
        return Err(invalid());
    }
    let Some((scheme, rest)) = endpoint.split_once("://") else {
        return Err(invalid());
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err(invalid());
    }
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(invalid());
    }
    let host = if let Some(after_bracket) = authority.strip_prefix('[') {
        match after_bracket.split_once(']') {
            Some((host, _)) if !host.is_empty() => host,
            _ => return Err(invalid()),
        }
    } else {
        let host = match authority.split_once(':') {
            Some((host, port)) => {
                if port.is_empty() || !port.bytes().all(|byte| byte.is_ascii_digit()) {
                    return Err(invalid());
                }
                host
            }
            None => authority,
        };
        if host.is_empty() {
            return Err(invalid());
        }
        host
    };
    let _ = host;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    const ALL_ENV_NAMES: &[&str] = &[
        "DANTALIAN_PROFILE",
        "DANTALIAN_STORAGE_BACKEND",
        "STORAGE_BACKEND",
        "WASABI_ENDPOINT",
        "S3_ENDPOINT",
        "DANTALIAN_S3_ENDPOINT",
        "WASABI_REGION",
        "S3_REGION",
        "DANTALIAN_S3_REGION",
        "WASABI_BUCKET",
        "DANTALIAN_BUCKET",
        "S3_BUCKET",
        "DANTALIAN_S3_BUCKET",
        "WASABI_PREFIX",
        "S3_PREFIX",
        "DANTALIAN_S3_PREFIX",
        "WASABI_ACCESS_KEY_ID",
        "S3_ACCESS_KEY_ID",
        "DANTALIAN_S3_ACCESS_KEY_ID",
        "WASABI_ACCESS_KEY_ID_FILE",
        "S3_ACCESS_KEY_ID_FILE",
        "DANTALIAN_S3_ACCESS_KEY_ID_FILE",
        "WASABI_SECRET_ACCESS_KEY",
        "S3_SECRET_ACCESS_KEY",
        "DANTALIAN_S3_SECRET_ACCESS_KEY",
        "WASABI_SECRET_ACCESS_KEY_FILE",
        "S3_SECRET_ACCESS_KEY_FILE",
        "DANTALIAN_S3_SECRET_ACCESS_KEY_FILE",
        "DANTALIAN_S3_PRESIGN_GET_TTL_SECONDS",
        "DANTALIAN_S3_PRESIGN_PUT_TTL_SECONDS",
        "DANTALIAN_MULTIPART_SESSION_TTL_SECONDS",
        "DANTALIAN_MULTIPART_CLEANUP_INTERVAL_SECONDS",
        "DANTALIAN_CACHE_DIR",
        "DANTALIAN_CACHE_MAX_MB",
    ];

    // Edition 2024 makes env::set_var/remove_var unsafe; tests serialise
    // access through ENV_LOCK plus EnvGuard save/restore.
    fn env_set(name: impl AsRef<std::ffi::OsStr>, value: impl AsRef<std::ffi::OsStr>) {
        unsafe { std::env::set_var(name, value) }
    }

    fn env_remove(name: impl AsRef<std::ffi::OsStr>) {
        unsafe { std::env::remove_var(name) }
    }

    fn unique_suffix() -> String {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        format!("{}-{}", std::process::id(), nanos)
    }

    // Windows AV/indexer contention can transiently deny fresh temp files
    // under heavy parallel cargo load; retry briefly before failing.
    fn write_file(path: &Path, bytes: &[u8]) {
        for attempt in 0..50 {
            match fs::write(path, bytes) {
                Ok(()) => return,
                Err(error)
                    if error.kind() == std::io::ErrorKind::PermissionDenied && attempt < 49 =>
                {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(error) => panic!("write {}: {error}", path.display()),
            }
        }
    }

    fn make_dir(path: &Path) {
        for attempt in 0..50 {
            match fs::create_dir_all(path) {
                Ok(()) => return,
                Err(error)
                    if error.kind() == std::io::ErrorKind::PermissionDenied && attempt < 49 =>
                {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(error) => panic!("create_dir_all {}: {error}", path.display()),
            }
        }
    }

    struct EnvGuard {
        lock: std::sync::MutexGuard<'static, ()>,
        saved: Vec<(&'static str, Option<OsString>)>,
    }

    impl EnvGuard {
        fn new() -> Self {
            let lock = ENV_LOCK
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let saved = ALL_ENV_NAMES
                .iter()
                .map(|name| (*name, std::env::var_os(name)))
                .collect::<Vec<_>>();
            for name in ALL_ENV_NAMES {
                env_remove(name);
            }
            Self { lock, saved }
        }

        fn set(&self, name: &str, value: &str) {
            env_set(name, value);
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            for (name, value) in &self.saved {
                match value {
                    Some(value) => env_set(name, value),
                    None => env_remove(name),
                }
            }
            let _ = &self.lock;
        }
    }

    fn set_required_s3(env: &EnvGuard) {
        env.set("WASABI_ENDPOINT", "https://s3.example.test");
        env.set("WASABI_BUCKET", "test-bucket");
        env.set("WASABI_ACCESS_KEY_ID", "AKIAEXAMPLE");
        env.set("WASABI_SECRET_ACCESS_KEY", "secret-example");
    }

    #[test]
    fn profile_defaults_to_local_and_parses_case_insensitively() {
        let env = EnvGuard::new();
        assert_eq!(RuntimeProfile::from_env().unwrap(), RuntimeProfile::Local);
        assert_eq!(RuntimeProfile::Local.as_str(), "local");
        env.set("DANTALIAN_PROFILE", " SERVER ");
        let profile = RuntimeProfile::from_env().unwrap();
        assert_eq!(profile, RuntimeProfile::Server);
        assert!(profile.is_server());
        assert_eq!(profile.as_str(), "server");
        assert_eq!(serde_json::to_string(&profile).unwrap(), "\"server\"");
    }

    #[test]
    fn profile_rejects_unknown_values() {
        let env = EnvGuard::new();
        env.set("DANTALIAN_PROFILE", "production");
        assert!(RuntimeProfile::from_env().is_err());
    }

    #[test]
    fn storage_backend_defaults_and_server_rules() {
        let env = EnvGuard::new();
        assert_eq!(
            StorageBackend::from_env(RuntimeProfile::Local).unwrap(),
            StorageBackend::Local
        );
        assert!(StorageBackend::from_env(RuntimeProfile::Server).is_err());
        env.set("DANTALIAN_STORAGE_BACKEND", "local");
        assert!(StorageBackend::from_env(RuntimeProfile::Server).is_err());
        assert_eq!(
            StorageBackend::from_env(RuntimeProfile::Local).unwrap(),
            StorageBackend::Local
        );
        env_remove("DANTALIAN_STORAGE_BACKEND");
        env.set("STORAGE_BACKEND", "s3");
        assert!(StorageBackend::from_env(RuntimeProfile::Local).is_err());
        set_required_s3(&env);
        assert_eq!(
            StorageBackend::from_env(RuntimeProfile::Local).unwrap(),
            StorageBackend::S3
        );
        assert_eq!(
            StorageBackend::from_env(RuntimeProfile::Server).unwrap(),
            StorageBackend::S3
        );
        env.set("STORAGE_BACKEND", "bogus");
        assert!(StorageBackend::from_env(RuntimeProfile::Local).is_err());
    }

    #[test]
    fn s3_config_is_none_only_when_no_s3_env_is_set() {
        let _env = EnvGuard::new();
        assert_eq!(S3Config::from_env().unwrap(), None);
    }

    #[test]
    fn s3_config_parses_aliases_defaults_and_prefix() {
        let env = EnvGuard::new();
        set_required_s3(&env);
        env.set("DANTALIAN_BUCKET", "ignored-bucket");
        env.set("WASABI_PREFIX", "/media/production/");
        let config = S3Config::from_env().unwrap().expect("config");
        assert_eq!(config.endpoint, "https://s3.example.test");
        assert_eq!(config.region, "us-east-1");
        assert_eq!(config.bucket, "test-bucket");
        assert_eq!(config.prefix.as_deref(), Some("media/production"));
        assert_eq!(config.presign_get_ttl_seconds, 300);
        assert_eq!(config.presign_put_ttl_seconds, 600);
        assert_eq!(config.presign_get_ttl(), Duration::from_secs(300));
        assert_eq!(config.presign_put_ttl(), Duration::from_secs(600));
        assert_eq!(
            config
                .key(
                    ObjectKind::EncodedAudio {
                        codec: crate::ports::object_storage::AudioCodec::Opus
                    },
                    "abc123",
                    "ignored"
                )
                .unwrap(),
            "media/production/audio/encoded/opus/abc123.opus"
        );
        assert_eq!(
            config.storage_key("audio/abc123.flac").unwrap(),
            "media/production/audio/abc123.flac"
        );
        assert!(config.storage_key("../secret").is_err());
        let debug = format!("{config:?}");
        assert!(!debug.contains("AKIAEXAMPLE"));
        assert!(!debug.contains("secret-example"));
        assert!(debug.contains("<redacted>"));
    }

    #[test]
    fn s3_config_rejects_partial_invalid_and_bad_ttl() {
        let env = EnvGuard::new();
        env.set("WASABI_BUCKET", "only-bucket");
        assert!(S3Config::from_env().is_err());
        set_required_s3(&env);
        env.set("WASABI_ENDPOINT", "https://user:pass@s3.example.test");
        let error = S3Config::from_env().unwrap_err();
        assert!(!error.contains("pass"));
        env.set("WASABI_ENDPOINT", "https://s3.example.test/?x=1");
        assert!(S3Config::from_env().is_err());
        env.set("WASABI_ENDPOINT", "https://s3.example.test");
        env.set("DANTALIAN_S3_PRESIGN_GET_TTL_SECONDS", "10");
        assert!(S3Config::from_env().is_err());
        env.set("DANTALIAN_S3_PRESIGN_GET_TTL_SECONDS", "604800");
        env.set("DANTALIAN_S3_PRESIGN_PUT_TTL_SECONDS", "90000");
        assert!(S3Config::from_env().is_err());
        env.set("DANTALIAN_S3_PRESIGN_PUT_TTL_SECONDS", "not-a-number");
        assert!(S3Config::from_env().is_err());
    }

    #[test]
    fn s3_config_reads_secret_files_and_direct_env_wins() {
        let env = EnvGuard::new();
        set_required_s3(&env);
        env_remove("WASABI_SECRET_ACCESS_KEY");
        let path =
            std::env::temp_dir().join(format!("dantalian-s3-secret-test-{}.txt", unique_suffix()));
        write_file(&path, b"  file-secret-value\n");
        env.set("WASABI_SECRET_ACCESS_KEY_FILE", path.to_str().unwrap());
        let config = S3Config::from_env().unwrap().expect("config");
        assert_eq!(config.secret_access_key, "file-secret-value");
        env.set("WASABI_SECRET_ACCESS_KEY", "direct-secret");
        let config = S3Config::from_env().unwrap().expect("config");
        assert_eq!(config.secret_access_key, "direct-secret");
        env_remove("WASABI_SECRET_ACCESS_KEY");
        env.set(
            "WASABI_SECRET_ACCESS_KEY_FILE",
            path.join("missing").to_str().unwrap(),
        );
        assert!(S3Config::from_env().is_err());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn server_options_defaults_and_validation() {
        let env = EnvGuard::new();
        let options = ServerOptions::from_env(Path::new("data")).unwrap();
        assert_eq!(options.multipart_session_ttl_seconds, 86_400);
        assert_eq!(options.cleanup_interval_seconds, 3_600);
        assert_eq!(options.cache_dir, Path::new("data").join("cache"));
        assert_eq!(options.cache_max_mb, 512);
        assert_eq!(options.cache_max_bytes(), 512 * 1024 * 1024);
        env.set("DANTALIAN_MULTIPART_SESSION_TTL_SECONDS", "100");
        assert!(ServerOptions::from_env(Path::new("data")).is_err());
        env.set("DANTALIAN_MULTIPART_SESSION_TTL_SECONDS", "3600");
        env.set("DANTALIAN_CACHE_MAX_MB", "0");
        let options = ServerOptions::from_env(Path::new("data")).unwrap();
        assert_eq!(options.cache_max_bytes(), 0);
    }

    #[test]
    fn cleanup_cache_dir_deletes_oldest_regular_files_only() {
        let root = std::env::temp_dir().join(format!("dantalian-cache-test-{}", unique_suffix()));
        let outside =
            std::env::temp_dir().join(format!("dantalian-cache-outside-{}", unique_suffix()));
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
        make_dir(&root);
        make_dir(&outside);
        write_file(&root.join("a-old.bin"), &vec![1u8; 100]);
        std::thread::sleep(Duration::from_millis(20));
        write_file(&root.join("b-mid.bin"), &vec![2u8; 100]);
        std::thread::sleep(Duration::from_millis(20));
        write_file(&root.join("c-new.bin"), &vec![3u8; 100]);
        write_file(&outside.join("keep.txt"), b"keep");
        #[cfg(windows)]
        let link_result = std::os::windows::fs::symlink_file(
            outside.join("keep.txt"),
            root.join("link-to-outside"),
        );
        #[cfg(unix)]
        let link_result =
            std::os::unix::fs::symlink(outside.join("keep.txt"), root.join("link-to-outside"));
        #[cfg(not(any(windows, unix)))]
        let link_result: std::io::Result<()> = Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "symlinks unsupported on this platform",
        ));
        if let Err(error) = link_result {
            eprintln!("symlink creation unavailable here, link assertions skipped: {error}");
        }
        make_dir(&root.join("subdir"));
        write_file(&root.join("subdir").join("nested.bin"), &vec![4u8; 100]);

        let freed = cleanup_cache_dir(&root, 100).unwrap();
        assert_eq!(freed, 200);
        assert!(!root.join("a-old.bin").exists());
        assert!(!root.join("b-mid.bin").exists());
        assert!(root.join("c-new.bin").exists());
        assert!(outside.join("keep.txt").exists());
        assert!(root.join("subdir").join("nested.bin").exists());
        assert_eq!(cleanup_cache_dir(&root.join("missing"), 0).unwrap(), 0);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }
}
