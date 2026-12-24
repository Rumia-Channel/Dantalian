use std::fmt;

/// Typed failure for an ISBN lookup across NDL and the Open Library fallback.
///
/// The variants keep three situations that used to collapse into one string
/// distinguishable end to end:
/// - an HTTP status actually returned by the upstream service
///   (`UpstreamStatus` / upstream `RateLimited`),
/// - a locally generated shared-cooldown rejection (`RateLimited` with
///   `from_cooldown`), and
/// - failures inside the Worker coordinator itself (`Timeout`, `Transport`,
///   `InvalidResponse`), which must never look like an upstream HTTP status.
#[derive(Debug)]
pub(crate) enum LookupError {
    /// The upstream service answered with a non-2xx, non-429 status.
    /// `Retry-After` is kept when the upstream supplied one (for example 503).
    UpstreamStatus {
        provider: &'static str,
        status: u16,
        retry_after_seconds: Option<u64>,
    },
    /// HTTP 429. `from_cooldown` separates a locally generated shared-cooldown
    /// rejection from a 429 actually returned by the upstream service.
    RateLimited {
        provider: &'static str,
        from_cooldown: bool,
        retry_after_seconds: Option<u64>,
    },
    /// The Worker coordinator gave up waiting for the upstream response.
    Timeout {
        provider: &'static str,
        timeout_seconds: u64,
    },
    /// The coordinator could not complete the upstream request at all
    /// (network error, unreachable Durable Object, ...).
    Transport {
        provider: &'static str,
        detail: String,
    },
    /// An upstream (or coordinator) response body could not be used, for
    /// example malformed XML/JSON or an oversized body.
    InvalidResponse {
        provider: &'static str,
        detail: String,
    },
    /// A preformatted message from a lookup path that does not use the
    /// coordinator (currently only the ISDN lookup).
    Generic { message: String },
    /// Both NDL and the Open Library fallback failed; the displayed message
    /// and the mapped HTTP status come from the NDL failure.
    Combined {
        ndl: Box<LookupError>,
        ol: Box<LookupError>,
    },
}

impl LookupError {
    /// Final API status for this failure: 502 for upstream/transport/parse
    /// failures, 503 for rate limiting (upstream or shared cooldown), and
    /// 504 for coordinator timeouts.
    pub(crate) fn http_status(&self) -> u16 {
        match self {
            Self::UpstreamStatus { .. }
            | Self::Transport { .. }
            | Self::InvalidResponse { .. }
            | Self::Generic { .. } => 502,
            Self::RateLimited { .. } => 503,
            Self::Timeout { .. } => 504,
            Self::Combined { ndl, .. } => ndl.http_status(),
        }
    }

    /// Seconds the client should wait before retrying, when known.
    pub(crate) fn retry_after_seconds(&self) -> Option<u64> {
        match self {
            Self::RateLimited {
                retry_after_seconds,
                ..
            }
            | Self::UpstreamStatus {
                retry_after_seconds,
                ..
            } => *retry_after_seconds,
            Self::Combined { ndl, ol } => ndl
                .retry_after_seconds()
                .or_else(|| ol.retry_after_seconds()),
            _ => None,
        }
    }

    /// True when upstream rate limiting (or an active shared cooldown) caused
    /// this failure. Callers must not spend another upstream request on an
    /// alternate ISBN or on further authority batches in that case.
    pub(crate) fn is_rate_limited(&self) -> bool {
        match self {
            Self::RateLimited { .. } => true,
            Self::Combined { ndl, .. } => ndl.is_rate_limited(),
            _ => false,
        }
    }

    /// Stable machine-readable cause used in structured logs.
    pub(crate) fn failure_cause(&self) -> &'static str {
        match self {
            Self::UpstreamStatus { .. } => "upstream_status",
            Self::RateLimited {
                from_cooldown: true,
                ..
            } => "cooldown",
            Self::RateLimited {
                from_cooldown: false,
                ..
            } => "rate_limited",
            Self::Timeout { .. } => "timeout",
            Self::Transport { .. } => "transport",
            Self::InvalidResponse { .. } => "invalid_response",
            Self::Generic { .. } => "error",
            Self::Combined { ndl, .. } => ndl.failure_cause(),
        }
    }
}

impl fmt::Display for LookupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UpstreamStatus {
                provider,
                status,
                retry_after_seconds,
            } => {
                write!(f, "{provider} upstream returned HTTP {status}")?;
                if let Some(seconds) = retry_after_seconds {
                    write!(f, " (Retry-After: {seconds} seconds)")?;
                }
                Ok(())
            }
            Self::RateLimited {
                provider,
                from_cooldown: false,
                ..
            } => {
                write!(f, "{provider} upstream returned HTTP 429")
            }
            Self::RateLimited {
                provider,
                from_cooldown: true,
                retry_after_seconds,
            } => match retry_after_seconds {
                Some(seconds) => write!(
                    f,
                    "{provider} request blocked by shared cooldown; retry after {seconds} seconds"
                ),
                None => write!(f, "{provider} request blocked by shared cooldown"),
            },
            Self::Timeout {
                provider,
                timeout_seconds,
            } => write!(
                f,
                "{provider} request timed out after {timeout_seconds} seconds (Worker coordinator)"
            ),
            Self::Transport { provider, detail } => write!(
                f,
                "{provider} request failed in Worker coordinator: {detail}"
            ),
            Self::InvalidResponse { provider, detail } => {
                write!(f, "{provider} response could not be parsed: {detail}")
            }
            Self::Generic { message } => write!(f, "{message}"),
            Self::Combined { ndl, ol } => {
                write!(f, "{ndl}; Open Library fallback failed: {ol}")
            }
        }
    }
}

impl std::error::Error for LookupError {}

/// Current time in milliseconds since the Unix epoch (Worker `Date`).
pub(crate) fn now_ms() -> u64 {
    worker::Date::now().as_millis()
}

/// Convert a raw `Retry-After` header value (delta-seconds or HTTP-date) to
/// seconds to wait, using the shared NDL parser.
pub(crate) fn retry_after_header_seconds(raw: &str) -> Option<u64> {
    dantalian::ndl_rate_limit::parse_retry_after(raw)
        .map(|value| value.delay_seconds(now_ms() / 1000))
}

/// Fields of one structured Worker log line. Every upstream/cooldown/parse
/// outcome is emitted as a single-line JSON object with these keys so log
/// pipelines can filter on `event`, `outcome`, and `failure_cause` instead
/// of parsing prose.
pub(crate) struct UpstreamLog<'a> {
    pub event: &'a str,
    pub provider: &'a str,
    pub operation: &'a str,
    pub upstream_status: Option<u16>,
    pub duration_ms: u64,
    pub outcome: &'a str,
    pub failure_cause: Option<&'a str>,
    pub retry_after_seconds: Option<u64>,
    pub cooldown_seconds: Option<u64>,
    pub backoff_seconds: Option<u64>,
    pub consecutive_rate_limits: Option<u32>,
    pub detail: &'a str,
    pub warn: bool,
}

pub(crate) fn log_upstream(fields: UpstreamLog<'_>) {
    let line = serde_json::json!({
        "event": fields.event,
        "provider": fields.provider,
        "upstream": fields.provider,
        "operation": fields.operation,
        "upstream_status": fields.upstream_status,
        "duration_ms": fields.duration_ms,
        "outcome": fields.outcome,
        "failure_cause": fields.failure_cause,
        "retry_after_seconds": fields.retry_after_seconds,
        "cooldown_seconds": fields.cooldown_seconds,
        "backoff_seconds": fields.backoff_seconds,
        "consecutive_rate_limits": fields.consecutive_rate_limits,
        "detail": fields.detail,
    })
    .to_string();
    if fields.warn {
        worker::console_warn!("{}", line);
    } else {
        worker::console_log!("{}", line);
    }
}
