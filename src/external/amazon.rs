use crate::amazon::{self, AmazonChallenge, AmazonInfo};
use base64::Engine;
use reqwest::Client;
use sha3::{Digest, Sha3_256};
use tracing::{debug, warn};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AmazonError {
    Challenge(AmazonChallenge),
    Request(String),
}

impl AmazonError {
    pub fn is_challenge(&self) -> bool {
        matches!(self, Self::Challenge(_))
    }
}

impl std::fmt::Display for AmazonError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Challenge(challenge) => write!(formatter, "{challenge}; stopped Amazon lookup"),
            Self::Request(message) => formatter.write_str(message),
        }
    }
}

fn amazon_request(client: &Client, url: &str) -> reqwest::RequestBuilder {
    client
        .get(url)
        .header("User-Agent", ua_generator::ua::spoof_ua())
        .header("Accept-Language", "ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7")
}

async fn fetch_amazon_html(client: &Client, url: &str, label: &str) -> Result<String, AmazonError> {
    let response = amazon_request(client, url)
        .send()
        .await
        .map_err(|error| AmazonError::Request(format!("{label} request failed: {error}")))?;
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| AmazonError::Request(format!("{label} read failed: {error}")))?;
    if let Some(challenge) = amazon::detect_amazon_challenge(&body) {
        return Err(AmazonError::Challenge(challenge));
    }
    if !status.is_success() {
        return Err(AmazonError::Request(format!(
            "{label} returned HTTP {}",
            status.as_u16()
        )));
    }
    Ok(body)
}

async fn download_cover(client: &Client, url: &str, images_dir: &str) -> Result<String, String> {
    if url.is_empty() {
        return Err("Empty cover URL".to_string());
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!("Invalid cover URL scheme: {}", url));
    }
    let response = amazon_request(client, url)
        .send()
        .await
        .map_err(|e| format!("Cover download failed: {}", e))?;

    if !response.status().is_success() {
        return Err(format!(
            "Cover download returned HTTP {}",
            response.status().as_u16()
        ));
    }
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_string();

    let mime = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !mime.starts_with("image/") {
        return Err(format!("Unexpected cover content type: {content_type}"));
    }
    let ext = match mime.as_str() {
        "image/png" => "png",
        "image/webp" => "webp",
        "image/avif" => "avif",
        "image/gif" => "gif",
        _ => "jpg",
    };

    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Cover read failed: {}", e))?;

    let hash = Sha3_256::digest(&bytes);
    let filename = format!(
        "{}.{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hash),
        ext
    );
    let filepath = std::path::Path::new(images_dir).join(&filename);

    if !filepath.exists() {
        std::fs::write(&filepath, &bytes).map_err(|e| format!("Failed to save cover: {}", e))?;
        debug!(%url, %filename, "Cover saved");
    } else {
        debug!(%url, %filename, "Cover already exists");
    }

    Ok(filename)
}

fn empty_amazon_info() -> AmazonInfo {
    AmazonInfo {
        title: None,
        cover_url: None,
        description: None,
        publish_date: None,
        isbn13: None,
        product_format: None,
    }
}

async fn fetch_amazon_detail_info(
    client: &Client,
    lookup_key: &str,
    detail_url: &str,
) -> Result<AmazonInfo, AmazonError> {
    debug!(key = %lookup_key, "Amazon detail: {}", detail_url);
    let mut detail_body = fetch_amazon_html(client, detail_url, "Amazon detail").await?;
    if amazon::needs_black_curtain_eligibility(&detail_body) {
        debug!(key = %lookup_key, "Amazon black-curtain detected, confirming age eligibility");
        let eligibility_url = amazon::black_curtain_eligibility_url(detail_url);
        fetch_amazon_html(client, &eligibility_url, "Amazon age eligibility").await?;
        detail_body = fetch_amazon_html(client, detail_url, "Amazon detail retry").await?;
    }

    tokio::task::spawn_blocking(move || parse_amazon_detail(&detail_body))
        .await
        .map_err(|e| AmazonError::Request(format!("Amazon detail parse panicked: {}", e)))
}

async fn lookup_amazon_info(
    client: &Client,
    lookup_key: &str,
    expected_isbn13: Option<&str>,
) -> Result<AmazonInfo, AmazonError> {
    const MAX_AMAZON_DETAIL_ATTEMPTS: usize = 12;
    let mut saw_product = false;
    let mut attempted_details = Vec::new();
    'search: for search_url in amazon::amazon_search_urls(&[lookup_key]) {
        debug!(key = %lookup_key, "Amazon search: {}", search_url);
        let search_body = match fetch_amazon_html(client, &search_url, "Amazon search").await {
            Ok(body) => body,
            Err(error @ AmazonError::Challenge(_)) => {
                warn!(key = %lookup_key, "Amazon search stopped: {}", error);
                return Err(error);
            }
            Err(error) => return Err(error),
        };

        let product_urls = tokio::task::spawn_blocking({
            let body = search_body;
            move || amazon::parse_amazon_search_results(&body)
        })
        .await
        .map_err(|e| AmazonError::Request(format!("Amazon search parse panicked: {}", e)))?;

        for product_url in product_urls {
            let Some(detail_url) = amazon::amazon_detail_url(&product_url) else {
                continue;
            };
            if attempted_details.iter().any(|url| url == &detail_url) {
                continue;
            }
            if attempted_details.len() >= MAX_AMAZON_DETAIL_ATTEMPTS {
                break 'search;
            }
            attempted_details.push(detail_url.clone());
            saw_product = true;
            let info = match fetch_amazon_detail_info(client, lookup_key, &detail_url).await {
                Ok(info) => info,
                Err(error @ AmazonError::Challenge(_)) => {
                    warn!(key = %lookup_key, "Amazon lookup stopped: {}", error);
                    return Err(error);
                }
                Err(error) => {
                    warn!(key = %lookup_key, "Amazon detail lookup failed: {}", error);
                    continue;
                }
            };
            if amazon::amazon_info_is_acceptable(&info, expected_isbn13) {
                return Ok(info);
            }
            debug!(
                key = %lookup_key,
                expected_isbn13 = ?expected_isbn13,
                actual_isbn13 = ?info.isbn13,
                "Skipping Amazon product without the requested ISBN-13"
            );
        }
    }

    if let Some(detail_url) = amazon::amazon_isbn_detail_url(lookup_key) {
        if !attempted_details.iter().any(|url| url == &detail_url) {
            match fetch_amazon_detail_info(client, lookup_key, &detail_url).await {
                Ok(info) if amazon::amazon_info_is_acceptable(&info, expected_isbn13) => {
                    return Ok(info);
                }
                Ok(_) => {}
                Err(error @ AmazonError::Challenge(_)) => {
                    warn!(key = %lookup_key, "Amazon fallback lookup stopped: {}", error);
                    return Err(error);
                }
                Err(error) => {
                    warn!(key = %lookup_key, "Amazon fallback detail lookup failed: {}", error);
                }
            }
        }
    }

    if !saw_product {
        warn!(key = %lookup_key, "No product link found in Amazon search results");
    }
    Ok(empty_amazon_info())
}

async fn lookup_amazon_cover(
    client: &Client,
    lookup_key: &str,
    images_dir: &str,
    expected_isbn13: Option<&str>,
) -> Result<(Option<String>, Option<String>, Option<String>), AmazonError> {
    let amazon_info = lookup_amazon_info(client, lookup_key, expected_isbn13).await?;
    let metadata_verified = amazon::amazon_metadata_is_verified(&amazon_info, expected_isbn13);
    if !amazon::amazon_info_matches_isbn(&amazon_info, expected_isbn13) {
        warn!(
            key = %lookup_key,
            expected_isbn13 = ?expected_isbn13,
            actual_isbn13 = ?amazon_info.isbn13,
            "Amazon ISBN-13 did not match; ignoring product metadata and cover"
        );
        return Ok((None, None, None));
    }
    if expected_isbn13.is_some() && !metadata_verified {
        warn!(
            key = %lookup_key,
            expected_isbn13 = ?expected_isbn13,
            "Amazon detail has no ISBN-13; keeping cover but ignoring product metadata"
        );
    }
    let description = metadata_verified
        .then(|| amazon_info.description.clone())
        .flatten();
    let publish_date = metadata_verified
        .then(|| amazon_info.publish_date.clone())
        .flatten();
    match &amazon_info.cover_url {
        Some(url) => debug!(key = %lookup_key, "Amazon cover found: {}", url),
        None => warn!(key = %lookup_key, "No cover image found on Amazon detail page"),
    }
    if description.is_some() {
        debug!(key = %lookup_key, "Amazon description found");
    }

    let Some(url) = amazon_info.cover_url else {
        return Ok((None, description, publish_date));
    };

    let cover = download_cover(client, &url, images_dir)
        .await
        .map_err(|e| {
            warn!(key = %lookup_key, "Failed to download cover: {}", e);
            AmazonError::Request(e)
        })?;

    Ok((Some(cover), description, publish_date))
}

pub(super) async fn fetch_amazon_cover_with_retry(
    client: &Client,
    lookup_keys: &[String],
    images_dir: &str,
    log_label: &str,
    expected_isbn13: Option<&str>,
) -> Result<(Option<String>, Option<String>, Option<String>), AmazonError> {
    let delays: &[u64] = &[3, 5, 10];
    let mut last_success: Option<(Option<String>, Option<String>, Option<String>)> = None;
    let mut last_error: Option<AmazonError> = None;
    for key in lookup_keys {
        match lookup_amazon_cover(client, key, images_dir, expected_isbn13).await {
            Ok(result) if result.0.is_some() => return Ok(result),
            Ok(result) => {
                last_success = Some(result);
                last_error = None;
            }
            Err(error @ AmazonError::Challenge(_)) => {
                warn!(key = %log_label, "Amazon cover lookup stopped: {}", error);
                return last_success.ok_or(error);
            }
            Err(error) => {
                warn!(key = %log_label, "Amazon cover fetch failed: {}", error);
                last_error = Some(error);
            }
        }
    }
    for &delay in delays {
        warn!(key = %log_label, "Amazon cover fetch failed, retrying in {}s", delay);
        tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
        for key in lookup_keys {
            match lookup_amazon_cover(client, key, images_dir, expected_isbn13).await {
                Ok(result) if result.0.is_some() => return Ok(result),
                Ok(result) => {
                    last_success = Some(result);
                    last_error = None;
                }
                Err(error @ AmazonError::Challenge(_)) => {
                    warn!(key = %log_label, "Amazon cover retry stopped: {}", error);
                    return last_success.ok_or(error);
                }
                Err(error) => {
                    warn!(key = %log_label, "Amazon cover retry failed: {}", error);
                    last_error = Some(error);
                }
            }
        }
    }
    match (last_success, last_error) {
        (Some(result), _) => Ok(result),
        (None, Some(error)) => Err(error),
        (None, None) => Ok((None, None, None)),
    }
}

pub async fn lookup_amazon_cover_for_jan(
    client: &Client,
    jan: &str,
    images_dir: &str,
) -> Result<Option<String>, AmazonError> {
    let (cover, _, _) =
        fetch_amazon_cover_with_retry(client, &[jan.to_string()], images_dir, jan, None).await?;
    Ok(cover)
}

pub async fn lookup_amazon_title_for_jan(
    client: &Client,
    jan: &str,
) -> Result<Option<String>, AmazonError> {
    Ok(lookup_amazon_info(client, jan, None)
        .await?
        .title
        .filter(|title| !title.trim().is_empty()))
}

#[cfg(test)]
fn amazon_search_url(lookup_key: &str) -> String {
    amazon::amazon_search_url(lookup_key).unwrap_or_default()
}
#[cfg(test)]
fn parse_amazon_search_result(html: &str) -> Result<Option<String>, String> {
    Ok(amazon::parse_amazon_search_result(html))
}

fn parse_amazon_detail(html: &str) -> AmazonInfo {
    amazon::parse_amazon_detail(html)
}

#[cfg(test)]
fn amazon_isbn13_matches(info: &AmazonInfo, expected: &str) -> bool {
    info.isbn13.as_deref() == Some(expected)
}

#[cfg(test)]
fn amazon_cover_matches_expected_isbn(info: &AmazonInfo, expected: &str) -> bool {
    amazon::amazon_info_matches_isbn(info, Some(expected))
}

#[cfg(test)]
mod tests {
    use super::{AmazonError, parse_amazon_detail, parse_amazon_search_result};
    use crate::amazon::AmazonChallenge;

    fn serve_once(
        status: &str,
        content_type: &str,
        body: &str,
    ) -> (String, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind local test server");
        let port = listener.local_addr().expect("local port").port();
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .into_bytes();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept test connection");
            use std::io::{Read, Write};
            let mut head = [0u8; 1024];
            let _ = stream.read(&mut head);
            stream.write_all(&response).expect("write response");
        });
        (
            format!("http://127.0.0.1:{port}/gp/aw/d/4041164699"),
            server,
        )
    }

    #[test]
    fn parses_release_date_from_amazon_detail_bullets() {
        let html = r#"
            <ul id="detailBullets_feature_div">
                <li><span class="a-list-item">
                    <span class="a-text-bold">発売日 :</span>
                    <span>2015/1/26</span>
                </span></li>
                <li><span class="a-list-item">
                    <span class="a-text-bold">ISBN-13 :</span>
                    <span>978-4569823522</span>
                </span></li>
            </ul>
        "#;

        let info = parse_amazon_detail(html);

        assert!(super::amazon_cover_matches_expected_isbn(
            &info,
            "9784569823522"
        ));
        assert!(!super::amazon_cover_matches_expected_isbn(
            &info,
            "9784569823521"
        ));
        assert_eq!(info.publish_date.as_deref(), Some("2015-01-26"));
        assert_eq!(info.isbn13.as_deref(), Some("9784569823522"));
        assert!(super::amazon_isbn13_matches(&info, "9784569823522"));
        assert!(!super::amazon_isbn13_matches(&info, "9784569823521"));
    }

    #[test]
    fn parses_release_date_from_amazon_product_details_table() {
        let html = r#"
            <table id="productDetails_techSpec_section_1">
                <tr><th>発売日</th><td>2015/1/26</td></tr>
            </table>
        "#;

        let info = parse_amazon_detail(html);
        assert!(super::amazon_cover_matches_expected_isbn(
            &info,
            "9784569823522"
        ));

        assert_eq!(info.publish_date.as_deref(), Some("2015-01-26"));
        assert!(!super::amazon_isbn13_matches(&info, "9784569823522"));
    }

    #[test]
    fn parses_isbn10_as_canonical_isbn13() {
        let html = r#"
            <ul id="detailBullets_feature_div">
                <li><span class="a-list-item">
                    <span class="a-text-bold">ISBN-10 :</span>
                    <span>0262033844</span>
                </span></li>
            </ul>
        "#;

        let info = parse_amazon_detail(html);

        assert_eq!(info.isbn13.as_deref(), Some("9780262033848"));
        assert!(super::amazon_isbn13_matches(&info, "9780262033848"));
    }

    #[test]
    fn builds_stripbooks_search_url() {
        assert_eq!(
            super::amazon_search_url("9784041164693"),
            "https://www.amazon.co.jp/s?k=9784041164693&i=stripbooks"
        );
    }

    #[test]
    fn selects_physical_product_over_ebook_variant() {
        let html = r#"
            <div data-component-type="s-search-result" data-asin="B0FX7VSWLJ">
                <a href="/secret-ebook/dp/B0FX7VSWLJ/ref=tmm_kin_swatch_0">Kindle</a>
                <a href="/secret-hardcover/dp/4041164693/ref=sr_1_1">Hardcover</a>
            </div>
        "#;

        assert_eq!(
            parse_amazon_search_result(html).unwrap().as_deref(),
            Some("/secret-hardcover/dp/4041164693/ref=sr_1_1")
        );
    }

    #[test]
    fn does_not_fallback_to_ebook_product() {
        let html = r#"
            <div data-component-type="s-search-result" data-asin="B0FX7VSWLJ">
                <a href="/secret-ebook/dp/B0FX7VSWLJ/ref=tmm_kin_swatch_0">Kindle</a>
            </div>
        "#;

        assert_eq!(parse_amazon_search_result(html).unwrap(), None);
    }

    #[tokio::test]
    async fn amazon_cover_saves_avif_with_avif_extension() {
        // Same AVIF-mislabel guard as external::download_image, but through
        // the Amazon-specific fetch (it has its own content-type map).
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind local test server");
        let port = listener.local_addr().expect("local port").port();
        let body: Vec<u8> = b"\x00\x00\x00 ftypavif\x00\x00\x00\x00".to_vec();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: image/avif\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept test connection");
            use std::io::{Read, Write};
            let mut head = [0u8; 1024];
            let _ = stream.read(&mut head);
            stream.write_all(&response).expect("write headers");
            stream.write_all(&body).expect("write body");
        });
        let dir =
            std::env::temp_dir().join(format!("dantalian-amazon-avif-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create image directory");
        let client = reqwest::Client::new();
        let filename = super::download_cover(
            &client,
            &format!("http://127.0.0.1:{port}/71C7D2Yo3mL._SL1500_.jpg"),
            dir.to_str().expect("temporary path is UTF-8"),
        )
        .await
        .expect("AVIF download should succeed");
        assert!(
            filename.ends_with(".avif"),
            "AVIF bytes must not be saved as .jpg: {filename}"
        );
        assert!(dir.join(&filename).is_file());
        server.join().expect("test server finishes");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn amazon_html_fetch_returns_challenge_error_even_for_error_status() {
        let body = r#"<form method="POST" action="/checkpoint/validate" id="checkpointForm"><input type="checkbox" id="continueCheck" name="continueCheck"><input type="hidden" name="token" value="v1.test"></form>"#;
        let (url, server) = serve_once("503 Service Unavailable", "text/html; charset=UTF-8", body);
        let error = super::fetch_amazon_html(&reqwest::Client::new(), &url, "Amazon detail")
            .await
            .expect_err("challenge page must never be returned as product HTML");
        assert_eq!(
            error,
            AmazonError::Challenge(AmazonChallenge::HumanVerification)
        );
        let message = error.to_string();
        assert!(message.contains("human-verification checkpoint"));
        assert!(!message.contains("v1.test"));
        server.join().expect("test server finishes");
    }

    #[tokio::test]
    async fn amazon_cover_download_rejects_html_challenge_without_writing_it() {
        let body = r#"<form action="/checkpoint/validate" id="checkpointForm">私は人間です</form>"#;
        let (url, server) = serve_once("200 OK", "text/html; charset=UTF-8", body);
        let dir = std::env::temp_dir().join(format!(
            "dantalian-amazon-html-cover-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create image directory");
        let error = super::download_cover(
            &reqwest::Client::new(),
            &url,
            dir.to_str().expect("temporary path is UTF-8"),
        )
        .await
        .expect_err("HTML challenge must not be saved as a cover");
        assert!(error.contains("Unexpected cover content type"), "{error}");
        assert_eq!(
            std::fs::read_dir(&dir)
                .expect("read image directory")
                .count(),
            0,
            "challenge HTML must not leave a cover file behind"
        );
        server.join().expect("test server finishes");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
