use super::book_metadata::BookMetadata;
use crate::ndl_search::{MAXIMUM_RECORDS, RECORD_SCHEMA, SRU_ENDPOINT, isbn_query};
pub(crate) use error::{NdlError, RateLimitSource};
use reqwest::Client;
use tracing::debug;

pub(crate) mod access;
pub(crate) mod authority;
mod error;
mod request;
mod sru;

#[cfg(test)]
mod tests;

pub(crate) async fn lookup_ndl(
    client: &Client,
    isbn_variants: &[String],
) -> Result<Option<BookMetadata>, NdlError> {
    lookup_variants(isbn_variants, |isbn| {
        let client = client;
        async move { lookup_variant(client, &isbn).await }
    })
    .await
}

async fn lookup_variants<F, Fut>(
    isbn_variants: &[String],
    mut lookup: F,
) -> Result<Option<BookMetadata>, NdlError>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<Option<BookMetadata>, NdlError>>,
{
    let mut failure = None;
    for isbn in isbn_variants {
        match lookup(isbn.clone()).await {
            Ok(Some(book)) => return Ok(Some(book)),
            Ok(None) => {}
            // A 429 or an active shared cooldown means NDL is refusing work:
            // stop before converting or retrying the alternate ISBN.
            Err(error) if error.is_rate_limited() => return Err(error),
            Err(error) => failure = Some(error),
        }
    }
    failure.map_or(Ok(None), Err)
}

async fn lookup_variant(client: &Client, isbn: &str) -> Result<Option<BookMetadata>, NdlError> {
    let raw_query = isbn_query(isbn);
    let query = urlencoding::encode(&raw_query);
    let url = format!(
        "{SRU_ENDPOINT}?operation=searchRetrieve&version=1.2&recordSchema={RECORD_SCHEMA}&onlyBib=true&maximumRecords={MAXIMUM_RECORDS}&startRecord=1&recordPacking=xml&query={}",
        query
    );
    debug!(%isbn, "NDL search: {}", url);
    let builder = client
        .get(&url)
        .header(
            "User-Agent",
            concat!(
                "Dantalian/",
                env!("CARGO_PKG_VERSION"),
                " (+https://github.com/Rumia-Channel/Dantalian)"
            ),
        )
        .timeout(access::REQUEST_TIMEOUT);
    let response = request::send(builder, "sru", isbn).await?;
    let xml = match std::str::from_utf8(&response.bytes) {
        Ok(xml) => xml,
        Err(error) => {
            let message = format!("NDL XML decode failed: {error}");
            request::log_invalid_response("sru", isbn, &response, "invalid_utf8", &message);
            return Err(NdlError::InvalidResponse(message));
        }
    };
    let candidates = match sru::parse_candidates(xml) {
        Ok(candidates) => candidates,
        Err(message) => {
            request::log_invalid_response("sru", isbn, &response, "response_parse_error", &message);
            return Err(NdlError::InvalidResponse(message));
        }
    };
    request::log_success("sru", isbn, &response);
    Ok(candidates.into_iter().max_by_key(ndl_score))
}

fn ndl_score(info: &BookMetadata) -> i32 {
    let author_id_count = info.authors.iter().filter(|a| a.ndl_id.is_some()).count() as i32;
    let ndl_bib_record = info
        .ndl_url
        .as_deref()
        .is_some_and(|url| url.contains("R100000002")) as i32;
    let filled_fields = [
        info.publisher.as_ref(),
        info.publish_date.as_ref(),
        info.description.as_ref(),
        info.title_transcription.as_ref(),
        info.series_title.as_ref(),
        info.series_title_transcription.as_ref(),
        info.alternative.as_ref(),
        info.price.as_ref(),
        info.extent.as_ref(),
        info.jpno.as_ref(),
        info.ndl_url.as_ref(),
    ]
    .iter()
    .filter(|v| v.is_some())
    .count() as i32;

    author_id_count * 100 + ndl_bib_record * 50 + filled_fields
}
