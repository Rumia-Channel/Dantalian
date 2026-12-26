use super::lookup_error::{LookupError, UpstreamLog, log_upstream, now_ms};
use super::{NdlAuthor, NdlBook};
use crate::ndl_coordinator;
use dantalian::open_library::parse_search_results;
use serde::Serialize;
use worker::Env;

pub(super) async fn lookup_isbn(
    env: &Env,
    variants: &[String],
) -> std::result::Result<Option<NdlBook>, LookupError> {
    #[derive(Serialize)]
    struct Input<'a> {
        isbns: &'a [String],
    }
    let body = serde_json::to_string(&Input { isbns: variants }).map_err(|error| {
        LookupError::InvalidResponse {
            provider: "Open Library",
            detail: error.to_string(),
        }
    })?;
    let json = ndl_coordinator::request(env, "/open-library", body, "Open Library").await?;
    let started_ms = now_ms();
    let parsed = parse_search_results(json.as_bytes(), variants).map_err(|detail| {
        log_upstream(UpstreamLog {
            event: "open_library_response_parse_failed",
            provider: "Open Library",
            operation: "open-library",
            upstream_status: None,
            duration_ms: now_ms().saturating_sub(started_ms),
            outcome: "invalid_response",
            failure_cause: Some("invalid_response"),
            retry_after_seconds: None,
            cooldown_seconds: None,
            backoff_seconds: None,
            consecutive_rate_limits: None,
            detail: &detail,
            warn: true,
        });
        LookupError::InvalidResponse {
            provider: "Open Library",
            detail,
        }
    })?;
    Ok(parsed.map(|book| NdlBook {
        title: book.title,
        publisher: book.publisher,
        publish_date: book.publish_date,
        authors: book
            .authors
            .into_iter()
            .map(|name| NdlAuthor {
                name,
                ndl_id: None,
                transcription: None,
            })
            .collect(),
        ..NdlBook::default()
    }))
}
