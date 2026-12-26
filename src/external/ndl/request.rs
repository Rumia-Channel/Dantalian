use super::access;
use super::error::{NdlError, RateLimitSource};
use crate::ndl_rate_limit::parse_retry_after;
use reqwest::{RequestBuilder, StatusCode};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tracing::{info, warn};

pub(super) struct NdlResponse {
    pub status: StatusCode,
    pub bytes: Vec<u8>,
    pub duration_ms: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn now_unix_seconds() -> u64 {
    now_ms() / 1000
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

fn transport_failure(error: reqwest::Error) -> NdlError {
    if error.is_timeout() {
        NdlError::Timeout {
            timeout_seconds: access::REQUEST_TIMEOUT.as_secs(),
        }
    } else {
        NdlError::Transport(error.to_string())
    }
}

fn log_failure(operation: &'static str, detail: &str, error: &NdlError, duration_ms: u64) {
    match (error.upstream_status(), error.cooldown_seconds()) {
        (Some(status), cooldown_seconds) => warn!(
            upstream = "ndl",
            operation,
            detail = %detail,
            upstream_status = status,
            duration_ms,
            outcome = if error.is_rate_limited() { "rate_limited" } else { "upstream_error" },
            failure_cause = error.failure_cause(),
            retry_after_seconds = ?error.retry_after_seconds(),
            cooldown_seconds = ?cooldown_seconds,
            "NDL upstream request failed: {error}"
        ),
        (None, Some(cooldown_seconds)) => warn!(
            upstream = "ndl",
            operation,
            detail = %detail,
            duration_ms,
            outcome = "cooldown_active",
            failure_cause = error.failure_cause(),
            retry_after_seconds = ?error.retry_after_seconds(),
            cooldown_seconds,
            "NDL request skipped during shared cooldown: {error}"
        ),
        (None, None) => warn!(
            upstream = "ndl",
            operation,
            detail = %detail,
            duration_ms,
            outcome = if matches!(error, NdlError::Timeout { .. }) { "timeout" } else { "network_error" },
            failure_cause = error.failure_cause(),
            "NDL upstream request failed: {error}"
        ),
    }
}

/// Send one paced NDL request, classify failures, update the shared cooldown,
/// and log structural fields for every outcome that does not reach parsing.
pub(super) async fn send(
    builder: RequestBuilder,
    operation: &'static str,
    detail: &str,
) -> Result<NdlResponse, NdlError> {
    let _guard = match access::acquire_ndl().await {
        Ok(guard) => guard,
        Err(error) => {
            log_failure(operation, detail, &error, 0);
            return Err(error);
        }
    };
    let started = Instant::now();
    let deadline = started + access::REQUEST_TIMEOUT;
    // Bound headers and body together under the same 30 second budget.
    let response = match tokio::time::timeout(access::REQUEST_TIMEOUT, builder.send()).await {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => {
            let error = transport_failure(error);
            log_failure(operation, detail, &error, elapsed_ms(started));
            return Err(error);
        }
        Err(_elapsed) => {
            let error = NdlError::Timeout {
                timeout_seconds: access::REQUEST_TIMEOUT.as_secs(),
            };
            log_failure(operation, detail, &error, elapsed_ms(started));
            return Err(error);
        }
    };
    let status = response.status();
    let retry_after_seconds = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_retry_after)
        .map(|value| value.delay_seconds(now_unix_seconds()));
    if status == StatusCode::TOO_MANY_REQUESTS {
        let decision = access::record_rate_limited(retry_after_seconds);
        let error = NdlError::RateLimited {
            source: RateLimitSource::Upstream,
            retry_after_seconds: decision.retry_after_seconds,
            cooldown_seconds: decision.cooldown_seconds,
        };
        let duration_ms = elapsed_ms(started);
        warn!(
            upstream = "ndl",
            operation,
            detail = %detail,
            upstream_status = status.as_u16(),
            duration_ms,
            outcome = "rate_limited",
            failure_cause = error.failure_cause(),
            retry_after_seconds = ?decision.retry_after_seconds,
            cooldown_seconds = decision.cooldown_seconds,
            backoff_seconds = decision.backoff_seconds,
            consecutive_rate_limits = decision.consecutive_rate_limits,
            "NDL upstream rate limited: {error}"
        );
        return Err(error);
    }
    if !status.is_success() {
        let error = NdlError::UpstreamStatus {
            status: status.as_u16(),
            retry_after_seconds,
        };
        let duration_ms = elapsed_ms(started);
        warn!(
            upstream = "ndl",
            operation,
            detail = %detail,
            upstream_status = status.as_u16(),
            duration_ms,
            outcome = "upstream_error",
            failure_cause = error.failure_cause(),
            retry_after_seconds = ?retry_after_seconds,
            "NDL upstream returned an error: {error}"
        );
        return Err(error);
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    let bytes = match tokio::time::timeout(remaining, response.bytes()).await {
        Ok(Ok(bytes)) => bytes.to_vec(),
        Ok(Err(error)) => {
            let error = transport_failure(error);
            log_failure(operation, detail, &error, elapsed_ms(started));
            return Err(error);
        }
        Err(_elapsed) => {
            let error = NdlError::Timeout {
                timeout_seconds: access::REQUEST_TIMEOUT.as_secs(),
            };
            log_failure(operation, detail, &error, elapsed_ms(started));
            return Err(error);
        }
    };
    let duration_ms = elapsed_ms(started);
    access::record_success();
    Ok(NdlResponse {
        status,
        bytes,
        duration_ms,
    })
}

pub(super) fn log_success(operation: &'static str, detail: &str, response: &NdlResponse) {
    info!(
        upstream = "ndl",
        operation,
        detail = %detail,
        upstream_status = response.status.as_u16(),
        duration_ms = response.duration_ms,
        outcome = "success",
        "NDL upstream request completed"
    );
}

pub(super) fn log_invalid_response(
    operation: &'static str,
    detail: &str,
    response: &NdlResponse,
    failure_cause: &'static str,
    message: &str,
) {
    warn!(
        upstream = "ndl",
        operation,
        detail = %detail,
        upstream_status = response.status.as_u16(),
        duration_ms = response.duration_ms,
        outcome = "invalid_response",
        failure_cause,
        error = %message,
        "NDL upstream response could not be used"
    );
}
