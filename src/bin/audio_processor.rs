use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, SystemTime},
};

use fs2::{FileExt, available_space};

use aws_sdk_s3::{
    config::{Credentials, Region},
    primitives::ByteStream,
};
use dantalian::ports::{
    audio_jobs::{AudioJobClaim, AudioJobFailure},
    object_storage::AudioCodec,
};
use reqwest::{Client, StatusCode};
use serde::Serialize;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::Notify,
};

const DEFAULT_LEASE_SECONDS: u64 = 900;
const DEFAULT_POLL_INTERVAL_SECONDS: u64 = 5;
const DEFAULT_POLL_MAX_SECONDS: u64 = 60;
const DEFAULT_MAX_INPUT_BYTES: u64 = 3 * 1024 * 1024 * 1024;
const DEFAULT_MAX_TEMP_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const DEFAULT_MIN_FREE_BYTES: u64 = 512 * 1024 * 1024;
const DEFAULT_STALE_WORKSPACE_SECONDS: u64 = 3600;
const DEFAULT_SHUTDOWN_GRACE_MS: u64 = 3000;
const DEFAULT_HEALTH_MAX_AGE_SECONDS: u64 = 120;
const DISK_PRESSURE_BACKOFF_SECONDS: u64 = 300;
const RETRYABLE_BACKOFF_SECONDS: u64 = 60;
const HEALTH_INTERVAL: Duration = Duration::from_secs(5);
const WORKSPACE_PREFIX: &str = "dantalian-audio-";
const WORKSPACE_LOCK_FILE: &str = ".dantalian-workspace.lock";
const HEALTH_FILE_NAME: &str = "dantalian-audio-processor.health";

type ActiveWorkspaces = Arc<Mutex<HashSet<PathBuf>>>;

#[derive(Debug, Clone, PartialEq, Eq)]
enum RouteKind {
    FixedJob(String),
    InternalPool,
    Legacy,
}

#[derive(Clone)]
struct Config {
    api_base_url: String,
    api_token: String,
    processor_id: String,
    audio_job_id: Option<String>,
    route: RouteKind,
    lease_seconds: u64,
    once: bool,
    concurrency: usize,
    poll_initial: Duration,
    poll_max: Duration,
    tmp_dir: PathBuf,
    max_input_bytes: u64,
    max_temp_bytes: u64,
    min_free_bytes: u64,
    stale_workspace_seconds: u64,
    shutdown_grace_ms: u64,
    health_file: PathBuf,
    bucket: String,
    s3_endpoint: String,
    s3_region: String,
    s3_access_key: String,
    s3_secret_key: String,
    // Built only on the production startup path (Config::from_env via
    // init_s3_client); config parsing and unit tests never construct an
    // AWS SDK client.
    s3_client: Option<aws_sdk_s3::Client>,
}

#[derive(Debug, Serialize)]
struct ClaimRequest<'a> {
    processor_id: &'a str,
    lease_seconds: u64,
}

#[derive(Debug, Serialize)]
struct ClaimBody<'a> {
    claim: &'a AudioJobClaim,
}

#[derive(Debug, Serialize)]
struct FailureBody<'a> {
    claim: &'a AudioJobClaim,
    failure: AudioJobFailure,
}

#[derive(Debug)]
enum ProcessError {
    Retryable(String),
    DiskPressure(String),
    Permanent(String),
    Cancelled(String),
}

impl ProcessError {
    fn retryable(summary: impl Into<String>) -> Self {
        Self::Retryable(summary.into())
    }
    fn disk_pressure(summary: impl Into<String>) -> Self {
        Self::DiskPressure(summary.into())
    }
    fn permanent(summary: impl Into<String>) -> Self {
        Self::Permanent(summary.into())
    }
    fn cancelled(summary: impl Into<String>) -> Self {
        Self::Cancelled(summary.into())
    }
    fn summary(&self) -> &str {
        match self {
            Self::Retryable(summary)
            | Self::DiskPressure(summary)
            | Self::Permanent(summary)
            | Self::Cancelled(summary) => summary,
        }
    }
    fn class(&self) -> &'static str {
        match self {
            Self::Retryable(_) | Self::DiskPressure(_) => "retryable",
            Self::Permanent(_) => "permanent",
            Self::Cancelled(_) => "cancelled",
        }
    }
    fn is_retryable(&self) -> bool {
        matches!(self, Self::Retryable(_) | Self::DiskPressure(_))
    }
    fn is_disk_pressure(&self) -> bool {
        matches!(self, Self::DiskPressure(_))
    }
    fn backoff_seconds(&self) -> u64 {
        match self {
            Self::DiskPressure(_) => DISK_PRESSURE_BACKOFF_SECONDS,
            Self::Retryable(_) => RETRYABLE_BACKOFF_SECONDS,
            Self::Permanent(_) | Self::Cancelled(_) => 0,
        }
    }
}

// ---------------------------------------------------------------------------
// Shutdown signalling
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
struct Shutdown {
    flag: AtomicBool,
    notify: Notify,
}

impl Shutdown {
    fn new() -> Self {
        Self::default()
    }
    fn signal(&self) {
        if !self.flag.swap(true, Ordering::SeqCst) {
            // notify_one stores a permit for late waiters; notify_waiters
            // wakes everyone already waiting. Spurious wakes are harmless
            // because wait() rechecks the flag.
            self.notify.notify_one();
            self.notify.notify_waiters();
        }
    }
    fn is_shutdown(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }
    async fn wait(&self) {
        loop {
            if self.is_shutdown() {
                return;
            }
            self.notify.notified().await;
        }
    }
}

fn spawn_signal_watcher(shutdown: Arc<Shutdown>) {
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(mut terminate) => {
                    tokio::select! {
                        _ = terminate.recv() => {}
                        _ = tokio::signal::ctrl_c() => {}
                    }
                }
                Err(_) => {
                    let _ = tokio::signal::ctrl_c().await;
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
        }
        shutdown.signal();
    });
}

// ---------------------------------------------------------------------------
// Workspace RAII guard
// ---------------------------------------------------------------------------

struct WorkspaceGuard {
    path: PathBuf,
    registry: ActiveWorkspaces,
    lock: Option<fs::File>,
}

impl WorkspaceGuard {
    /// Creates and exclusively locks the workspace marker file. The marker
    /// protects an active job from another processor process' startup sweep;
    /// it is advisory-locked, so a killed process releases the lock without
    /// touching any user data.
    fn acquire(path: PathBuf, registry: ActiveWorkspaces) -> Result<Self, String> {
        let lock_path = path.join(WORKSPACE_LOCK_FILE);
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|_| "audio workspace lock file could not be created".to_string())?;
        lock.try_lock_exclusive()
            .map_err(|_| "audio workspace is already locked".to_string())?;
        if let Ok(mut set) = registry.lock() {
            set.insert(path.clone());
        }
        Ok(Self {
            path,
            registry,
            lock: Some(lock),
        })
    }
}

impl Drop for WorkspaceGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = self.registry.lock() {
            set.remove(&self.path);
        }
        if let Some(lock) = self.lock.take() {
            let _ = FileExt::unlock(&lock);
            drop(lock);
        }
        if workspace_path_is_safe(&self.path) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

/// Only real directories that are a direct child of a workspace root and carry
/// the dedicated processor prefix are eligible for cleanup. Symlinks and
/// unrelated paths are never touched.
fn workspace_path_is_safe(path: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    if parent.as_os_str().is_empty() {
        return false;
    }
    let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
        return false;
    };
    if !name.starts_with(WORKSPACE_PREFIX) || name.len() <= WORKSPACE_PREFIX.len() {
        return false;
    }
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    let file_type = metadata.file_type();
    file_type.is_dir() && !file_type.is_symlink()
}

fn force_remove_workspaces(registry: &ActiveWorkspaces) {
    let paths: Vec<PathBuf> = registry
        .lock()
        .map(|set| set.iter().cloned().collect())
        .unwrap_or_default();
    for path in paths {
        if workspace_path_is_safe(&path) {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

/// True when another live processor process holds the workspace lock. Any
/// inability to inspect the lock is treated as held (preserve the directory).
fn workspace_lock_is_held(path: &Path) -> bool {
    let lock_path = path.join(WORKSPACE_LOCK_FILE);
    if !lock_path.is_file() {
        return false;
    }
    let Ok(lock) = fs::OpenOptions::new()
        .truncate(false)
        .read(true)
        .write(true)
        .open(&lock_path)
    else {
        return true;
    };
    match lock.try_lock_exclusive() {
        Ok(()) => {
            let _ = FileExt::unlock(&lock);
            false
        }
        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => true,
        Err(_) => true,
    }
}

static WORKSPACE_COUNTER: AtomicU64 = AtomicU64::new(0);

fn sanitize_segment(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "job".to_string()
    } else {
        trimmed.chars().take(64).collect()
    }
}

fn workspace_dir_name(job_id: &str, attempt: u32, pid: u32, counter: u64) -> String {
    format!(
        "{}{}-{}-{}-{}",
        WORKSPACE_PREFIX,
        sanitize_segment(job_id),
        attempt,
        pid,
        counter
    )
}

fn unique_workspace_dir(tmp_dir: &Path, job_id: &str, attempt: u32) -> PathBuf {
    let counter = WORKSPACE_COUNTER.fetch_add(1, Ordering::SeqCst);
    tmp_dir.join(workspace_dir_name(
        job_id,
        attempt,
        std::process::id(),
        counter,
    ))
}

fn sweep_stale_workspaces(
    tmp_dir: &Path,
    stale: Duration,
    now: SystemTime,
    active: &HashSet<PathBuf>,
) -> usize {
    let Ok(entries) = fs::read_dir(tmp_dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if active.contains(&path) || !workspace_path_is_safe(&path) {
            continue;
        }
        let lock_file_exists = path.join(WORKSPACE_LOCK_FILE).is_file();
        // A live lock (possibly in another processor process sharing the
        // disk-backed workspace volume) always protects the workspace, even
        // when a long encode makes the directory older than the stale TTL.
        if lock_file_exists && workspace_lock_is_held(&path) {
            continue;
        }
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        let Ok(modified) = metadata.modified() else {
            continue;
        };
        let age = match now.duration_since(modified) {
            Ok(age) => age,
            Err(_) => continue,
        };
        // A workspace with a lock marker whose owner is gone (lock can be
        // acquired) is an orphan from a crash/forced stop and can be swept on
        // startup without waiting for the stale TTL. Legacy workspaces without
        // a marker are only removed after the configured stale age.
        let orphaned = lock_file_exists;
        if (orphaned || age > stale) && fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

// ---------------------------------------------------------------------------
// Health file + sd_notify
// ---------------------------------------------------------------------------

fn resolve_tmp_dir(get: &dyn Fn(&str) -> Option<String>) -> PathBuf {
    match env_first(get, &["DANTALIAN_PROCESSOR_TMP_DIR"]) {
        Some(value) => PathBuf::from(value),
        None => env::temp_dir(),
    }
}

fn resolve_health_file(get: &dyn Fn(&str) -> Option<String>) -> PathBuf {
    match env_first(get, &["DANTALIAN_PROCESSOR_HEALTH_FILE"]) {
        Some(value) => PathBuf::from(value),
        None => resolve_tmp_dir(get).join(HEALTH_FILE_NAME),
    }
}

fn healthcheck_ok(path: &Path, max_age: Duration, now: SystemTime) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    let Ok(modified) = metadata.modified() else {
        return false;
    };
    match now.duration_since(modified) {
        Ok(age) => age <= max_age,
        // Modified in the future (clock skew): treat as fresh.
        Err(_) => true,
    }
}

fn touch_health_file(path: &Path) {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        let _ = fs::create_dir_all(parent);
    }
    match fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
    {
        Ok(file) => {
            if file.set_modified(SystemTime::now()).is_err() {
                let _ = fs::write(path, b"");
            }
        }
        Err(_) => {
            let _ = fs::write(path, b"");
        }
    }
}

#[cfg_attr(not(unix), allow(dead_code))]
fn sd_notify_socket_path(raw: &str) -> String {
    match raw.strip_prefix('@') {
        Some(rest) => format!("\0{rest}"),
        None => raw.to_string(),
    }
}

#[cfg(unix)]
fn sd_notify(message: &str) {
    let Ok(raw) = env::var("NOTIFY_SOCKET") else {
        return;
    };
    if raw.is_empty() {
        return;
    }
    use std::os::unix::net::UnixDatagram;
    let socket = match UnixDatagram::bind("") {
        Ok(socket) => socket,
        Err(_) => {
            let fallback = env::temp_dir().join(format!("dantalian-notify-{}", std::process::id()));
            match UnixDatagram::bind(&fallback) {
                Ok(socket) => socket,
                Err(_) => return,
            }
        }
    };
    let target = sd_notify_socket_path(&raw);
    let _ = socket.connect(target.as_str());
    let _ = socket.send(message.as_bytes());
}

#[cfg(not(unix))]
fn sd_notify(_message: &str) {}

// ---------------------------------------------------------------------------
// Pure helpers (config parsing building blocks, backoff, validation)
// ---------------------------------------------------------------------------

fn parse_truthy(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

fn non_empty_env(get: &dyn Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    get(name)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// Resolves an environment-style variable list with existing `*_FILE` support:
/// non-empty direct variables win; otherwise `<NAME>_FILE` paths are read and
/// trimmed (trailing newlines from secret files are ignored). This is used for
/// the processor token, Wasabi/S3 credentials and every other processor env key.
fn secret_file_value(get: &dyn Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    let path = non_empty_env(get, &format!("{name}_FILE"))?;
    let contents = fs::read_to_string(path).ok()?;
    let trimmed = contents.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn env_first(get: &dyn Fn(&str) -> Option<String>, names: &[&str]) -> Option<String> {
    for name in names {
        if let Some(value) = non_empty_env(get, name) {
            return Some(value);
        }
    }
    for name in names {
        if let Some(value) = secret_file_value(get, name) {
            return Some(value);
        }
    }
    None
}

fn required_env_from(
    get: &dyn Fn(&str) -> Option<String>,
    names: &[&str],
) -> Result<String, String> {
    env_first(get, names).ok_or_else(|| format!("{} is required", names[0]))
}

fn parse_u64_from(
    get: &dyn Fn(&str) -> Option<String>,
    name: &str,
    default: u64,
) -> Result<u64, String> {
    match env_first(get, &[name]) {
        Some(value) => value
            .parse::<u64>()
            .map_err(|_| format!("{name} must be an integer")),
        None => Ok(default),
    }
}

fn select_route(
    audio_job_id: Option<&str>,
    has_processor_token: bool,
    processor_internal_api: bool,
) -> RouteKind {
    if let Some(job_id) = audio_job_id {
        return RouteKind::FixedJob(job_id.to_string());
    }
    if has_processor_token || processor_internal_api {
        return RouteKind::InternalPool;
    }
    RouteKind::Legacy
}

fn api_url_for(base: &str, route: &RouteKind, operation: &str) -> String {
    let base = base.trim_end_matches('/');
    match route {
        RouteKind::FixedJob(job_id) => {
            format!("{base}/api/internal/audio/jobs/{job_id}/{operation}")
        }
        RouteKind::InternalPool => format!("{base}/api/internal/audio/jobs/{operation}"),
        RouteKind::Legacy => format!("{base}/api/audio/jobs/{operation}"),
    }
}

fn next_backoff(current: Duration, maximum: Duration) -> Duration {
    let doubled = current.checked_mul(2).unwrap_or(maximum);
    doubled.min(maximum)
}

fn heartbeat_interval(lease_seconds: u64) -> Duration {
    Duration::from_secs((lease_seconds / 3).clamp(30, 300))
}

fn worker_processor_id(base: &str, index: usize, concurrency: usize) -> String {
    if concurrency <= 1 {
        return base.to_string();
    }
    let suffix = format!("-{index}");
    let budget = 128usize.saturating_sub(suffix.len());
    let head: String = base.chars().take(budget).collect();
    format!("{head}{suffix}")
}

fn validate_input_size(
    size: i64,
    max_input_bytes: u64,
    max_temp_bytes: u64,
) -> Result<u64, ProcessError> {
    if size <= 0 {
        return Err(ProcessError::permanent("input object size is unavailable"));
    }
    let size = size as u64;
    if size > max_input_bytes {
        return Err(ProcessError::permanent(
            "input object exceeds processor limit",
        ));
    }
    if size > max_temp_bytes {
        return Err(ProcessError::permanent(
            "input object exceeds processor temp limit",
        ));
    }
    Ok(size)
}

/// Worst-case free-space requirement for the configured worker pool:
/// each concurrent worker can own a workspace up to `max_temp_bytes`
/// (input + encoded output), and the configured headroom must remain free.
fn required_free_disk_bytes(
    max_temp_bytes: u64,
    concurrency: usize,
    min_free_bytes: u64,
) -> Option<u64> {
    let workers = u64::try_from(concurrency.max(1)).ok()?;
    max_temp_bytes
        .checked_mul(workers)?
        .checked_add(min_free_bytes)
}

fn validate_tmp_dir(path: &Path) -> Result<(), String> {
    if path.as_os_str().is_empty() {
        return Err("DANTALIAN_PROCESSOR_TMP_DIR must not be empty".to_string());
    }
    if path.parent().is_none() {
        return Err(
            "DANTALIAN_PROCESSOR_TMP_DIR must be a dedicated workspace directory, not a filesystem root"
                .to_string(),
        );
    }
    if path.exists() && !path.is_dir() {
        return Err("DANTALIAN_PROCESSOR_TMP_DIR must be a directory".to_string());
    }
    Ok(())
}

fn message_is_disk_full(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("no space left on device")
        || lower.contains("not enough space")
        || lower.contains("disk full")
        || lower.contains("disk quota exceeded")
        || lower.contains("os error 28")
        || lower.contains("os error 112")
        || lower.contains("os error 39")
}

fn io_error_is_disk_full(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(28 | 39 | 112))
        || error.kind() == std::io::ErrorKind::StorageFull
        || message_is_disk_full(&error.to_string())
}

fn map_encode_error(label: &str, error: String) -> ProcessError {
    if message_is_disk_full(&error) {
        ProcessError::disk_pressure(format!(
            "audio {label} encoding failed: audio processor disk space exhausted"
        ))
    } else {
        ProcessError::permanent(format!("audio {label} encoding failed: {error}"))
    }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

impl Config {
    fn from_env() -> Result<Self, String> {
        let mut config = Self::from_env_map(&|name| env::var(name).ok())?;
        config.init_s3_client()?;
        Ok(config)
    }

    // Parse-only construction: validates every setting and reads the S3
    // connection parameters, but deliberately does NOT build an AWS SDK
    // client (s3_client stays None). Safe to call from unit tests.
    fn from_env_map(get: &dyn Fn(&str) -> Option<String>) -> Result<Self, String> {
        let api_base_url = required_env_from(
            get,
            &["DANTALIAN_INTERNAL_API_URL", "DANTALIAN_WORKER_BASE_URL"],
        )?
        .trim_end_matches('/')
        .to_string();
        let processor_token = env_first(get, &["DANTALIAN_PROCESSOR_TOKEN"]);
        let api_token = match &processor_token {
            Some(token) => token.clone(),
            None => required_env_from(get, &["DANTALIAN_API_TOKEN"])?,
        };
        let has_processor_token = processor_token.is_some();
        let processor_internal_api = env_first(get, &["DANTALIAN_PROCESSOR_INTERNAL_API"])
            .is_some_and(|value| parse_truthy(&value));

        let processor_id = env_first(get, &["DANTALIAN_PROCESSOR_ID"])
            .unwrap_or_else(|| format!("processor-{}", std::process::id()));
        if processor_id.is_empty() || processor_id.len() > 128 {
            return Err("DANTALIAN_PROCESSOR_ID must be 1-128 characters".to_string());
        }
        let audio_job_id = env_first(get, &["DANTALIAN_AUDIO_JOB_ID"]);
        if let Some(job_id) = &audio_job_id {
            if job_id.len() != 32 || !job_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err("DANTALIAN_AUDIO_JOB_ID must be a 32-character hex id".to_string());
            }
        }
        let route = select_route(
            audio_job_id.as_deref(),
            has_processor_token,
            processor_internal_api,
        );

        let lease_seconds = parse_u64_from(
            get,
            "DANTALIAN_PROCESSOR_LEASE_SECONDS",
            DEFAULT_LEASE_SECONDS,
        )?
        .clamp(30, 3_600);

        let concurrency_raw = parse_u64_from(get, "DANTALIAN_PROCESSOR_CONCURRENCY", 1)?;
        let concurrency = usize::try_from(concurrency_raw.clamp(1, 16)).unwrap_or(1);

        let poll_initial_secs = parse_u64_from(
            get,
            "DANTALIAN_PROCESSOR_POLL_INTERVAL_SECONDS",
            DEFAULT_POLL_INTERVAL_SECONDS,
        )?
        .clamp(1, 300);
        let poll_max_secs = parse_u64_from(
            get,
            "DANTALIAN_PROCESSOR_POLL_MAX_SECONDS",
            DEFAULT_POLL_MAX_SECONDS,
        )?
        .max(poll_initial_secs);

        let tmp_dir = resolve_tmp_dir(get);
        validate_tmp_dir(&tmp_dir)?;
        let health_file = resolve_health_file(get);
        let _health_max_age_seconds = parse_u64_from(
            get,
            "DANTALIAN_PROCESSOR_HEALTH_MAX_AGE_SECONDS",
            DEFAULT_HEALTH_MAX_AGE_SECONDS,
        )?;
        let max_input_bytes = parse_u64_from(
            get,
            "DANTALIAN_PROCESSOR_MAX_INPUT_BYTES",
            DEFAULT_MAX_INPUT_BYTES,
        )?;
        let max_temp_bytes = parse_u64_from(
            get,
            "DANTALIAN_PROCESSOR_MAX_TEMP_BYTES",
            DEFAULT_MAX_TEMP_BYTES,
        )?;
        let min_free_bytes = parse_u64_from(
            get,
            "DANTALIAN_PROCESSOR_MIN_FREE_BYTES",
            DEFAULT_MIN_FREE_BYTES,
        )?;
        if max_input_bytes == 0 {
            return Err("DANTALIAN_PROCESSOR_MAX_INPUT_BYTES must be greater than 0".to_string());
        }
        if max_temp_bytes == 0 {
            return Err("DANTALIAN_PROCESSOR_MAX_TEMP_BYTES must be greater than 0".to_string());
        }
        if max_temp_bytes < max_input_bytes {
            return Err(
                "DANTALIAN_PROCESSOR_MAX_TEMP_BYTES must be at least DANTALIAN_PROCESSOR_MAX_INPUT_BYTES (the workspace holds input and output)"
                    .to_string(),
            );
        }
        let effective_workers = if audio_job_id.is_some() {
            1
        } else {
            concurrency
        };
        if required_free_disk_bytes(max_temp_bytes, effective_workers, min_free_bytes).is_none() {
            return Err("processor disk capacity settings overflow u64".to_string());
        }

        let bucket = required_env_from(get, &["WASABI_BUCKET", "S3_BUCKET"])?;
        let access_key = required_env_from(get, &["WASABI_ACCESS_KEY_ID", "S3_ACCESS_KEY_ID"])?;
        let secret_key =
            required_env_from(get, &["WASABI_SECRET_ACCESS_KEY", "S3_SECRET_ACCESS_KEY"])?;
        let endpoint =
            required_env_from(get, &["WASABI_ENDPOINT", "S3_ENDPOINT", "S3_ENDPOINT_URL"])?;
        let region = required_env_from(get, &["WASABI_REGION", "S3_REGION"])?;
        Ok(Self {
            api_base_url,
            api_token,
            processor_id,
            audio_job_id,
            route,
            lease_seconds,
            once: env_first(get, &["DANTALIAN_PROCESSOR_ONCE"])
                .is_some_and(|value| parse_truthy(&value)),
            concurrency,
            poll_initial: Duration::from_secs(poll_initial_secs),
            poll_max: Duration::from_secs(poll_max_secs),
            tmp_dir,
            max_input_bytes,
            max_temp_bytes,
            min_free_bytes,
            stale_workspace_seconds: parse_u64_from(
                get,
                "DANTALIAN_PROCESSOR_STALE_WORKSPACE_SECONDS",
                DEFAULT_STALE_WORKSPACE_SECONDS,
            )?,
            shutdown_grace_ms: parse_u64_from(
                get,
                "DANTALIAN_PROCESSOR_SHUTDOWN_GRACE_MS",
                DEFAULT_SHUTDOWN_GRACE_MS,
            )?,
            health_file,
            bucket,
            s3_endpoint: endpoint,
            s3_region: region,
            s3_access_key: access_key,
            s3_secret_key: secret_key,
            s3_client: None,
        })
    }

    /// Build the AWS S3 client on the production startup path only.
    /// Client construction initializes the TLS provider, which panics when
    /// no native root certificates can be parsed on the host; convert that
    /// panic into a clean startup error instead of aborting.
    fn init_s3_client(&mut self) -> Result<(), String> {
        if self.s3_client.is_some() {
            return Ok(());
        }
        let credentials = Credentials::new(
            self.s3_access_key.clone(),
            self.s3_secret_key.clone(),
            None,
            None,
            "dantalian-audio-processor",
        );
        let sdk_config = aws_sdk_s3::Config::builder()
            .endpoint_url(self.s3_endpoint.clone())
            .region(Region::new(self.s3_region.clone()))
            .credentials_provider(credentials)
            .force_path_style(true)
            .build();
        let client = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            aws_sdk_s3::Client::from_conf(sdk_config)
        }))
        .map_err(|_| {
            "S3 client initialization failed: TLS root certificates may be unavailable on this host"
                .to_string()
        })?;
        self.s3_client = Some(client);
        Ok(())
    }

    fn s3_client(&self) -> &aws_sdk_s3::Client {
        self.s3_client
            .as_ref()
            .expect("S3 client initialized at startup via init_s3_client")
    }

    fn effective_concurrency(&self) -> usize {
        if self.audio_job_id.is_some() {
            1
        } else {
            self.concurrency
        }
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

#[tokio::main]
async fn main() -> Result<(), String> {
    // Healthcheck short-circuits before any S3/API configuration.
    if env::args().any(|arg| arg == "--healthcheck") {
        std::process::exit(run_healthcheck());
    }

    // Install signal handlers before anything else can block.
    let shutdown = Arc::new(Shutdown::new());
    spawn_signal_watcher(shutdown.clone());

    // A health marker from a previous crashed process (for example a
    // container restart that preserved its writable /tmp) must never make this
    // new process look healthy before configuration and startup checks finish.
    // Remove it before Config::from_env() can fail; --healthcheck already
    // exited above and still observes the previous marker when called from
    // outside against a running instance.
    let startup_health_file = resolve_health_file(&|name| env::var(name).ok());
    let _ = fs::remove_file(&startup_health_file);

    let config = Arc::new(Config::from_env()?);
    let client = Client::new();
    let registry: ActiveWorkspaces = Arc::new(Mutex::new(HashSet::new()));

    fs::create_dir_all(&config.tmp_dir)
        .map_err(|_| "audio processor temp dir creation failed".to_string())?;
    {
        let active: HashSet<PathBuf> = registry.lock().map(|set| set.clone()).unwrap_or_default();
        let _ = sweep_stale_workspaces(
            &config.tmp_dir,
            Duration::from_secs(config.stale_workspace_seconds),
            SystemTime::now(),
            &active,
        );
    }

    touch_health_file(&config.health_file);
    sd_notify("READY=1");

    // Periodic health + watchdog updates, independent of job processing.
    {
        let health_file = config.health_file.clone();
        let shutdown_task = shutdown.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_task.wait() => break,
                    _ = tokio::time::sleep(HEALTH_INTERVAL) => {}
                }
                if shutdown_task.is_shutdown() {
                    break;
                }
                touch_health_file(&health_file);
                sd_notify("WATCHDOG=1");
            }
        });
    }

    let worker_count = config.effective_concurrency();
    let mut handles = Vec::with_capacity(worker_count);
    for index in 0..worker_count {
        let worker_config = config.clone();
        let worker_client = client.clone();
        let worker_shutdown = shutdown.clone();
        let worker_registry = registry.clone();
        handles.push(tokio::spawn(async move {
            run_worker(
                worker_client,
                worker_config,
                worker_shutdown,
                worker_registry,
                index,
            )
            .await
        }));
    }

    let completion = Arc::new(Notify::new());
    let done_flag = Arc::new(AtomicBool::new(false));
    let results: Arc<Mutex<Vec<Result<(), String>>>> = Arc::new(Mutex::new(Vec::new()));
    {
        let completion_task = completion.clone();
        let done_task = done_flag.clone();
        let results_task = results.clone();
        tokio::spawn(async move {
            for handle in handles {
                let result = match handle.await {
                    Ok(result) => result,
                    Err(_) => Err("audio processor worker panicked".to_string()),
                };
                if let Ok(mut guard) = results_task.lock() {
                    guard.push(result);
                }
            }
            done_task.store(true, Ordering::SeqCst);
            completion_task.notify_one();
            completion_task.notify_waiters();
        });
    }

    // Wait for workers, honouring the shutdown grace period.
    tokio::select! {
        _ = wait_for_completion(&done_flag, &completion) => {}
        _ = shutdown.wait() => {
            let grace = Duration::from_millis(config.shutdown_grace_ms);
            let timed_out = tokio::time::timeout(
                grace,
                wait_for_completion(&done_flag, &completion),
            )
            .await
            .is_err();
            if timed_out {
                // Stuck (e.g. mid-encode blocking thread on Unix): clean up
                // remaining workspaces and exit without uploading partials.
                force_remove_workspaces(&registry);
                let _ = fs::remove_file(&config.health_file);
                sd_notify("STOPPING=1");
                log_shutdown_exceeded(&config);
                std::process::exit(0);
            }
        }
    }

    let first_error = {
        let guard = results
            .lock()
            .map_err(|_| "audio processor result lock failed".to_string())?;
        guard
            .iter()
            .find_map(|result| result.as_ref().err().cloned())
    };

    let _ = fs::remove_file(&config.health_file);
    sd_notify("STOPPING=1");
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

fn run_healthcheck() -> i32 {
    let get = |name: &str| env::var(name).ok();
    let path = resolve_health_file(&get);
    let max_age_seconds = parse_u64_from(
        &get,
        "DANTALIAN_PROCESSOR_HEALTH_MAX_AGE_SECONDS",
        DEFAULT_HEALTH_MAX_AGE_SECONDS,
    )
    .unwrap_or(DEFAULT_HEALTH_MAX_AGE_SECONDS);
    if healthcheck_ok(
        &path,
        Duration::from_secs(max_age_seconds),
        SystemTime::now(),
    ) {
        0
    } else {
        1
    }
}

async fn wait_for_completion(done: &AtomicBool, notify: &Notify) {
    loop {
        if done.load(Ordering::SeqCst) {
            return;
        }
        notify.notified().await;
    }
}

fn log_shutdown_exceeded(config: &Config) {
    eprintln!(
        "{}",
        serde_json::json!({
            "event": "audio_processor.shutdown_grace_exceeded",
            "processor_id": config.processor_id,
        })
    );
}

// ---------------------------------------------------------------------------
// Worker loops
// ---------------------------------------------------------------------------

async fn sleep_or_shutdown(shutdown: &Shutdown, duration: Duration) -> bool {
    tokio::select! {
        _ = shutdown.wait() => true,
        _ = tokio::time::sleep(duration) => shutdown.is_shutdown(),
    }
}

async fn run_worker(
    client: Client,
    config: Arc<Config>,
    shutdown: Arc<Shutdown>,
    registry: ActiveWorkspaces,
    index: usize,
) -> Result<(), String> {
    let single_attempt = config.audio_job_id.is_some();
    let worker_id =
        worker_processor_id(&config.processor_id, index, config.effective_concurrency());
    let mut backoff = config.poll_initial;

    loop {
        if shutdown.is_shutdown() {
            break;
        }
        let claim_outcome = tokio::select! {
            _ = shutdown.wait() => break,
            outcome = claim(&client, &config, &worker_id) => outcome,
        };
        match claim_outcome {
            Ok(Some(claim)) => {
                backoff = config.poll_initial;
                log_event("audio_job.claimed", &config, Some(&claim), None, None);
                let mut disk_pause = None;
                match process_claim(&client, &config, claim.clone(), &shutdown, &registry).await {
                    Ok(()) => {
                        log_event("audio_job.completed", &config, Some(&claim), None, None);
                    }
                    Err(error) => {
                        log_event(
                            "audio_job.failed",
                            &config,
                            Some(&claim),
                            Some(error.class()),
                            Some(error.summary()),
                        );
                        if error.is_disk_pressure() {
                            // Do not immediately claim another job while the
                            // workspace volume is full; the failed job is
                            // scheduled for retry by the server, bounded by its
                            // max-attempt count.
                            disk_pause = Some(Duration::from_secs(error.backoff_seconds()));
                        }
                    }
                }
                if single_attempt {
                    break;
                }
                if let Some(pause) = disk_pause
                    && sleep_or_shutdown(&shutdown, pause).await
                {
                    break;
                }
                // ONCE mode drains until a claim returns no job; normal
                // mode loops forever. Both re-claim immediately after a job.
            }
            Ok(None) => {
                if single_attempt || config.once {
                    break;
                }
                if sleep_or_shutdown(&shutdown, backoff).await {
                    break;
                }
                backoff = next_backoff(backoff, config.poll_max);
            }
            Err(error) => {
                if single_attempt {
                    return Err(error);
                }
                eprintln!(
                    "{}",
                    serde_json::json!({
                        "event": "audio_job.claim_error",
                        "processor_id": worker_id,
                        "error_summary": error,
                    })
                );
                if sleep_or_shutdown(&shutdown, backoff).await {
                    break;
                }
                backoff = next_backoff(backoff, config.poll_max);
            }
        }
        if shutdown.is_shutdown() {
            break;
        }
    }
    Ok(())
}

async fn claim(
    client: &Client,
    config: &Config,
    worker_id: &str,
) -> Result<Option<AudioJobClaim>, String> {
    let response = client
        .post(api_url(config, "claim"))
        .bearer_auth(&config.api_token)
        .json(&ClaimRequest {
            processor_id: worker_id,
            lease_seconds: config.lease_seconds,
        })
        .send()
        .await
        .map_err(|_| "audio processor claim request failed".to_string())?;
    if response.status() == StatusCode::NO_CONTENT {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err("audio processor claim was rejected".to_string());
    }
    let body = response
        .json::<AudioJobClaim>()
        .await
        .map_err(|_| "audio processor claim response was invalid".to_string())?;
    Ok(Some(body))
}

#[derive(Clone)]
struct ProcessCtx {
    shutdown: Arc<Shutdown>,
    registry: ActiveWorkspaces,
    lease_lost: Arc<AtomicBool>,
}

fn check_can_upload(ctx: &ProcessCtx) -> Result<(), ProcessError> {
    if ctx.shutdown.is_shutdown() {
        return Err(ProcessError::cancelled("shutdown requested"));
    }
    if ctx.lease_lost.load(Ordering::SeqCst) {
        return Err(ProcessError::cancelled("audio lease lost"));
    }
    Ok(())
}

async fn process_claim(
    client: &Client,
    config: &Config,
    claim: AudioJobClaim,
    shutdown: &Arc<Shutdown>,
    registry: &ActiveWorkspaces,
) -> Result<(), ProcessError> {
    let lease_lost = Arc::new(AtomicBool::new(false));
    let heartbeat = spawn_heartbeat(
        client.clone(),
        config.clone(),
        claim.clone(),
        lease_lost.clone(),
        shutdown.clone(),
    );
    let ctx = ProcessCtx {
        shutdown: shutdown.clone(),
        registry: registry.clone(),
        lease_lost: lease_lost.clone(),
    };
    let result = process_object(config, &claim, &ctx).await;
    heartbeat.abort();

    match result {
        Ok(()) => {
            if lease_lost.load(Ordering::SeqCst) || shutdown.is_shutdown() {
                log_event("audio_job.cancelled", config, Some(&claim), None, None);
                return Ok(());
            }
            complete(client, config, &claim)
                .await
                .map_err(|_| ProcessError::retryable("worker completion update failed"))
        }
        Err(ProcessError::Cancelled(_)) => {
            log_event("audio_job.cancelled", config, Some(&claim), None, None);
            Ok(())
        }
        Err(error) => {
            if lease_lost.load(Ordering::SeqCst) || shutdown.is_shutdown() {
                log_event("audio_job.cancelled", config, Some(&claim), None, None);
                return Ok(());
            }
            let failure = AudioJobFailure {
                error_summary: error.summary().to_string(),
                retryable: error.is_retryable(),
                backoff_seconds: error.backoff_seconds(),
            };
            fail(client, config, &claim, failure)
                .await
                .map_err(|_| ProcessError::retryable("worker failure update failed"))
                .map(|_| ())
        }
    }
}

fn spawn_heartbeat(
    client: Client,
    config: Config,
    claim: AudioJobClaim,
    lease_lost: Arc<AtomicBool>,
    shutdown: Arc<Shutdown>,
) -> tokio::task::JoinHandle<()> {
    let interval = heartbeat_interval(config.lease_seconds);
    let health_file = config.health_file.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown.wait() => return,
                _ = tokio::time::sleep(interval) => {}
            }
            if shutdown.is_shutdown() {
                return;
            }
            let result = client
                .post(api_url(&config, "renew"))
                .bearer_auth(&config.api_token)
                .json(&serde_json::json!({
                    "claim": &claim,
                    "lease_seconds": config.lease_seconds,
                }))
                .send()
                .await;
            match result {
                Ok(response) if response.status().is_success() => {
                    touch_health_file(&health_file);
                }
                _ => {
                    lease_lost.store(true, Ordering::SeqCst);
                    return;
                }
            }
        }
    })
}

async fn process_object(
    config: &Config,
    claim: &AudioJobClaim,
    ctx: &ProcessCtx,
) -> Result<(), ProcessError> {
    check_can_upload(ctx)?;
    let s3 = config.s3_client();
    let metadata = s3
        .head_object()
        .bucket(&config.bucket)
        .key(&claim.job.input_object_key)
        .send()
        .await
        .map_err(|_| ProcessError::retryable("input object metadata lookup failed"))?;
    let input_size = validate_input_size(
        metadata.content_length().unwrap_or(0),
        config.max_input_bytes,
        config.max_temp_bytes,
    )?;

    let workspace_path =
        unique_workspace_dir(&config.tmp_dir, &claim.job.id, claim.job.attempt_count);
    fs::create_dir_all(&workspace_path).map_err(|error| {
        if io_error_is_disk_full(&error) {
            ProcessError::disk_pressure("audio workspace creation failed: disk space exhausted")
        } else {
            ProcessError::retryable("audio workspace creation failed")
        }
    })?;
    let _guard = WorkspaceGuard::acquire(workspace_path.clone(), ctx.registry.clone())
        .map_err(ProcessError::retryable)?;
    let input_path = workspace_path.join("input");
    let output_path = workspace_path.join("output");

    let required_space = required_free_disk_bytes(
        config.max_temp_bytes,
        config.effective_concurrency(),
        config.min_free_bytes,
    )
    .ok_or(ProcessError::permanent(
        "processor disk capacity settings overflow",
    ))?;
    let available = available_space(&workspace_path)
        .map_err(|_| ProcessError::retryable("audio disk headroom lookup failed"))?;
    if available < required_space {
        return Err(ProcessError::disk_pressure(format!(
            "audio processor disk headroom is insufficient: need {required_space} bytes free, available {available} bytes"
        )));
    }

    // Bounded streaming download.
    let object = s3
        .get_object()
        .bucket(&config.bucket)
        .key(&claim.job.input_object_key)
        .send()
        .await
        .map_err(|_| ProcessError::retryable("input object download failed"))?;
    let download_limit = input_size.min(config.max_input_bytes);
    let mut reader = object
        .body
        .into_async_read()
        .take(download_limit.saturating_add(1));
    let mut file = tokio::fs::File::create(&input_path)
        .await
        .map_err(|error| {
            if io_error_is_disk_full(&error) {
                ProcessError::disk_pressure("input workspace open failed: disk space exhausted")
            } else {
                ProcessError::retryable("input workspace open failed")
            }
        })?;
    let copied = tokio::io::copy(&mut reader, &mut file)
        .await
        .map_err(|error| {
            if io_error_is_disk_full(&error) {
                ProcessError::disk_pressure("input object streaming failed: disk space exhausted")
            } else {
                ProcessError::retryable("input object streaming failed")
            }
        })?;
    file.flush().await.map_err(|error| {
        if io_error_is_disk_full(&error) {
            ProcessError::disk_pressure("input workspace flush failed: disk space exhausted")
        } else {
            ProcessError::retryable("input workspace flush failed")
        }
    })?;
    drop(file);
    if copied > download_limit {
        return Err(ProcessError::permanent(
            "input object exceeds processor limit",
        ));
    }
    if copied != input_size {
        return Err(ProcessError::retryable(
            "input object download size mismatch",
        ));
    }
    check_can_upload(ctx)?;

    let codec = claim.job.codec;
    let bitrate_kbps = claim.job.bitrate_kbps;
    let source_extension = extension(&claim.job.input_object_key)
        .map(str::to_string)
        .ok_or(ProcessError::permanent("input object extension is invalid"))?;
    let job_id = claim.job.id.clone();
    let input_for_encoder = input_path.clone();
    let output_for_encoder = output_path.clone();
    let mut encode_join = tokio::task::spawn_blocking(move || match codec {
        AudioCodec::Opus => dantalian::audio_codec::encode_opus_file_with_bitrate(
            input_for_encoder,
            output_for_encoder,
            &source_extension,
            &job_id,
            bitrate_kbps,
        )
        .map_err(|error| map_encode_error("Opus", error)),
        AudioCodec::Aac => dantalian::audio_codec::encode_aac_file_with_bitrate(
            input_for_encoder,
            output_for_encoder,
            &source_extension,
            bitrate_kbps,
        )
        .map_err(|error| map_encode_error("AAC", error)),
    });
    tokio::select! {
        joined = &mut encode_join => {
            joined
                .map_err(|_| ProcessError::permanent("audio processor task failed"))??;
        }
        _ = ctx.shutdown.wait() => {
            return Err(ProcessError::cancelled("shutdown during encode"));
        }
    }
    check_can_upload(ctx)?;

    let output_len = tokio::fs::metadata(&output_path)
        .await
        .map_err(|_| ProcessError::retryable("output workspace read failed"))?
        .len();
    if output_len == 0 {
        return Err(ProcessError::permanent("encoded output is empty"));
    }
    let total_temp = copied
        .checked_add(output_len)
        .ok_or(ProcessError::permanent("encoded output size overflows"))?;
    if total_temp > config.max_temp_bytes {
        return Err(ProcessError::permanent(
            "encoded output exceeds processor temp limit",
        ));
    }
    check_can_upload(ctx)?;

    let content_type = match codec {
        AudioCodec::Opus => "audio/ogg",
        AudioCodec::Aac => "audio/aac",
    };
    let output = ByteStream::from_path(&output_path)
        .await
        .map_err(|_| ProcessError::retryable("output workspace read failed"))?;
    s3.put_object()
        .bucket(&config.bucket)
        .key(&claim.job.output_object_key)
        .content_type(content_type)
        .body(output)
        .send()
        .await
        .map_err(|_| ProcessError::retryable("output object upload failed"))?;
    Ok(())
    // _guard drops here on every path: registry entry removed and the
    // workspace directory deleted.
}

async fn complete(client: &Client, config: &Config, claim: &AudioJobClaim) -> Result<(), String> {
    let response = client
        .post(api_url(config, "complete"))
        .bearer_auth(&config.api_token)
        .json(&ClaimBody { claim })
        .send()
        .await
        .map_err(|_| "worker completion request failed".to_string())?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err("worker rejected audio completion".to_string())
    }
}

async fn fail(
    client: &Client,
    config: &Config,
    claim: &AudioJobClaim,
    failure: AudioJobFailure,
) -> Result<(), String> {
    let response = client
        .post(api_url(config, "fail"))
        .bearer_auth(&config.api_token)
        .json(&FailureBody { claim, failure })
        .send()
        .await
        .map_err(|_| "worker failure request failed".to_string())?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err("worker rejected audio failure".to_string())
    }
}

fn log_event(
    event: &str,
    config: &Config,
    claim: Option<&AudioJobClaim>,
    error_class: Option<&str>,
    error_summary: Option<&str>,
) {
    let mut payload = serde_json::json!({
        "event": event,
        "processor_id": config.processor_id,
    });
    if let Some(claim) = claim {
        payload["job_id"] = serde_json::json!(claim.job.id);
        payload["status"] = serde_json::json!(claim.job.status);
        payload["attempt"] = serde_json::json!(claim.job.attempt_count);
    }
    if let Some(error_class) = error_class {
        payload["error_class"] = serde_json::json!(error_class);
    }
    if let Some(error_summary) = error_summary {
        payload["error_summary"] = serde_json::json!(error_summary);
    }
    eprintln!("{payload}");
}

fn extension(key: &str) -> Option<&str> {
    key.rsplit_once('.')
        .map(|(_, extension)| extension)
        .filter(|extension| !extension.is_empty() && extension.len() <= 10)
}

fn api_url(config: &Config, operation: &str) -> String {
    api_url_for(&config.api_base_url, &config.route, operation)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn base_map() -> HashMap<String, String> {
        HashMap::from([
            (
                "DANTALIAN_WORKER_BASE_URL".to_string(),
                "http://worker.example".to_string(),
            ),
            ("DANTALIAN_API_TOKEN".to_string(), "api-token".to_string()),
            ("WASABI_BUCKET".to_string(), "wasabi-bucket".to_string()),
            (
                "WASABI_ACCESS_KEY_ID".to_string(),
                "wasabi-access".to_string(),
            ),
            (
                "WASABI_SECRET_ACCESS_KEY".to_string(),
                "wasabi-secret".to_string(),
            ),
            (
                "WASABI_ENDPOINT".to_string(),
                "https://s3.example".to_string(),
            ),
            ("WASABI_REGION".to_string(), "eu-central-2".to_string()),
        ])
    }

    fn config_from(map: &HashMap<String, String>) -> Result<Config, String> {
        Config::from_env_map(&|name| map.get(name).cloned())
    }

    #[test]
    fn config_defaults_and_legacy_route() {
        let config = config_from(&base_map()).expect("config");
        assert_eq!(config.api_base_url, "http://worker.example");
        assert_eq!(config.api_token, "api-token");
        assert_eq!(config.route, RouteKind::Legacy);
        assert_eq!(config.concurrency, 1);
        assert_eq!(config.poll_initial, Duration::from_secs(5));
        assert_eq!(config.poll_max, Duration::from_secs(60));
        assert_eq!(config.max_input_bytes, 3 * 1024 * 1024 * 1024);
        assert_eq!(config.max_temp_bytes, 4 * 1024 * 1024 * 1024);
        assert_eq!(config.min_free_bytes, 512 * 1024 * 1024);
        assert_eq!(config.lease_seconds, DEFAULT_LEASE_SECONDS);
        assert!(!config.once);
        assert_eq!(config.bucket, "wasabi-bucket");
        assert!(config.health_file.ends_with(HEALTH_FILE_NAME));
    }

    #[test]
    fn internal_api_url_and_processor_token_take_precedence() {
        let mut map = base_map();
        map.insert(
            "DANTALIAN_INTERNAL_API_URL".to_string(),
            "http://internal.example/".to_string(),
        );
        map.insert(
            "DANTALIAN_PROCESSOR_TOKEN".to_string(),
            "processor-token".to_string(),
        );
        let config = config_from(&map).expect("config");
        assert_eq!(config.api_base_url, "http://internal.example");
        assert_eq!(config.api_token, "processor-token");
        assert_eq!(config.route, RouteKind::InternalPool);
        assert_eq!(
            api_url(&config, "claim"),
            "http://internal.example/api/internal/audio/jobs/claim"
        );
    }

    #[test]
    fn fixed_job_route_wins_and_forces_single_worker() {
        let mut map = base_map();
        map.insert(
            "DANTALIAN_AUDIO_JOB_ID".to_string(),
            "0123456789abcdef0123456789abcdef".to_string(),
        );
        map.insert(
            "DANTALIAN_PROCESSOR_TOKEN".to_string(),
            "processor-token".to_string(),
        );
        map.insert(
            "DANTALIAN_PROCESSOR_CONCURRENCY".to_string(),
            "8".to_string(),
        );
        let config = config_from(&map).expect("config");
        assert_eq!(
            config.route,
            RouteKind::FixedJob("0123456789abcdef0123456789abcdef".to_string())
        );
        assert_eq!(config.effective_concurrency(), 1);
        assert_eq!(
            api_url(&config, "complete"),
            "http://worker.example/api/internal/audio/jobs/0123456789abcdef0123456789abcdef/complete"
        );
    }

    #[test]
    fn internal_api_flag_selects_pool_route_without_processor_token() {
        let mut map = base_map();
        map.insert(
            "DANTALIAN_PROCESSOR_INTERNAL_API".to_string(),
            "true".to_string(),
        );
        let config = config_from(&map).expect("config");
        assert_eq!(config.route, RouteKind::InternalPool);
        assert_eq!(
            api_url_for("http://h", &config.route, "renew"),
            "http://h/api/internal/audio/jobs/renew"
        );
        let legacy = select_route(None, false, false);
        assert_eq!(legacy, RouteKind::Legacy);
        assert_eq!(
            api_url_for("http://h/", &legacy, "fail"),
            "http://h/api/audio/jobs/fail"
        );
    }

    #[test]
    fn missing_token_or_base_is_rejected() {
        let mut map = base_map();
        map.remove("DANTALIAN_API_TOKEN");
        assert!(config_from(&map).is_err());

        let mut map = base_map();
        map.remove("DANTALIAN_WORKER_BASE_URL");
        assert!(config_from(&map).is_err());

        // Processor token alone satisfies the token requirement.
        let mut map = base_map();
        map.remove("DANTALIAN_API_TOKEN");
        map.insert(
            "DANTALIAN_PROCESSOR_TOKEN".to_string(),
            "only-processor".to_string(),
        );
        assert!(config_from(&map).is_ok());
    }

    #[test]
    fn s3_aliases_supply_storage_settings() {
        let mut map = base_map();
        for name in [
            "WASABI_BUCKET",
            "WASABI_ACCESS_KEY_ID",
            "WASABI_SECRET_ACCESS_KEY",
            "WASABI_ENDPOINT",
            "WASABI_REGION",
        ] {
            map.remove(name);
        }
        map.insert("S3_BUCKET".to_string(), "s3-bucket".to_string());
        map.insert("S3_ACCESS_KEY_ID".to_string(), "s3-access".to_string());
        map.insert("S3_SECRET_ACCESS_KEY".to_string(), "s3-secret".to_string());
        map.insert(
            "S3_ENDPOINT".to_string(),
            "https://s3-alias.example".to_string(),
        );
        map.insert("S3_REGION".to_string(), "us-east-1".to_string());
        let config = config_from(&map).expect("config");
        assert_eq!(config.bucket, "s3-bucket");
    }

    #[test]
    fn numeric_env_clamping_and_validation() {
        let mut map = base_map();
        map.insert(
            "DANTALIAN_PROCESSOR_CONCURRENCY".to_string(),
            "99".to_string(),
        );
        map.insert(
            "DANTALIAN_PROCESSOR_POLL_INTERVAL_SECONDS".to_string(),
            "0".to_string(),
        );
        map.insert(
            "DANTALIAN_PROCESSOR_POLL_MAX_SECONDS".to_string(),
            "30".to_string(),
        );
        let config = config_from(&map).expect("config");
        assert_eq!(config.concurrency, 16);
        assert_eq!(config.poll_initial, Duration::from_secs(1));
        assert_eq!(config.poll_max, Duration::from_secs(30));

        let mut map = base_map();
        map.insert(
            "DANTALIAN_PROCESSOR_CONCURRENCY".to_string(),
            "0".to_string(),
        );
        map.insert(
            "DANTALIAN_PROCESSOR_POLL_INTERVAL_SECONDS".to_string(),
            "120".to_string(),
        );
        map.insert(
            "DANTALIAN_PROCESSOR_POLL_MAX_SECONDS".to_string(),
            "60".to_string(),
        );
        let config = config_from(&map).expect("config");
        assert_eq!(config.concurrency, 1);
        // Max is raised to at least the initial interval.
        assert_eq!(config.poll_max, Duration::from_secs(120));

        let mut map = base_map();
        map.insert(
            "DANTALIAN_PROCESSOR_CONCURRENCY".to_string(),
            "many".to_string(),
        );
        assert!(config_from(&map).is_err());

        let mut map = base_map();
        map.insert("DANTALIAN_AUDIO_JOB_ID".to_string(), "not-hex".to_string());
        assert!(config_from(&map).is_err());
    }

    #[test]
    fn truthy_parsing() {
        for value in ["1", "true", " TRUE ", "yes", "on"] {
            assert!(parse_truthy(value), "{value}");
        }
        for value in ["0", "false", "", "off", "2"] {
            assert!(!parse_truthy(value), "{value}");
        }
    }

    #[test]
    fn backoff_doubles_and_caps() {
        let initial = Duration::from_secs(5);
        let maximum = Duration::from_secs(60);
        assert_eq!(next_backoff(initial, maximum), Duration::from_secs(10));
        assert_eq!(
            next_backoff(Duration::from_secs(40), maximum),
            Duration::from_secs(60)
        );
        assert_eq!(
            next_backoff(Duration::from_secs(60), maximum),
            Duration::from_secs(60)
        );
        assert_eq!(
            next_backoff(Duration::from_secs(u64::MAX / 2 + 1), maximum),
            maximum
        );
    }

    #[test]
    fn heartbeat_interval_matches_lease_third_clamped() {
        assert_eq!(heartbeat_interval(900), Duration::from_secs(300));
        assert_eq!(heartbeat_interval(300), Duration::from_secs(100));
        assert_eq!(heartbeat_interval(90), Duration::from_secs(30));
        assert_eq!(heartbeat_interval(3600), Duration::from_secs(300));
    }

    #[test]
    fn worker_ids_are_distinct_only_when_concurrent() {
        assert_eq!(worker_processor_id("proc", 0, 1), "proc");
        assert_eq!(worker_processor_id("proc", 2, 4), "proc-2");
        assert!(worker_processor_id("proc", 2, 4).len() <= 128);
    }

    #[test]
    fn input_size_validation() {
        assert_eq!(validate_input_size(10, 100, 1000).expect("ok"), 10);
        assert!(matches!(
            validate_input_size(0, 100, 1000),
            Err(ProcessError::Permanent(_))
        ));
        assert!(matches!(
            validate_input_size(-5, 100, 1000),
            Err(ProcessError::Permanent(_))
        ));
        assert!(matches!(
            validate_input_size(101, 100, 1000),
            Err(ProcessError::Permanent(_))
        ));
        assert!(matches!(
            validate_input_size(500, 1000, 100),
            Err(ProcessError::Permanent(_))
        ));
    }

    fn unique_test_root(prefix: &str) -> PathBuf {
        let root = env::temp_dir().join(format!(
            "{}-{}-{}",
            prefix,
            std::process::id(),
            WORKSPACE_COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root)
            .unwrap_or_else(|error| panic!("create test root {}: {error}", root.display()));
        root
    }

    #[test]
    fn healthcheck_freshness_uses_injected_now() {
        let root = unique_test_root("dantalian-health-test");
        let path = root.join(HEALTH_FILE_NAME);
        let max_age = Duration::from_secs(120);
        assert!(!healthcheck_ok(&path, max_age, SystemTime::now()));
        touch_health_file(&path);
        assert!(path.is_file(), "touch must create {}", path.display());
        // Derive every reference time from the actual on-disk mtime so the
        // test does not depend on wall-clock capture/rounding order.
        let modified = fs::metadata(&path)
            .expect("health file metadata")
            .modified()
            .expect("health file mtime");
        assert!(healthcheck_ok(&path, max_age, modified), "fresh at mtime");
        assert!(
            healthcheck_ok(&path, max_age, modified + Duration::from_secs(119)),
            "fresh just within max age"
        );
        assert!(
            !healthcheck_ok(&path, max_age, modified + Duration::from_secs(121)),
            "stale just beyond max age"
        );
        // Clock skew (mtime in the future relative to evaluation) is fresh.
        assert!(
            healthcheck_ok(&path, max_age, modified - Duration::from_secs(60)),
            "future mtime counts as fresh"
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn workspace_names_are_unique_and_prefixed() {
        let first = workspace_dir_name("abc123", 2, 4242, 7);
        let second = workspace_dir_name("abc123", 2, 4242, 8);
        assert!(first.starts_with(WORKSPACE_PREFIX));
        assert_ne!(first, second);
        assert!(first.contains("abc123"));
        assert!(first.contains("4242"));
        let sanitized = workspace_dir_name("../evil", 1, 1, 1);
        assert!(sanitized.starts_with(WORKSPACE_PREFIX));
        assert!(!sanitized.contains(".."));
    }

    #[test]
    fn sweep_removes_only_stale_prefixed_directories() {
        let root = unique_test_root("dantalian-sweep-test");
        let stale = root.join("dantalian-audio-old");
        let fresh = root.join("dantalian-audio-new");
        let other = root.join("unrelated-old");
        let a_file = root.join("dantalian-audio-file");
        for dir in [&stale, &fresh, &other] {
            fs::create_dir_all(dir)
                .unwrap_or_else(|error| panic!("create {}: {error}", dir.display()));
            fs::write(dir.join("payload"), b"x")
                .unwrap_or_else(|error| panic!("write payload in {}: {error}", dir.display()));
        }
        fs::write(&a_file, b"x")
            .unwrap_or_else(|error| panic!("write {}: {error}", a_file.display()));

        // Evaluate against a time derived from the stale dir's actual
        // on-disk mtime (plus the TTL), so the test does not depend on
        // wall-clock capture order or filesystem timestamp rounding.
        // At that instant the fresh dir is aged past the TTL too, so its
        // survival proves the active-set exemption.
        let ttl = Duration::from_secs(3600);
        let stale_modified = fs::metadata(&stale)
            .expect("stale dir metadata")
            .modified()
            .expect("stale dir mtime");
        let eval_now = stale_modified + ttl + Duration::from_secs(120);
        let active = HashSet::from([fresh.clone()]);
        let removed = sweep_stale_workspaces(&root, ttl, eval_now, &active);
        assert_eq!(removed, 1, "only the stale prefixed dir is removed");
        assert!(!stale.exists(), "stale dir {} removed", stale.display());
        assert!(fresh.exists(), "active workspace {} kept", fresh.display());
        assert!(other.exists(), "non-prefixed dir {} kept", other.display());
        assert!(a_file.exists(), "prefixed file {} kept", a_file.display());

        // Nothing is stale when evaluated at the dirs' creation time.
        let removed_now = sweep_stale_workspaces(&root, ttl, stale_modified, &HashSet::new());
        assert_eq!(removed_now, 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn disk_capacity_formula_matches_processor_limits() {
        let gib = 1024 * 1024 * 1024;
        let mib = 1024 * 1024;
        assert_eq!(
            required_free_disk_bytes(DEFAULT_MAX_TEMP_BYTES, 1, DEFAULT_MIN_FREE_BYTES),
            Some(4 * gib + 512 * mib),
            "default concurrency 1 needs 4 GiB + 512 MiB free"
        );
        assert_eq!(
            required_free_disk_bytes(DEFAULT_MAX_TEMP_BYTES, 2, DEFAULT_MIN_FREE_BYTES),
            Some(8 * gib + 512 * mib),
            "two workers need two worst-case workspaces plus headroom"
        );
        assert_eq!(
            required_free_disk_bytes(u64::MAX, 2, 0),
            None,
            "overflow must be rejected rather than wrapping"
        );
        assert!(required_free_disk_bytes(0, 1, 0).is_some());
    }

    #[test]
    fn disk_pressure_errors_are_retryable_with_distinct_backoff() {
        let pressure = ProcessError::disk_pressure("audio processor disk headroom");
        assert!(pressure.is_retryable());
        assert!(pressure.is_disk_pressure());
        assert_eq!(pressure.class(), "retryable");
        assert_eq!(pressure.backoff_seconds(), DISK_PRESSURE_BACKOFF_SECONDS);
        assert_eq!(pressure.backoff_seconds(), 300);

        let transient = ProcessError::retryable("network");
        assert!(transient.is_retryable());
        assert!(!transient.is_disk_pressure());
        assert_eq!(transient.backoff_seconds(), 60);

        let permanent = ProcessError::permanent("bad input");
        assert!(!permanent.is_retryable());
        assert_eq!(permanent.backoff_seconds(), 0);

        assert!(message_is_disk_full(
            "No space left on device (os error 28)"
        ));
        assert!(message_is_disk_full("failed: disk full"));
        assert!(!message_is_disk_full("invalid data"));
        let no_space = std::io::Error::from_raw_os_error(28);
        assert!(io_error_is_disk_full(&no_space));
    }

    #[test]
    fn secret_file_variables_resolve_and_direct_env_wins() {
        let root = unique_test_root("dantalian-secret-file-test");
        let token_path = root.join("processor-token");
        fs::write(&token_path, b"  file-token-value\n").unwrap();
        let secret_path = root.join("wasabi-secret");
        fs::write(&secret_path, b"file-wasabi-secret\n").unwrap();

        let mut map = base_map();
        map.remove("DANTALIAN_API_TOKEN");
        map.insert(
            "DANTALIAN_PROCESSOR_TOKEN_FILE".to_string(),
            token_path.to_string_lossy().to_string(),
        );
        let config = config_from(&map).expect("processor token from file");
        assert_eq!(config.api_token, "file-token-value");
        assert_eq!(config.route, RouteKind::InternalPool);

        map.insert(
            "DANTALIAN_PROCESSOR_TOKEN".to_string(),
            "direct-token-value".to_string(),
        );
        let direct = config_from(&map).expect("direct token wins over file");
        assert_eq!(direct.api_token, "direct-token-value");

        let mut wasabi = base_map();
        wasabi.remove("WASABI_SECRET_ACCESS_KEY");
        wasabi.insert(
            "WASABI_SECRET_ACCESS_KEY_FILE".to_string(),
            secret_path.to_string_lossy().to_string(),
        );
        let config = config_from(&wasabi).expect("wasabi secret from file");
        assert_eq!(config.s3_secret_key, "file-wasabi-secret");

        let mut missing = base_map();
        missing.remove("WASABI_SECRET_ACCESS_KEY");
        missing.insert(
            "WASABI_SECRET_ACCESS_KEY_FILE".to_string(),
            root.join("does-not-exist").to_string_lossy().to_string(),
        );
        assert!(config_from(&missing).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn capacity_and_workspace_root_configuration_is_validated() {
        let mut map = base_map();
        map.insert(
            "DANTALIAN_PROCESSOR_MAX_INPUT_BYTES".to_string(),
            "1000".to_string(),
        );
        map.insert(
            "DANTALIAN_PROCESSOR_MAX_TEMP_BYTES".to_string(),
            "999".to_string(),
        );
        assert!(
            config_from(&map).is_err(),
            "max temp must cover at least the max input"
        );

        let mut zero = base_map();
        zero.insert(
            "DANTALIAN_PROCESSOR_MAX_INPUT_BYTES".to_string(),
            "0".to_string(),
        );
        assert!(config_from(&zero).is_err());

        let mut root = base_map();
        root.insert(
            "DANTALIAN_PROCESSOR_TMP_DIR".to_string(),
            std::path::MAIN_SEPARATOR.to_string(),
        );
        assert!(config_from(&root).is_err(), "filesystem root is unsafe");
        assert!(validate_tmp_dir(Path::new("relative-work")).is_ok());
    }

    #[test]
    fn workspace_lock_protects_active_and_sweeps_crash_orphans() {
        let root = unique_test_root("dantalian-workspace-lock-test");
        let registry: ActiveWorkspaces = Arc::new(Mutex::new(HashSet::new()));
        let active_path = unique_workspace_dir(&root, "activejob", 1);
        fs::create_dir_all(&active_path).unwrap();
        let guard = WorkspaceGuard::acquire(active_path.clone(), registry.clone())
            .expect("workspace lock acquired");

        // Even with a zero stale TTL and a future evaluation time, a live lock
        // protects the workspace from another process's startup sweep.
        let removed = sweep_stale_workspaces(
            &root,
            Duration::from_secs(0),
            SystemTime::now() + Duration::from_secs(10),
            &HashSet::new(),
        );
        assert_eq!(removed, 0, "locked workspace must not be swept");
        assert!(active_path.exists());

        // Dropping the guard releases the lock and removes its own directory.
        drop(guard);
        assert!(!active_path.exists(), "normal cleanup removes workspace");

        // A fresh workspace whose owner crashed (marker exists, lock is no
        // longer held) is reclaimed on startup without waiting for the TTL.
        let orphan = unique_workspace_dir(&root, "crashedjob", 2);
        fs::create_dir_all(&orphan).unwrap();
        fs::write(orphan.join(WORKSPACE_LOCK_FILE), b"").unwrap();
        let removed = sweep_stale_workspaces(
            &root,
            Duration::from_secs(3600),
            SystemTime::now(),
            &HashSet::new(),
        );
        assert_eq!(removed, 1, "unlocked orphan workspace is swept");
        assert!(!orphan.exists());

        // A fresh workspace without a lock marker (legacy/unknown) is kept
        // until the stale TTL; unrelated directories/files are never touched.
        let legacy_fresh = root.join("dantalian-audio-legacy");
        let unrelated = root.join("user-media");
        fs::create_dir_all(&legacy_fresh).unwrap();
        fs::create_dir_all(&unrelated).unwrap();
        fs::write(unrelated.join("photo.jpg"), b"keep").unwrap();
        let removed = sweep_stale_workspaces(
            &root,
            Duration::from_secs(3600),
            SystemTime::now(),
            &HashSet::new(),
        );
        assert_eq!(removed, 0);
        assert!(legacy_fresh.exists());
        assert!(unrelated.join("photo.jpg").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sd_notify_abstract_socket_prefix_is_converted() {
        let converted = sd_notify_socket_path("@dantalian/notify");
        assert!(converted.starts_with('\0'));
        assert!(converted.ends_with("dantalian/notify"));
        assert_eq!(
            sd_notify_socket_path("/run/notify.sock"),
            "/run/notify.sock"
        );
    }
}
