use super::error::{NdlError, RateLimitSource};
use crate::ndl_rate_limit::{NdlCooldown, RateLimitDecision};
use fs2::FileExt;
use std::fs::{File, OpenOptions};
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, MutexGuard};
use tokio::time::{Duration, sleep};

const REQUEST_TIMEOUT_SECONDS: u64 = 30;
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(REQUEST_TIMEOUT_SECONDS);
const REQUEST_INTERVAL: Duration = Duration::from_secs(2);
static GATE: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static LOCK_PATH: LazyLock<PathBuf> =
    LazyLock::new(|| std::env::temp_dir().join("dantalian-ndl-request.lock"));
static COOLDOWN: LazyLock<std::sync::Mutex<NdlCooldown>> =
    LazyLock::new(|| std::sync::Mutex::new(NdlCooldown::default()));

pub(crate) struct RequestGuard {
    _file: File,
    _process_guard: MutexGuard<'static, ()>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn with_cooldown<R>(update: impl FnOnce(&mut NdlCooldown) -> R) -> R {
    let mut state = COOLDOWN
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    update(&mut state)
}

/// Fail immediately while the process-wide NDL cooldown from a prior 429 is
/// still active. Open Library never calls this and remains available.
pub(crate) fn cooldown_error() -> Option<NdlError> {
    with_cooldown(|state| {
        let remaining_ms = state.remaining_ms(now_ms());
        if remaining_ms == 0 {
            return None;
        }
        let seconds = remaining_ms.div_ceil(1000);
        Some(NdlError::RateLimited {
            source: RateLimitSource::Cooldown,
            retry_after_seconds: Some(seconds),
            cooldown_seconds: seconds,
        })
    })
}

pub(crate) fn record_rate_limited(retry_after_seconds: Option<u64>) -> RateLimitDecision {
    let now_ms = now_ms();
    with_cooldown(|state| state.record_rate_limited(now_ms, retry_after_seconds))
}

pub(crate) fn record_success() {
    with_cooldown(|state| {
        state.record_success();
    });
}

async fn lock_file() -> Result<File, String> {
    tokio::task::spawn_blocking(|| {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&*LOCK_PATH)?;
        FileExt::lock_exclusive(&file)?;
        Ok::<_, std::io::Error>(file)
    })
    .await
    .map_err(|error| format!("Catalog request lock task failed: {error}"))?
    .map_err(|error| format!("Catalog request lock failed: {error}"))
}

/// Shared pacing gate for NDL and Open Library. Callers that send an NDL
/// request must use `acquire_ndl` so the shared cooldown is enforced too.
pub(crate) async fn acquire() -> Result<RequestGuard, String> {
    let process_guard = GATE.lock().await;
    let file = lock_file().await?;
    let guard = RequestGuard {
        _file: file,
        _process_guard: process_guard,
    };
    // File close releases the OS lock on success, error, and future cancellation.
    // Waiting while holding both locks also provides a gap after a prior process exits.
    sleep(REQUEST_INTERVAL).await;
    Ok(guard)
}

/// Acquire the NDL pacing gate only when no 429 cooldown is active. The second
/// check after waiting on GATE closes the race where a queued request arrives
/// while the previous NDL request is still receiving its 429 response.
pub(crate) async fn acquire_ndl() -> Result<RequestGuard, NdlError> {
    if let Some(error) = cooldown_error() {
        return Err(error);
    }
    let process_guard = GATE.lock().await;
    if let Some(error) = cooldown_error() {
        return Err(error);
    }
    let file = lock_file().await.map_err(NdlError::Local)?;
    let guard = RequestGuard {
        _file: file,
        _process_guard: process_guard,
    };
    sleep(REQUEST_INTERVAL).await;
    Ok(guard)
}
