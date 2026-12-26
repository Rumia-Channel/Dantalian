use super::lookup_error::{LookupError, UpstreamLog, log_upstream, now_ms};
use super::{NdlBook, ndl_sru};
use crate::ndl_coordinator;
use dantalian::ndl_authority::{AUTHORITY_BATCH_SIZE, parse_authority_results};
use serde::Serialize;
use worker::Env;

pub(crate) async fn lookup_isbn(
    env: &Env,
    variants: &[String],
) -> std::result::Result<Option<NdlBook>, LookupError> {
    let mut failure = None;
    for variant in variants {
        match lookup_variant(env, variant).await {
            Ok(Some(mut book)) => {
                enrich_authors(env, &mut book).await;
                return Ok(Some(book));
            }
            Ok(None) => {}
            Err(error) => {
                // Upstream 429 or an active shared cooldown: another ISBN
                // variant would only collect another rejection, so stop
                // here instead of spending a second SRU request. Other
                // failures still fall through to the alternate ISBN.
                if error.is_rate_limited() {
                    return Err(error);
                }
                failure = Some(error);
            }
        }
    }
    match failure {
        Some(error) => Err(error),
        None => Ok(None),
    }
}

async fn lookup_variant(
    env: &Env,
    isbn: &str,
) -> std::result::Result<Option<NdlBook>, LookupError> {
    #[derive(Serialize)]
    struct IsbnRequest<'a> {
        isbn: &'a str,
    }
    let body = serde_json::to_string(&IsbnRequest { isbn }).map_err(|error| {
        LookupError::InvalidResponse {
            provider: "NDL",
            detail: error.to_string(),
        }
    })?;
    let xml = ndl_coordinator::request(env, "/sru", body, "NDL").await?;
    let started_ms = now_ms();
    ndl_sru::parse_sru(&xml).map_err(|detail| {
        log_upstream(UpstreamLog {
            event: "ndl_response_parse_failed",
            provider: "NDL",
            operation: "sru",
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
            provider: "NDL",
            detail,
        }
    })
}

async fn enrich_authors(env: &Env, book: &mut NdlBook) {
    let missing: Vec<usize> = book
        .authors
        .iter()
        .enumerate()
        .filter(|(_, author)| author.ndl_id.is_none() && !author.name.trim().is_empty())
        .map(|(index, _)| index)
        .collect();
    for batch in missing.chunks(AUTHORITY_BATCH_SIZE) {
        #[derive(Serialize)]
        struct NamesRequest<'a> {
            names: Vec<&'a str>,
        }
        let result = async {
            let body = serde_json::to_string(&NamesRequest {
                names: batch
                    .iter()
                    .map(|&index| book.authors[index].name.as_str())
                    .collect(),
            })
            .map_err(|error| LookupError::InvalidResponse {
                provider: "NDL",
                detail: error.to_string(),
            })?;
            let json = ndl_coordinator::request(env, "/authorities", body, "NDL").await?;
            let started_ms = now_ms();
            parse_authority_results(&json, batch.len()).map_err(|detail| {
                log_upstream(UpstreamLog {
                    event: "ndl_response_parse_failed",
                    provider: "NDL",
                    operation: "authorities",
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
                    provider: "NDL",
                    detail,
                }
            })
        }
        .await;
        match result {
            Ok(ids) => {
                for (&index, id) in batch.iter().zip(ids) {
                    book.authors[index].ndl_id = id;
                }
            }
            Err(error) => {
                log_upstream(UpstreamLog {
                    event: "ndl_authority_lookup_failed",
                    provider: "NDL",
                    operation: "authorities",
                    upstream_status: None,
                    duration_ms: 0,
                    outcome: "authority_lookup_failed",
                    failure_cause: Some(error.failure_cause()),
                    retry_after_seconds: error.retry_after_seconds(),
                    cooldown_seconds: error.retry_after_seconds(),
                    backoff_seconds: None,
                    consecutive_rate_limits: None,
                    detail: &error.to_string(),
                    warn: true,
                });
                // A rate-limited/cooldown authority response must not burn
                // the remaining batches; the book itself still registers
                // without the unresolved authority IDs.
                if error.is_rate_limited() {
                    break;
                }
            }
        }
    }
}
