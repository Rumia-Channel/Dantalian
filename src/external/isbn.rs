use super::book_metadata::BookMetadata;
use crate::{amazon, db::NewBook};
use reqwest::Client;
use std::future::Future;
use std::time::Duration;

const NDL_IPV4_RETRY_DELAY: Duration = Duration::from_millis(500);

pub struct IsbnLookup {
    pub book: NewBook,
    pub source: &'static str,
}

#[derive(Debug)]
pub enum IsbnLookupError {
    Ndl(String),
    OpenLibrary(String),
    NdlAndOpenLibrary { ndl: String, open_library: String },
}

impl std::fmt::Display for IsbnLookupError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Ndl(message) | Self::OpenLibrary(message) => formatter.write_str(message),
            Self::NdlAndOpenLibrary { ndl, open_library } => {
                write!(
                    formatter,
                    "{ndl}; Open Library fallback failed: {open_library}"
                )
            }
        }
    }
}

async fn resolve_metadata<FNdl, FNdlFuture, FOpenLibrary, FOpenLibraryFuture>(
    lookup_ndl: FNdl,
    lookup_open_library: FOpenLibrary,
) -> Result<Option<(BookMetadata, &'static str)>, IsbnLookupError>
where
    FNdl: FnOnce() -> FNdlFuture,
    FNdlFuture: Future<Output = Result<Option<BookMetadata>, String>>,
    FOpenLibrary: FnOnce() -> FOpenLibraryFuture,
    FOpenLibraryFuture: Future<Output = Result<Option<BookMetadata>, String>>,
{
    let ndl_failure = match lookup_ndl().await {
        Ok(Some(book)) => return Ok(Some((book, "ndl"))),
        Ok(None) => None,
        Err(error) => {
            tracing::warn!("NDL lookup failed: {error}. Falling back to Open Library...");
            Some(error)
        }
    };
    match lookup_open_library().await {
        Ok(Some(book)) => Ok(Some((book, "open_library"))),
        Ok(None) => match ndl_failure {
            Some(ndl) => Err(IsbnLookupError::Ndl(ndl)),
            None => Ok(None),
        },
        Err(open_library) => match ndl_failure {
            Some(ndl) => Err(IsbnLookupError::NdlAndOpenLibrary { ndl, open_library }),
            None => Err(IsbnLookupError::OpenLibrary(open_library)),
        },
    }
}

pub async fn lookup_isbn(
    client: &Client,
    ipv4_client: &Client,
    isbn: &str,
    images_dir: &str,
) -> Result<Option<IsbnLookup>, IsbnLookupError> {
    let isbn_variants = amazon::isbn_lookup_variants(isbn);
    let (mut metadata, source) = match resolve_metadata(
        || async {
            match super::ndl::lookup_ndl(client, &isbn_variants).await {
                Err(primary_error) => {
                    tracing::warn!("NDL lookup failed: {primary_error}. Retrying with IPv4...");
                    tokio::time::sleep(NDL_IPV4_RETRY_DELAY).await;
                    super::ndl::lookup_ndl(ipv4_client, &isbn_variants)
                        .await
                        .map_err(|retry_error| {
                            format!("{primary_error}; IPv4 retry: {retry_error}")
                        })
                }
                result => result,
            }
        },
        || super::open_library::lookup_isbn(client, &isbn_variants),
    )
    .await?
    {
        Some(result) => result,
        None => return Ok(None),
    };
    if source == "ndl" {
        super::ndl::authority::enrich(client, &mut metadata.authors).await;
    }
    let expected_isbn13 = isbn_variants
        .iter()
        .find(|variant| variant.len() == 13)
        .map(String::as_str);
    let (cover_url, amazon_description, amazon_publish_date) =
        match super::amazon::fetch_amazon_cover_with_retry(
            client,
            &isbn_variants,
            images_dir,
            isbn,
            expected_isbn13,
        )
        .await
        {
            Ok(amazon) => amazon,
            Err(error) => {
                tracing::warn!(
                    isbn = %isbn,
                    "Amazon enrichment failed; keeping catalog metadata: {}",
                    error
                );
                (None, None, None)
            }
        };
    let source = if source == "ndl" && cover_url.is_some() {
        "amazon"
    } else {
        source
    };
    let book = NewBook {
        dlsite_id: None,
        isbn: Some(isbn.to_string()),
        isdn: None,
        jan: None,
        title: metadata.title,
        publisher: metadata.publisher,
        publish_date: amazon_publish_date
            .or_else(|| super::normalize_publish_date(metadata.publish_date.as_deref())),
        cover_url,
        description: amazon_description.or(metadata.description),
        title_transcription: metadata.title_transcription,
        series_title: metadata.series_title,
        series_title_transcription: metadata.series_title_transcription,
        alternative: metadata.alternative,
        alternative_transcription: metadata.alternative_transcription,
        volume: metadata.volume,
        volume_transcription: metadata.volume_transcription,
        price: metadata.price,
        extent: metadata.extent,
        jpno: metadata.jpno,
        ndl_url: metadata.ndl_url,
        authors: metadata.authors,
        media_type: None,
        catalog_number: None,
        artist: None,
        label: None,
        disc_count: None,
        tracks: None,
        isdn_region: None,
        isdn_class: None,
        isdn_type: None,
        isdn_rating_gender: None,
        isdn_rating_age: None,
        isdn_genre_code: None,
        isdn_genre_name: None,
        isdn_genre_user: None,
        isdn_c_code: None,
        isdn_author: None,
        isdn_shape: None,
        isdn_contents: None,
        isdn_barcode2: None,
        isdn_sample_image_url: None,
        isdn_useroption: None,
        isdn_external_links: None,
    };
    Ok(Some(IsbnLookup { book, source }))
}

#[cfg(test)]
mod tests {
    use super::{BookMetadata, IsbnLookupError, resolve_metadata};
    use std::cell::Cell;

    fn book(title: &str) -> BookMetadata {
        BookMetadata {
            title: title.to_string(),
            ..BookMetadata::default()
        }
    }

    #[tokio::test]
    async fn keeps_an_ndl_hit_without_calling_open_library() {
        let fallback_called = Cell::new(false);
        let (metadata, source) = resolve_metadata(
            || async { Ok::<_, String>(Some(book("NDL record"))) },
            || async {
                fallback_called.set(true);
                Ok::<_, String>(Some(book("Open Library record")))
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(metadata.title, "NDL record");
        assert_eq!(source, "ndl");
        assert!(!fallback_called.get());
    }

    #[tokio::test]
    async fn falls_back_to_open_library_when_ndl_has_no_record() {
        let (metadata, source) = resolve_metadata(
            || async { Ok::<_, String>(None) },
            || async { Ok::<_, String>(Some(book("Open Library record"))) },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(metadata.title, "Open Library record");
        assert_eq!(source, "open_library");
    }

    #[tokio::test]
    async fn falls_back_to_open_library_when_ndl_fails() {
        let (metadata, source) = resolve_metadata(
            || async { Err::<Option<BookMetadata>, _>("NDL request failed: HTTP 502".to_string()) },
            || async { Ok::<_, String>(Some(book("Fallback record"))) },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(metadata.title, "Fallback record");
        assert_eq!(source, "open_library");
    }

    #[tokio::test]
    async fn does_not_report_an_ndl_failure_as_not_found_when_open_library_misses() {
        let error = resolve_metadata(
            || async { Err::<Option<BookMetadata>, _>("NDL request failed: HTTP 502".to_string()) },
            || async { Ok::<_, String>(None) },
        )
        .await
        .err()
        .expect("NDL and Open Library miss must fail");
        assert!(
            matches!(&error, IsbnLookupError::Ndl(message) if message == "NDL request failed: HTTP 502")
        );
        assert_eq!(error.to_string(), "NDL request failed: HTTP 502");
    }

    #[tokio::test]
    async fn reports_an_open_library_failure_after_an_ndl_miss() {
        let error = resolve_metadata(
            || async { Ok::<_, String>(None) },
            || async {
                Err::<Option<BookMetadata>, _>("Open Library request failed: HTTP 429".to_string())
            },
        )
        .await
        .err()
        .expect("Open Library failure after an NDL miss must be returned");
        assert!(
            matches!(&error, IsbnLookupError::OpenLibrary(message) if message == "Open Library request failed: HTTP 429")
        );
    }

    #[tokio::test]
    async fn includes_both_provider_failures_when_the_fallback_also_fails() {
        let error = resolve_metadata(
            || async { Err::<Option<BookMetadata>, _>("NDL request failed: HTTP 502".to_string()) },
            || async {
                Err::<Option<BookMetadata>, _>("Open Library request failed: HTTP 429".to_string())
            },
        )
        .await
        .err()
        .expect("both provider failures must be returned");
        assert!(matches!(error, IsbnLookupError::NdlAndOpenLibrary { .. }));
        let message = error.to_string();
        assert!(
            message.contains("NDL request failed: HTTP 502"),
            "{message}"
        );
        assert!(
            message.contains("Open Library request failed: HTTP 429"),
            "{message}"
        );
    }
}
