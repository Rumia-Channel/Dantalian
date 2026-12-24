use std::fmt;

/// Which side of the rate-limit policy produced an NDL rate-limit error.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RateLimitSource {
    /// NDL itself answered with HTTP 429.
    Upstream,
    /// A previous 429 is still cooling down; no request was sent.
    Cooldown,
}

/// Typed NDL failure used by both the SRU and authority clients. Keeping the
/// upstream status, Retry-After, and local timeout separate prevents an
/// internal timeout from being reported as an upstream HTTP 502.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NdlError {
    UpstreamStatus {
        status: u16,
        retry_after_seconds: Option<u64>,
    },
    RateLimited {
        source: RateLimitSource,
        retry_after_seconds: Option<u64>,
        cooldown_seconds: u64,
    },
    Timeout {
        timeout_seconds: u64,
    },
    Transport(String),
    InvalidResponse(String),
    Local(String),
}

impl NdlError {
    /// Both an upstream 429 and an active shared cooldown must stop further
    /// NDL work (alternate ISBN, IPv4 retry, remaining authority batches).
    pub(crate) fn is_rate_limited(&self) -> bool {
        matches!(self, Self::RateLimited { .. })
    }

    pub(crate) fn failure_cause(&self) -> &'static str {
        match self {
            Self::UpstreamStatus { .. } => "upstream_http_status",
            Self::RateLimited {
                source: RateLimitSource::Upstream,
                ..
            } => "upstream_rate_limited",
            Self::RateLimited {
                source: RateLimitSource::Cooldown,
                ..
            } => "cooldown_active",
            Self::Timeout { .. } => "timeout",
            Self::Transport(_) => "network_error",
            Self::InvalidResponse(_) => "invalid_response",
            Self::Local(_) => "local_error",
        }
    }

    pub(crate) fn upstream_status(&self) -> Option<u16> {
        match self {
            Self::UpstreamStatus { status, .. } => Some(*status),
            Self::RateLimited {
                source: RateLimitSource::Upstream,
                ..
            } => Some(429),
            _ => None,
        }
    }

    pub(crate) fn retry_after_seconds(&self) -> Option<u64> {
        match self {
            Self::UpstreamStatus {
                retry_after_seconds,
                ..
            }
            | Self::RateLimited {
                retry_after_seconds,
                ..
            } => *retry_after_seconds,
            _ => None,
        }
    }

    pub(crate) fn cooldown_seconds(&self) -> Option<u64> {
        match self {
            Self::RateLimited {
                cooldown_seconds, ..
            } => Some(*cooldown_seconds),
            _ => None,
        }
    }
}

fn status_reason(status: u16) -> Option<&'static str> {
    match status {
        400 => Some("Bad Request"),
        401 => Some("Unauthorized"),
        403 => Some("Forbidden"),
        404 => Some("Not Found"),
        408 => Some("Request Timeout"),
        429 => Some("Too Many Requests"),
        500 => Some("Internal Server Error"),
        502 => Some("Bad Gateway"),
        503 => Some("Service Unavailable"),
        504 => Some("Gateway Timeout"),
        _ => None,
    }
}

fn write_status(
    formatter: &mut fmt::Formatter<'_>,
    status: u16,
    retry_after_seconds: Option<u64>,
) -> fmt::Result {
    write!(formatter, "HTTP {status}")?;
    if let Some(reason) = status_reason(status) {
        write!(formatter, " {reason}")?;
    }
    if let Some(seconds) = retry_after_seconds {
        write!(formatter, " (Retry-After: {seconds} seconds)")?;
    }
    Ok(())
}

impl fmt::Display for NdlError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UpstreamStatus {
                status,
                retry_after_seconds,
            } => {
                write!(formatter, "NDL upstream returned ")?;
                write_status(formatter, *status, *retry_after_seconds)
            }
            Self::RateLimited {
                source: RateLimitSource::Upstream,
                retry_after_seconds,
                cooldown_seconds,
            } => {
                formatter.write_str("NDL upstream rate limited (HTTP 429)")?;
                if let Some(seconds) = retry_after_seconds {
                    write!(formatter, "; Retry-After: {seconds} seconds")?;
                }
                write!(formatter, "; cooldown: {cooldown_seconds} seconds")
            }
            Self::RateLimited {
                source: RateLimitSource::Cooldown,
                cooldown_seconds,
                ..
            } => write!(
                formatter,
                "NDL shared cooldown active; retry after {cooldown_seconds} seconds (HTTP 429)"
            ),
            Self::Timeout { timeout_seconds } => {
                write!(
                    formatter,
                    "NDL request timed out after {timeout_seconds} seconds"
                )
            }
            Self::Transport(message) => write!(formatter, "NDL request failed: {message}"),
            Self::InvalidResponse(message) => write!(formatter, "NDL response error: {message}"),
            Self::Local(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for NdlError {}

#[cfg(test)]
mod tests {
    use super::{NdlError, RateLimitSource};

    #[test]
    fn upstream_502_and_local_timeout_have_distinct_messages() {
        let upstream = NdlError::UpstreamStatus {
            status: 502,
            retry_after_seconds: None,
        };
        let timeout = NdlError::Timeout {
            timeout_seconds: 30,
        };
        assert_eq!(
            upstream.to_string(),
            "NDL upstream returned HTTP 502 Bad Gateway"
        );
        assert_eq!(
            timeout.to_string(),
            "NDL request timed out after 30 seconds"
        );
        assert_ne!(upstream.to_string(), timeout.to_string());
        assert_ne!(upstream.failure_cause(), timeout.failure_cause());
        assert_eq!(upstream.upstream_status(), Some(502));
        assert_eq!(timeout.upstream_status(), None);
    }

    #[test]
    fn rate_limit_errors_keep_retry_after_and_cooldown() {
        let upstream = NdlError::RateLimited {
            source: RateLimitSource::Upstream,
            retry_after_seconds: Some(120),
            cooldown_seconds: 120,
        };
        assert_eq!(
            upstream.to_string(),
            "NDL upstream rate limited (HTTP 429); Retry-After: 120 seconds; cooldown: 120 seconds"
        );
        assert!(upstream.is_rate_limited());
        assert_eq!(upstream.upstream_status(), Some(429));
        assert_eq!(upstream.retry_after_seconds(), Some(120));
        assert_eq!(upstream.cooldown_seconds(), Some(120));

        let cooldown = NdlError::RateLimited {
            source: RateLimitSource::Cooldown,
            retry_after_seconds: Some(9),
            cooldown_seconds: 9,
        };
        assert_eq!(
            cooldown.to_string(),
            "NDL shared cooldown active; retry after 9 seconds (HTTP 429)"
        );
        assert!(cooldown.is_rate_limited());
        assert_eq!(cooldown.failure_cause(), "cooldown_active");
    }
}
