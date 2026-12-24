use serde::{Deserialize, Serialize};

/// NDL rate-limit backoff schedule applied to consecutive HTTP 429 responses.
/// The last value repeats until an NDL request succeeds again.
pub const NDL_BACKOFF_SECONDS: [u64; 4] = [10, 20, 40, 80];
/// Upper bound for an upstream `Retry-After` value. NDL headers are honoured
/// verbatim below this limit; an absurd or malformed far-future value cannot
/// pin the shared cooldown indefinitely (and persist such state to storage).
pub const NDL_MAX_RETRY_AFTER_SECONDS: u64 = 24 * 60 * 60;

/// Parsed `Retry-After` header value (RFC 9110 section 10.2.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetryAfter {
    /// Delay-seconds form.
    DeltaSeconds(u64),
    /// HTTP-date form converted to Unix epoch seconds.
    HttpDate(u64),
}

impl RetryAfter {
    /// Seconds to wait from `now_unix_seconds`. Past HTTP-dates yield zero.
    pub fn delay_seconds(self, now_unix_seconds: u64) -> u64 {
        match self {
            Self::DeltaSeconds(seconds) => seconds,
            Self::HttpDate(timestamp) => timestamp.saturating_sub(now_unix_seconds),
        }
    }
}

/// Parse an HTTP `Retry-After` value. Invalid values are ignored by callers
/// so the local backoff schedule still protects the upstream service.
pub fn parse_retry_after(raw: &str) -> Option<RetryAfter> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    if value.bytes().all(|byte| byte.is_ascii_digit()) {
        return value.parse::<u64>().ok().map(RetryAfter::DeltaSeconds);
    }
    parse_http_date(value).map(RetryAfter::HttpDate)
}

fn parse_http_date(value: &str) -> Option<u64> {
    use chrono::NaiveDateTime;

    let mut normalized = value.to_string();
    if let Ok(date) = NaiveDateTime::parse_from_str(&normalized, "%a, %d %b %Y %H:%M:%S GMT") {
        return Some(date.and_utc().timestamp().max(0) as u64);
    }
    if let Ok(date) = NaiveDateTime::parse_from_str(&normalized, "%A, %d-%b-%y %H:%M:%S GMT") {
        return Some(date.and_utc().timestamp().max(0) as u64);
    }
    // asctime() pads single-digit days with a space: "Sun Nov  6 08:49:37 1994".
    while normalized.contains("  ") {
        normalized = normalized.replace("  ", " ");
    }
    if let Ok(date) = NaiveDateTime::parse_from_str(normalized.trim(), "%a %b %e %H:%M:%S %Y") {
        return Some(date.and_utc().timestamp().max(0) as u64);
    }
    None
}

/// Shared cooldown state for NDL requests. Native keeps one process-wide
/// instance; the Worker stores it in the `NdlCoordinator` Durable Object so
/// every API isolate observes the same cooldown.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct NdlCooldown {
    consecutive_rate_limits: u32,
    blocked_until_ms: u64,
    last_retry_after_seconds: Option<u64>,
}

/// Result of recording one upstream HTTP 429 response.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct RateLimitDecision {
    pub backoff_seconds: u64,
    pub retry_after_seconds: Option<u64>,
    pub cooldown_seconds: u64,
    pub consecutive_rate_limits: u32,
    pub blocked_until_ms: u64,
}

impl NdlCooldown {
    pub fn remaining_ms(&self, now_ms: u64) -> u64 {
        self.blocked_until_ms.saturating_sub(now_ms)
    }

    /// Whole seconds to advertise in `Retry-After`; zero when not cooling down.
    pub fn remaining_seconds(&self, now_ms: u64) -> u64 {
        self.remaining_ms(now_ms).div_ceil(1000)
    }

    pub fn is_cooling_down(&self, now_ms: u64) -> bool {
        self.remaining_ms(now_ms) > 0
    }

    pub fn consecutive_rate_limits(&self) -> u32 {
        self.consecutive_rate_limits
    }

    pub fn last_retry_after_seconds(&self) -> Option<u64> {
        self.last_retry_after_seconds
    }

    /// Record an upstream HTTP 429 at `now_ms`.
    ///
    /// Consecutive rate limits advance through 10, 20, 40, and 80 seconds.
    /// An upstream `Retry-After` (already converted to seconds) is preserved
    /// and never shortened: the effective cooldown is the larger of the two,
    /// bounded only by [`NDL_MAX_RETRY_AFTER_SECONDS`] to avoid a permanent
    /// self-inflicted cooldown from a far-future value.
    pub fn record_rate_limited(
        &mut self,
        now_ms: u64,
        retry_after_seconds: Option<u64>,
    ) -> RateLimitDecision {
        let retry_after_seconds =
            retry_after_seconds.map(|seconds| seconds.min(NDL_MAX_RETRY_AFTER_SECONDS));
        self.consecutive_rate_limits = self.consecutive_rate_limits.saturating_add(1);
        let index = (self.consecutive_rate_limits.saturating_sub(1) as usize)
            .min(NDL_BACKOFF_SECONDS.len() - 1);
        let backoff_seconds = NDL_BACKOFF_SECONDS[index];
        let cooldown_seconds = backoff_seconds.max(retry_after_seconds.unwrap_or(0));
        let blocked_until_ms = now_ms.saturating_add(cooldown_seconds.saturating_mul(1000));
        self.blocked_until_ms = self.blocked_until_ms.max(blocked_until_ms);
        self.last_retry_after_seconds = retry_after_seconds;
        RateLimitDecision {
            backoff_seconds,
            retry_after_seconds,
            cooldown_seconds,
            consecutive_rate_limits: self.consecutive_rate_limits,
            blocked_until_ms: self.blocked_until_ms,
        }
    }

    /// A completed 2xx NDL response clears both the cooldown and the
    /// consecutive-429 escalation. Returns whether persisted state changed.
    pub fn record_success(&mut self) -> bool {
        let changed = self.consecutive_rate_limits != 0
            || self.blocked_until_ms != 0
            || self.last_retry_after_seconds.is_some();
        self.consecutive_rate_limits = 0;
        self.blocked_until_ms = 0;
        self.last_retry_after_seconds = None;
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::{NDL_BACKOFF_SECONDS, NdlCooldown, RetryAfter, parse_retry_after};

    #[test]
    fn parses_delta_seconds_and_rejects_invalid_values() {
        assert_eq!(
            parse_retry_after("120"),
            Some(RetryAfter::DeltaSeconds(120))
        );
        assert_eq!(parse_retry_after(" 0 "), Some(RetryAfter::DeltaSeconds(0)));
        assert_eq!(parse_retry_after("12.5"), None);
        assert_eq!(parse_retry_after("-1"), None);
        assert_eq!(parse_retry_after(""), None);
        assert_eq!(parse_retry_after("later"), None);
    }

    #[test]
    fn parses_http_dates_into_delays() {
        // Sun, 06 Nov 1994 08:49:37 GMT == 784111777
        let expected = 784111777;
        assert_eq!(
            parse_retry_after("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(RetryAfter::HttpDate(expected))
        );
        assert_eq!(
            parse_retry_after("Sunday, 06-Nov-94 08:49:37 GMT"),
            Some(RetryAfter::HttpDate(expected))
        );
        assert_eq!(
            parse_retry_after("Sun Nov  6 08:49:37 1994"),
            Some(RetryAfter::HttpDate(expected))
        );
        assert_eq!(
            parse_retry_after("Sun, 06 Nov 1994 08:49:37 GMT")
                .unwrap()
                .delay_seconds(expected),
            0
        );
        assert_eq!(
            parse_retry_after("Sun, 06 Nov 1994 08:50:07 GMT")
                .unwrap()
                .delay_seconds(expected),
            30
        );
        assert_eq!(parse_retry_after("not a date"), None);
    }

    #[test]
    fn consecutive_429s_back_off_from_10_to_80_seconds_and_repeat_80() {
        assert_eq!(NDL_BACKOFF_SECONDS, [10, 20, 40, 80]);
        let mut cooldown = NdlCooldown::default();
        let mut now_ms = 1_000_000;
        let expected = [10, 20, 40, 80, 80];
        for (index, seconds) in expected.into_iter().enumerate() {
            let decision = cooldown.record_rate_limited(now_ms, None);
            assert_eq!(decision.backoff_seconds, seconds, "attempt {}", index + 1);
            assert_eq!(decision.cooldown_seconds, seconds);
            assert_eq!(decision.consecutive_rate_limits as usize, index + 1);
            assert_eq!(decision.blocked_until_ms, now_ms + seconds * 1000);
            assert!(cooldown.is_cooling_down(now_ms));
            assert_eq!(cooldown.remaining_seconds(now_ms), seconds);
            now_ms = decision.blocked_until_ms;
            assert!(!cooldown.is_cooling_down(now_ms));
        }
    }

    #[test]
    fn retry_after_is_preserved_and_never_shorter_than_backoff() {
        let mut cooldown = NdlCooldown::default();
        let decision = cooldown.record_rate_limited(10_000, Some(45));
        assert_eq!(decision.backoff_seconds, 10);
        assert_eq!(decision.retry_after_seconds, Some(45));
        assert_eq!(decision.cooldown_seconds, 45);
        assert_eq!(cooldown.remaining_seconds(10_000), 45);
        assert_eq!(cooldown.last_retry_after_seconds(), Some(45));

        let mut short = NdlCooldown::default();
        let decision = short.record_rate_limited(10_000, Some(3));
        assert_eq!(decision.retry_after_seconds, Some(3));
        assert_eq!(decision.cooldown_seconds, 10);
        assert_eq!(short.remaining_seconds(10_000), 10);
    }

    #[test]
    fn caps_absurd_retry_after_to_keep_cooldown_recoverable() {
        let mut cooldown = NdlCooldown::default();
        let decision = cooldown.record_rate_limited(1_000, Some(u64::MAX));
        assert_eq!(decision.retry_after_seconds, Some(86_400));
        assert_eq!(decision.cooldown_seconds, 86_400);
        assert_eq!(decision.blocked_until_ms, 1_000 + 86_400_000);
        assert_eq!(cooldown.remaining_seconds(1_000), 86_400);
    }

    #[test]
    fn success_resets_consecutive_escalation_and_cooldown() {
        let mut cooldown = NdlCooldown::default();
        assert_eq!(cooldown.record_rate_limited(0, None).backoff_seconds, 10);
        assert_eq!(
            cooldown.record_rate_limited(10_000, None).backoff_seconds,
            20
        );
        assert_eq!(cooldown.remaining_seconds(25_000), 5);
        assert!(cooldown.record_success());
        assert!(!cooldown.is_cooling_down(25_000));
        assert_eq!(cooldown.consecutive_rate_limits(), 0);
        assert_eq!(cooldown.last_retry_after_seconds(), None);
        assert!(!cooldown.record_success());
        assert_eq!(
            cooldown.record_rate_limited(25_000, None).backoff_seconds,
            10
        );
    }

    #[test]
    fn cooldown_state_survives_serialization() {
        let mut cooldown = NdlCooldown::default();
        cooldown.record_rate_limited(5_000, Some(42));
        let json = serde_json::to_string(&cooldown).unwrap();
        let restored: NdlCooldown = serde_json::from_str(&json).unwrap();
        assert_eq!(restored, cooldown);
        assert_eq!(restored.remaining_seconds(6_000), 41);
        assert_eq!(restored.consecutive_rate_limits(), 1);
        assert_eq!(restored.last_retry_after_seconds(), Some(42));
    }
}
