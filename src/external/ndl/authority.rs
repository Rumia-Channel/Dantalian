use super::access;
use super::error::NdlError;
use super::request;
use crate::db::NewAuthor;
use crate::ndl_authority::{
    AUTHORITY_BATCH_SIZE, AUTHORITY_ENDPOINT, build_authority_query, parse_authority_results,
};
use reqwest::Client;
use tracing::warn;

pub(crate) async fn enrich(client: &Client, authors: &mut [NewAuthor]) {
    let missing: Vec<usize> = authors
        .iter()
        .enumerate()
        .filter(|(_, author)| author.ndl_id.is_none() && !author.name.trim().is_empty())
        .map(|(index, _)| index)
        .collect();
    for batch in missing.chunks(AUTHORITY_BATCH_SIZE) {
        let query = {
            let names: Vec<&str> = batch
                .iter()
                .map(|&index| authors[index].name.as_str())
                .collect();
            build_authority_query(&names)
        };
        match lookup(client, &query, batch.len()).await {
            Ok(ids) => {
                for (&index, id) in batch.iter().zip(ids) {
                    authors[index].ndl_id = id;
                }
            }
            Err(error) => {
                warn!(
                    upstream = "ndl",
                    operation = "authorities",
                    author_count = batch.len(),
                    failure_cause = error.failure_cause(),
                    upstream_status = ?error.upstream_status(),
                    retry_after_seconds = ?error.retry_after_seconds(),
                    cooldown_seconds = ?error.cooldown_seconds(),
                    "NDL authority lookup failed: {error}"
                );
                // A 429 or active cooldown applies to the entire NDL service;
                // do not keep sending subsequent author batches.
                if error.is_rate_limited() {
                    break;
                }
            }
        }
    }
}

pub(super) async fn lookup(
    client: &Client,
    query: &str,
    author_count: usize,
) -> Result<Vec<Option<String>>, NdlError> {
    let detail = format!("authors:{author_count}");
    let builder = client
        .post(AUTHORITY_ENDPOINT)
        .header("Accept", "application/sparql-results+json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header(
            "User-Agent",
            concat!(
                "Dantalian/",
                env!("CARGO_PKG_VERSION"),
                " (+https://github.com/Rumia-Channel/Dantalian)"
            ),
        )
        .timeout(access::REQUEST_TIMEOUT)
        .body(format!("query={}&format=json", urlencoding::encode(query)));
    let response = request::send(builder, "authorities", &detail).await?;
    let json = match std::str::from_utf8(&response.bytes) {
        Ok(json) => json,
        Err(error) => {
            let message = format!("NDL authority JSON decode failed: {error}");
            request::log_invalid_response(
                "authorities",
                &detail,
                &response,
                "invalid_utf8",
                &message,
            );
            return Err(NdlError::InvalidResponse(message));
        }
    };
    let ids = match parse_authority_results(json, author_count) {
        Ok(ids) => ids,
        Err(message) => {
            request::log_invalid_response(
                "authorities",
                &detail,
                &response,
                "response_parse_error",
                &message,
            );
            return Err(NdlError::InvalidResponse(message));
        }
    };
    request::log_success("authorities", &detail, &response);
    Ok(ids)
}
