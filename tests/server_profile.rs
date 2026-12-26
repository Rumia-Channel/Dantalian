#![cfg(feature = "native")]
//! End-to-end HTTP integration tests for the Native Server profile.
//!
//! The real axum routes from src/main.rs are wired in-process against a real
//! SQLite database in a unique temp dir and a fake S3 HTTP server bound to
//! 127.0.0.1 on an ephemeral port. No production data, credentials, or
//! non-loopback network access is involved.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{OriginalUri, Path, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::Response;
use axum::routing::get;
use serde_json::{Value, json};

use dantalian::adapters::media_storage::MediaStorage;
use dantalian::adapters::s3_object_storage::S3ObjectStorage;
use dantalian::api;
use dantalian::auth::AuthConfig;
use dantalian::db::Db;
use dantalian::server_config::{RuntimeProfile, S3Config, ServerOptions};

const GENERAL_TOKEN: &str = "general-token";
const PROCESSOR_TOKEN: &str = "processor-token";
const ACCESS_KEY: &str = "test-access-key";
const SECRET_KEY: &str = "test-secret-key";
const BUCKET: &str = "test-bucket";
const PREFIX: &str = "dantalian";

// ---------------------------------------------------------------------------
// Fake S3 server (path-style, ignores Authorization signatures)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Stored {
    bytes: Vec<u8>,
    content_type: Option<String>,
}

struct Upload {
    key: String,
    content_type: Option<String>,
    parts: BTreeMap<u32, Vec<u8>>,
}

#[derive(Default)]
struct FakeState {
    objects: HashMap<String, Stored>,
    uploads: HashMap<String, Upload>,
    counter: u64,
}

type FakeShared = Arc<Mutex<FakeState>>;

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn etag_for(body: &[u8]) -> String {
    format!("{:?}", format!("etag-{}", body.len()))
}

fn xml_response(status: StatusCode, body: String) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/xml")
        .body(Body::from(body))
        .unwrap()
}

fn error_xml(code: &str) -> String {
    format!("<Error><Code>{code}</Code><Message>fake s3 error</Message></Error>")
}

fn parse_query(query: Option<&str>) -> HashMap<String, String> {
    let mut params = HashMap::new();
    if let Some(query) = query {
        for pair in query.split('&') {
            if pair.is_empty() {
                continue;
            }
            match pair.split_once('=') {
                Some((key, value)) => {
                    params.insert(key.to_string(), value.to_string());
                }
                None => {
                    params.insert(pair.to_string(), String::new());
                }
            }
        }
    }
    params
}

fn parse_range(value: &str, total: u64) -> Option<(u64, u64)> {
    let spec = value.strip_prefix("bytes=")?;
    let (start_raw, end_raw) = spec.split_once('-')?;
    if total == 0 {
        return None;
    }
    if start_raw.is_empty() {
        let suffix: u64 = end_raw.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start: u64 = start_raw.parse().ok()?;
    let end: u64 = if end_raw.is_empty() {
        total - 1
    } else {
        end_raw.parse().ok()?
    };
    if start >= total {
        return None;
    }
    Some((start, end.min(total - 1)))
}

fn stored_headers(headers: &mut HeaderMap, stored: &Stored) {
    if let Some(content_type) = &stored.content_type {
        if let Ok(value) = HeaderValue::from_str(content_type) {
            headers.insert(header::CONTENT_TYPE, value);
        }
    }
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Ok(value) = HeaderValue::from_str(&etag_for(&stored.bytes)) {
        headers.insert(header::ETAG, value);
    }
}

async fn fake_s3_handler(
    State(shared): State<FakeShared>,
    Path((bucket, key)): Path<(String, String)>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let params = parse_query(uri.query());
    let header_text = |name: &str| -> Option<String> {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
            .filter(|value| !value.is_empty())
    };
    match method {
        Method::POST => {
            if params.contains_key("uploads") {
                let content_type = header_text("content-type");
                let mut state = shared.lock().unwrap();
                state.counter += 1;
                let upload_id = format!("upload-{}", state.counter);
                state.uploads.insert(
                    upload_id.clone(),
                    Upload {
                        key: key.clone(),
                        content_type,
                        parts: BTreeMap::new(),
                    },
                );
                let xml = format!(
                    "<InitiateMultipartUploadResult><Bucket>{}</Bucket><Key>{}</Key><UploadId>{}</UploadId></InitiateMultipartUploadResult>",
                    xml_escape(&bucket),
                    xml_escape(&key),
                    xml_escape(&upload_id)
                );
                xml_response(StatusCode::OK, xml)
            } else if let Some(upload_id) = params.get("uploadId").cloned() {
                let mut state = shared.lock().unwrap();
                let Some(upload) = state.uploads.remove(&upload_id) else {
                    return xml_response(StatusCode::NOT_FOUND, error_xml("NoSuchUpload"));
                };
                let mut assembled: Vec<u8> = Vec::new();
                for part in upload.parts.values() {
                    assembled.extend_from_slice(part);
                }
                let etag = etag_for(&assembled);
                state.objects.insert(
                    key.clone(),
                    Stored {
                        bytes: assembled,
                        content_type: upload.content_type,
                    },
                );
                let host = header_text("host").unwrap_or_default();
                let location = format!("http://{host}/{bucket}/{key}");
                let xml = format!(
                    "<CompleteMultipartUploadResult><Location>{}</Location><Bucket>{}</Bucket><Key>{}</Key><ETag>{}</ETag></CompleteMultipartUploadResult>",
                    xml_escape(&location),
                    xml_escape(&bucket),
                    xml_escape(&key),
                    xml_escape(&etag)
                );
                xml_response(StatusCode::OK, xml)
            } else {
                xml_response(StatusCode::BAD_REQUEST, error_xml("InvalidRequest"))
            }
        }
        Method::PUT => {
            let content_type = header_text("content-type");
            if let (Some(part_raw), Some(upload_id)) = (
                params.get("partNumber").cloned(),
                params.get("uploadId").cloned(),
            ) {
                let part_number: u32 = part_raw.parse().unwrap_or(0);
                let mut state = shared.lock().unwrap();
                match state.uploads.get_mut(&upload_id) {
                    Some(upload) => {
                        upload.parts.insert(part_number, body.to_vec());
                    }
                    None => {
                        return xml_response(StatusCode::NOT_FOUND, error_xml("NoSuchUpload"));
                    }
                }
                let etag = format!("{:?}", format!("etag-{part_number}"));
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::ETAG, etag)
                    .body(Body::empty())
                    .unwrap()
            } else {
                let etag = etag_for(&body);
                let mut state = shared.lock().unwrap();
                state.objects.insert(
                    key.clone(),
                    Stored {
                        bytes: body.to_vec(),
                        content_type,
                    },
                );
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::ETAG, etag)
                    .body(Body::empty())
                    .unwrap()
            }
        }
        Method::DELETE => {
            let mut state = shared.lock().unwrap();
            if let Some(upload_id) = params.get("uploadId") {
                if state.uploads.remove(upload_id).is_some() {
                    Response::builder()
                        .status(StatusCode::NO_CONTENT)
                        .body(Body::empty())
                        .unwrap()
                } else {
                    xml_response(StatusCode::NOT_FOUND, error_xml("NoSuchUpload"))
                }
            } else {
                state.objects.remove(&key);
                Response::builder()
                    .status(StatusCode::NO_CONTENT)
                    .body(Body::empty())
                    .unwrap()
            }
        }
        Method::HEAD => {
            let state = shared.lock().unwrap();
            match state.objects.get(&key) {
                Some(stored) => {
                    let mut builder = Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_LENGTH, stored.bytes.len());
                    if let Some(content_type) = &stored.content_type {
                        builder = builder.header(header::CONTENT_TYPE, content_type.clone());
                    }
                    builder
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::ETAG, etag_for(&stored.bytes))
                        .body(Body::empty())
                        .unwrap()
                }
                None => Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Body::empty())
                    .unwrap(),
            }
        }
        Method::GET => {
            let state = shared.lock().unwrap();
            let Some(stored) = state.objects.get(&key) else {
                return xml_response(StatusCode::NOT_FOUND, error_xml("NoSuchKey"));
            };
            let total = stored.bytes.len() as u64;
            if let Some(range) = header_text("range") {
                match parse_range(&range, total) {
                    Some((start, end)) => {
                        let slice = stored.bytes[start as usize..=end as usize].to_vec();
                        let mut builder = Response::builder()
                            .status(StatusCode::PARTIAL_CONTENT)
                            .header(
                                header::CONTENT_RANGE,
                                format!("bytes {}-{}/{}", start, end, total),
                            )
                            .header(header::CONTENT_LENGTH, slice.len());
                        let mut response = builder.body(Body::from(slice)).unwrap();
                        stored_headers(response.headers_mut(), stored);
                        response
                    }
                    None => {
                        let mut builder = Response::builder()
                            .status(StatusCode::RANGE_NOT_SATISFIABLE)
                            .header(header::CONTENT_RANGE, format!("bytes */{}", total));
                        builder.body(Body::empty()).unwrap()
                    }
                }
            } else {
                let mut builder = Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_LENGTH, stored.bytes.len());
                let mut response = builder.body(Body::from(stored.bytes.clone())).unwrap();
                stored_headers(response.headers_mut(), stored);
                response
            }
        }
        _ => xml_response(
            StatusCode::METHOD_NOT_ALLOWED,
            error_xml("MethodNotAllowed"),
        ),
    }
}

async fn start_fake_s3() -> (String, FakeShared) {
    let shared: FakeShared = Arc::new(Mutex::new(FakeState::default()));
    let app = Router::new()
        .route("/{bucket}/{*key}", axum::routing::any(fake_s3_handler))
        .with_state(shared.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), shared)
}

// ---------------------------------------------------------------------------
// App harness: real axum routes (mirrors src/main.rs Server wiring) against
// a real SQLite temp DB plus the fake S3 above.
// ---------------------------------------------------------------------------

struct TestServer {
    base: String,
    state: dantalian::AppState,
    fake: FakeShared,
    fake_endpoint: String,
    temp_dir: PathBuf,
    server_task: tokio::task::JoinHandle<()>,
    no_redirect: reqwest::Client,
    plain: reqwest::Client,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.server_task.abort();
        // Best effort: the DB connection may still be closing on Windows.
        let _ = std::fs::remove_dir_all(&self.temp_dir);
    }
}

fn unique_suffix() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!(
        "{}-{}-{}",
        std::process::id(),
        nanos,
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

async fn start_server() -> TestServer {
    let (fake_endpoint, fake) = start_fake_s3().await;
    let temp_dir =
        std::env::temp_dir().join(format!("dantalian-server-profile-{}", unique_suffix()));
    for sub in ["images", "audio", "epubs", "uploads", "cache"] {
        std::fs::create_dir_all(temp_dir.join(sub)).unwrap();
    }
    let db_path = temp_dir.join("dantalian.db");
    let db = Db::new(db_path.to_str().unwrap()).unwrap();
    let config = S3Config {
        endpoint: fake_endpoint.clone(),
        region: "us-east-1".to_string(),
        bucket: BUCKET.to_string(),
        prefix: Some(PREFIX.to_string()),
        access_key_id: ACCESS_KEY.to_string(),
        secret_access_key: SECRET_KEY.to_string(),
        presign_get_ttl_seconds: 300,
        presign_put_ttl_seconds: 600,
    };
    let storage = S3ObjectStorage::new(&config).await.unwrap();
    let state_client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .unwrap();
    let state = dantalian::AppState {
        db,
        client: state_client.clone(),
        client_ipv4: state_client,
        images_dir: Arc::new(temp_dir.join("images").to_string_lossy().to_string()),
        audio_dir: Arc::new(temp_dir.join("audio").to_string_lossy().to_string()),
        audio_encoding_notify: Arc::new(tokio::sync::Notify::new()),
        epubs_dir: Arc::new(temp_dir.join("epubs").to_string_lossy().to_string()),
        uploads_dir: Arc::new(temp_dir.join("uploads").to_string_lossy().to_string()),
        object_storage: Arc::new(MediaStorage::S3(storage)),
        discogs_token: String::new(),
        musicbrainz_contact: String::new(),
        auth: AuthConfig::new(Some(GENERAL_TOKEN.to_string()))
            .with_processor_token(Some(PROCESSOR_TOKEN.to_string())),
        profile: RuntimeProfile::Server,
        server_options: Some(Arc::new(ServerOptions {
            multipart_session_ttl_seconds: 86_400,
            cleanup_interval_seconds: 3_600,
            cache_dir: temp_dir.join("cache"),
            cache_max_mb: 128,
        })),
    };

    let app = Router::new()
        .route("/healthz", get(api::system::healthz))
        .route("/readyz", get(api::system::readyz))
        .route("/version", get(api::system::version))
        .route("/api", get(|| async { StatusCode::NOT_FOUND }))
        .nest("/api", api::routes())
        .route(
            "/images/{file_hash}",
            get(api::media::image).head(api::media::image),
        )
        .route(
            "/epubs/{file_hash}",
            get(api::media::epub).head(api::media::epub),
        )
        .route(
            "/audio/{file_hash}",
            get(api::audio::stream).head(api::audio::stream),
        )
        .layer(axum::middleware::from_fn_with_state(
            state.auth.clone(),
            dantalian::auth::require_auth,
        ))
        .layer(axum::middleware::from_fn(
            dantalian::http_security::security_headers,
        ))
        .with_state(state.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let no_redirect = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .unwrap();
    let plain = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .unwrap();

    TestServer {
        base: format!("http://{addr}"),
        state,
        fake,
        fake_endpoint,
        temp_dir,
        server_task,
        no_redirect,
        plain,
    }
}

impl TestServer {
    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base, path)
    }

    fn get(&self, path: &str) -> reqwest::RequestBuilder {
        self.no_redirect
            .get(self.url(path))
            .bearer_auth(GENERAL_TOKEN)
    }

    fn get_public(&self, path: &str) -> reqwest::RequestBuilder {
        self.no_redirect.get(self.url(path))
    }

    fn post_json(&self, path: &str, body: Value) -> reqwest::RequestBuilder {
        self.no_redirect
            .post(self.url(path))
            .bearer_auth(GENERAL_TOKEN)
            .json(&body)
    }

    fn post_json_processor(&self, path: &str, body: Value) -> reqwest::RequestBuilder {
        self.no_redirect
            .post(self.url(path))
            .bearer_auth(PROCESSOR_TOKEN)
            .json(&body)
    }

    fn post_empty(&self, path: &str) -> reqwest::RequestBuilder {
        self.no_redirect
            .post(self.url(path))
            .bearer_auth(GENERAL_TOKEN)
    }

    fn delete(&self, path: &str) -> reqwest::RequestBuilder {
        self.no_redirect
            .delete(self.url(path))
            .bearer_auth(GENERAL_TOKEN)
    }

    fn seed_object(&self, key: &str, bytes: Vec<u8>, content_type: &str) {
        let mut state = self.fake.lock().unwrap();
        state.objects.insert(
            key.to_string(),
            Stored {
                bytes,
                content_type: Some(content_type.to_string()),
            },
        );
    }

    fn fake_object(&self, key: &str) -> Option<(Vec<u8>, Option<String>)> {
        let state = self.fake.lock().unwrap();
        state
            .objects
            .get(key)
            .map(|stored| (stored.bytes.clone(), stored.content_type.clone()))
    }

    fn fake_upload_exists(&self, provider_upload_id: &str) -> bool {
        let state = self.fake.lock().unwrap();
        state.uploads.contains_key(provider_upload_id)
    }

    fn exec_sql(&self, sql: &str) {
        let conn = self.state.db.0.lock();
        conn.execute(sql, []).unwrap();
    }

    fn insert_book(&self) {
        self.exec_sql("INSERT INTO books(id, title) VALUES(1, 'integration book')");
    }

    fn insert_cd(&self) {
        self.exec_sql("INSERT INTO cds(id, title) VALUES(1, 'integration cd')");
    }

    fn insert_cd_track(&self) {
        self.exec_sql(
            "INSERT INTO tracks(id, cd_id, disc_number, track_number, title) VALUES(1, 1, 1, 1, 'chapter one')",
        );
    }
}

async fn expect_json(resp: reqwest::Response, expected: StatusCode) -> Value {
    let status = resp.status();
    let text = resp.text().await.unwrap();
    assert_eq!(status, expected, "unexpected HTTP status; body: {text}");
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

fn header_str(resp: &reqwest::Response, name: &str) -> String {
    resp.headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string()
}

async fn init_multipart(server: &TestServer, path: &str, body: Value) -> Value {
    expect_json(
        server.post_json(path, body).send().await.unwrap(),
        StatusCode::OK,
    )
    .await
}

async fn sign_part(server: &TestServer, sign_path: &str) -> Value {
    expect_json(
        server.post_empty(sign_path).send().await.unwrap(),
        StatusCode::OK,
    )
    .await
}

async fn put_signed_part(server: &TestServer, upload_url: &str, bytes: &[u8]) -> String {
    // Browser-like direct PUT: signed URL only, no bearer token and no
    // Content-Type header (reqwest bytes bodies send Content-Length only).
    let resp = server
        .plain
        .put(upload_url)
        .body(bytes.to_vec())
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let etag = header_str(&resp, "etag");
    let text = resp.text().await.unwrap_or_default();
    assert_eq!(status, StatusCode::OK, "signed PUT failed; body: {text}");
    assert!(!etag.is_empty(), "signed PUT must return an ETag header");
    etag
}

async fn complete_multipart(server: &TestServer, complete_path: &str, etag: &str) -> Value {
    expect_json(
        server
            .post_json(
                complete_path,
                json!({"parts": [{"part_number": 1, "etag": etag}]}),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await
}

/// Builds a one-field multipart/form-data body manually (the workspace
/// reqwest build does not enable its multipart feature).
fn multipart_body(field: &str, file_name: &str, mime: &str, bytes: &[u8]) -> (Vec<u8>, String) {
    let boundary = "dantalian-test-boundary-7c3f9a";
    let mut body: Vec<u8> = Vec::new();
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!("Content-Disposition: form-data; name=\"{field}\"; filename=\"{file_name}\"\r\n")
            .as_bytes(),
    );
    body.extend_from_slice(format!("Content-Type: {mime}\r\n\r\n").as_bytes());
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (body, format!("multipart/form-data; boundary={boundary}"))
}

// ---------------------------------------------------------------------------
// A. Health / public probes / auth / processor scope / CSRF
// ---------------------------------------------------------------------------

#[tokio::test]
async fn health_auth_status_and_csrf() {
    let server = start_server().await;

    // Public API health.
    let resp = server.get_public("/api/health").send().await.unwrap();
    assert_eq!(header_str(&resp, "x-content-type-options"), "nosniff");
    let health = expect_json(resp, StatusCode::OK).await;
    assert_eq!(health["ok"], json!(true));
    assert_eq!(health["runtime"], json!("native"));
    assert_eq!(health["profile"], json!("server"));
    assert_eq!(health["storage"], json!("s3"));
    assert_eq!(health["capabilities"]["presigned_multipart"], json!(true));
    assert_eq!(health["capabilities"]["local_upload_limits"], json!(false));
    assert_eq!(health["capabilities"]["media_sync"], json!(false));

    // Minimal public probes, no secrets.
    let healthz = expect_json(
        server.get_public("/healthz").send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(healthz, json!({"ok": true}));
    let readyz = expect_json(
        server.get_public("/readyz").send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(readyz, json!({"ready": true}));
    let version = expect_json(
        server.get_public("/version").send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(version["name"], json!("dantalian"));
    assert_eq!(version["profile"], json!("server"));
    assert!(version["version"].as_str().is_some_and(|v| !v.is_empty()));
    for probe in [&healthz, &readyz, &version] {
        let raw = probe.to_string();
        assert!(!raw.contains(GENERAL_TOKEN), "probe leaked token: {raw}");
        assert!(!raw.contains(PROCESSOR_TOKEN), "probe leaked token: {raw}");
        assert!(!raw.contains(ACCESS_KEY), "probe leaked key: {raw}");
        assert!(!raw.contains(SECRET_KEY), "probe leaked secret: {raw}");
    }

    // Status requires the general token.
    let unauth = expect_json(
        server
            .get_public("/api/system/status")
            .send()
            .await
            .unwrap(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    assert_eq!(unauth["code"], json!("authentication_required"));

    let status = expect_json(
        server.get("/api/system/status").send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["database"]["ok"], json!(true));
    assert_eq!(status["database"]["schema_version"], json!(20));
    assert_eq!(status["migrations"]["current"], json!(20));
    assert_eq!(status["migrations"]["latest"], json!(20));
    assert_eq!(status["migrations"]["up_to_date"], json!(true));
    assert_eq!(status["storage"]["backend"], json!("s3"));
    assert_eq!(status["storage"]["bucket"], json!(BUCKET));
    assert_eq!(status["storage"]["prefix"], json!(PREFIX));
    assert_eq!(status["storage"]["endpoint"], json!(server.fake_endpoint));
    assert_eq!(status["processor"]["configured"], json!(true));
    assert_eq!(status["processor"]["last_seen_at"], Value::Null);
    assert_eq!(status["processor"]["connected"], json!(false));
    let raw_status = status.to_string();
    assert!(!raw_status.contains(ACCESS_KEY), "status leaked access key");
    assert!(!raw_status.contains(SECRET_KEY), "status leaked secret key");
    assert!(!raw_status.contains(GENERAL_TOKEN), "status leaked token");
    assert!(!raw_status.contains(PROCESSOR_TOKEN), "status leaked token");

    // Processor token is forbidden on the general status API.
    let forbidden = expect_json(
        server
            .no_redirect
            .get(server.url("/api/system/status"))
            .bearer_auth(PROCESSOR_TOKEN)
            .send()
            .await
            .unwrap(),
        StatusCode::FORBIDDEN,
    )
    .await;
    assert_eq!(forbidden["code"], json!("processor_token_scope_violation"));

    // Processor claim succeeds (204 when empty) and records a heartbeat.
    let claim_resp = server
        .post_json_processor(
            "/api/internal/audio/jobs/claim",
            json!({"processor_id": "proc-test", "lease_seconds": 60}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(claim_resp.status(), StatusCode::NO_CONTENT);

    let status_after = expect_json(
        server.get("/api/system/status").send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    assert!(
        status_after["processor"]["last_seen_at"].is_string(),
        "processor last_seen_at must be set after claim: {status_after}"
    );
    assert_eq!(status_after["processor"]["connected"], json!(true));

    // General token cannot claim processor jobs.
    let general_claim = expect_json(
        server
            .post_json(
                "/api/internal/audio/jobs/claim",
                json!({"processor_id": "proc-test", "lease_seconds": 60}),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    assert_eq!(
        general_claim["code"],
        json!("processor_authentication_required")
    );

    // Cookie-authenticated state-changing request with a cross-site Origin
    // is rejected by the CSRF check.
    let csrf_body = json!({
        "expected_size": 128,
        "content_type": "application/epub+zip",
        "object_kind": "epub",
        "file_name": "Book.epub"
    });
    let evil = expect_json(
        server
            .no_redirect
            .post(server.url("/api/uploads/multipart/init"))
            .header("Cookie", format!("dantalian_api_token={GENERAL_TOKEN}"))
            .header("Origin", "https://evil.test")
            .json(&csrf_body)
            .send()
            .await
            .unwrap(),
        StatusCode::FORBIDDEN,
    )
    .await;
    assert_eq!(evil["code"], json!("csrf_check_failed"));

    // Same-origin cookie request passes the CSRF check (init succeeds).
    let same_origin = expect_json(
        server
            .no_redirect
            .post(server.url("/api/uploads/multipart/init"))
            .header("Cookie", format!("dantalian_api_token={GENERAL_TOKEN}"))
            .header("Origin", server.base.clone())
            .json(&csrf_body)
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(same_origin["status"], json!("pending"));

    // Bearer requests are not subject to the cookie CSRF check.
    let bearer_evil = server
        .no_redirect
        .post(server.url("/api/uploads/multipart/init"))
        .bearer_auth(GENERAL_TOKEN)
        .header("Origin", "https://evil.test")
        .json(&csrf_body)
        .send()
        .await
        .unwrap();
    assert_ne!(
        bearer_evil.status(),
        StatusCode::FORBIDDEN,
        "bearer request with cross-site Origin must not be CSRF-rejected"
    );
    assert_eq!(bearer_evil.status(), StatusCode::OK);
}

// ---------------------------------------------------------------------------
// B. EPUB presigned multipart through fake S3 + media redirects
// ---------------------------------------------------------------------------

#[tokio::test]
async fn epub_presigned_multipart_and_redirects() {
    let server = start_server().await;
    server.insert_book();

    let payload: Vec<u8> = b"PK fake epub bytes for integration test".to_vec();
    let init = init_multipart(
        &server,
        "/api/uploads/multipart/init",
        json!({
            "expected_size": payload.len(),
            "content_type": "application/epub+zip",
            "object_kind": "epub",
            "file_name": "Book.EPUB"
        }),
    )
    .await;
    let id = init["id"].as_str().unwrap().to_string();
    assert_eq!(id.len(), 32);
    assert!(id.bytes().all(|b| b.is_ascii_hexdigit()), "id: {id}");
    let expected_key = format!("dantalian/epubs/{id}.epub");
    assert_eq!(init["object_key"], json!(expected_key));
    assert_eq!(init["part_size"], json!(8_388_608));
    assert_eq!(init["status"], json!("pending"));
    assert_eq!(init["object_kind"], json!("epub"));

    let signed = sign_part(
        &server,
        &format!("/api/uploads/multipart/{id}/parts/1/sign"),
    )
    .await;
    let upload_url = signed["upload_url"].as_str().unwrap().to_string();
    assert!(
        upload_url.starts_with(&format!(
            "{}/test-bucket/dantalian/epubs/{id}.epub",
            server.fake_endpoint
        )),
        "upload_url: {upload_url}"
    );
    assert!(upload_url.contains("X-Amz-Signature"), "{upload_url}");
    assert!(upload_url.contains("X-Amz-Expires"), "{upload_url}");
    assert_eq!(signed["part_number"], json!(1));
    assert_eq!(signed["expires_in"], json!(600));

    let etag = put_signed_part(&server, &upload_url, &payload).await;

    let completed = complete_multipart(
        &server,
        &format!("/api/uploads/multipart/{id}/complete"),
        &etag,
    )
    .await;
    assert_eq!(completed["status"], json!("complete"));
    assert_eq!(completed["object_key"], json!(expected_key));

    let finalize_body = json!({"session_id": id.clone(), "name": "My Book.epub"});
    let finalized = expect_json(
        server
            .post_json("/api/books/1/files/finalize", finalize_body.clone())
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(finalized["file_hash"], json!(format!("{id}.epub")));
    assert_eq!(finalized["file_name"], json!("My Book.epub"));

    let (stored_bytes, stored_ct) = server.fake_object(&expected_key).unwrap();
    assert_eq!(stored_bytes, payload);
    assert_eq!(stored_ct.as_deref(), Some("application/epub+zip"));

    let book = expect_json(
        server.get("/api/books/1").send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    let files = book["files"].as_array().expect("files array");
    assert!(
        files
            .iter()
            .any(|f| f["file_hash"] == json!(format!("{id}.epub"))
                && f["file_name"] == json!("My Book.epub")),
        "book files: {book}"
    );

    // Second finalize of the same session conflicts.
    let _ = expect_json(
        server
            .post_json("/api/books/1/files/finalize", finalize_body)
            .send()
            .await
            .unwrap(),
        StatusCode::CONFLICT,
    )
    .await;

    // Media redirects (no object existence required for presigning).
    let image_resp = server.get("/images/foo.jpg").send().await.unwrap();
    assert_eq!(image_resp.status(), StatusCode::FOUND);
    let location = header_str(&image_resp, "location");
    assert!(
        location.contains("/test-bucket/dantalian/images/foo.jpg"),
        "{location}"
    );
    assert!(location.contains("X-Amz-Signature"), "{location}");
    assert!(location.contains("X-Amz-Expires=300"), "{location}");
    assert!(
        location.contains("response-content-type=image%2Fjpeg"),
        "{location}"
    );
    assert!(
        location.contains("response-content-disposition="),
        "{location}"
    );
    assert!(location.contains("inline"), "{location}");
    assert_eq!(
        header_str(&image_resp, "cache-control"),
        "private, max-age=240"
    );

    let head_resp = server
        .no_redirect
        .head(server.url("/images/foo.jpg"))
        .bearer_auth(GENERAL_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(head_resp.status(), StatusCode::FOUND);
    let head_location = header_str(&head_resp, "location");
    assert!(head_location.contains("X-Amz-Signature"), "{head_location}");
    assert!(
        head_location.contains("/test-bucket/dantalian/images/foo.jpg"),
        "{head_location}"
    );

    let epub_resp = server
        .get("/epubs/foo.epub?download=1")
        .send()
        .await
        .unwrap();
    assert_eq!(epub_resp.status(), StatusCode::FOUND);
    let epub_location = header_str(&epub_resp, "location");
    assert!(
        epub_location.contains("/test-bucket/dantalian/epubs/foo.epub"),
        "{epub_location}"
    );
    assert!(epub_location.contains("attachment"), "{epub_location}");

    let audio_resp = server.get("/audio/media.flac").send().await.unwrap();
    assert_eq!(audio_resp.status(), StatusCode::FOUND);
    let audio_location = header_str(&audio_resp, "location");
    assert!(
        audio_location.contains("/test-bucket/dantalian/audio/media.flac"),
        "{audio_location}"
    );
    assert!(
        audio_location.contains("X-Amz-Signature"),
        "{audio_location}"
    );
}

// ---------------------------------------------------------------------------
// C. Audio presigned multipart: finalize, per-track paths, abort, mismatch,
//    expiry, and invalid inputs
// ---------------------------------------------------------------------------

async fn audio_upload_flow(
    server: &TestServer,
    init_path: &str,
    sign_template: &str,
    complete_template: &str,
    bytes: &[u8],
    file_name: &str,
) -> (String, Value) {
    let init = init_multipart(
        server,
        init_path,
        json!({
            "expected_size": bytes.len(),
            "content_type": "audio/flac",
            "object_kind": "audio",
            "file_name": file_name
        }),
    )
    .await;
    let id = init["id"].as_str().unwrap().to_string();
    let signed = sign_part(server, &sign_template.replace("{id}", &id)).await;
    let upload_url = signed["upload_url"].as_str().unwrap().to_string();
    assert!(upload_url.contains("X-Amz-Signature"), "{upload_url}");
    let etag = put_signed_part(server, &upload_url, bytes).await;
    let completed =
        complete_multipart(server, &complete_template.replace("{id}", &id), &etag).await;
    assert_eq!(completed["status"], json!("complete"));
    (id, init)
}

#[tokio::test]
async fn audio_presigned_multipart_abort_mismatch_and_expiry() {
    let server = start_server().await;
    server.insert_cd();
    server.insert_cd_track();

    let payload: Vec<u8> = (0u16..5000).map(|i| (i % 251) as u8).collect();

    // Generic sign/complete paths after a per-track init.
    let (id1, init1) = audio_upload_flow(
        &server,
        "/api/cds/1/tracks/1/audio/multipart",
        "/api/uploads/multipart/{id}/parts/1/sign",
        "/api/uploads/multipart/{id}/complete",
        &payload,
        "chapter.flac",
    )
    .await;
    assert_eq!(
        init1["object_key"],
        json!(format!("dantalian/audio/{id1}.flac"))
    );

    let finalized = expect_json(
        server
            .post_json(
                "/api/cds/1/tracks/1/audio/finalize",
                json!({"session_id": id1.clone(), "name": "chapter.flac"}),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(finalized["file_hash"], json!(id1.clone()));
    assert_eq!(finalized["file_name"], json!("chapter.flac"));

    let (stored_bytes, stored_ct) = server
        .fake_object(&format!("dantalian/audio/{id1}.flac"))
        .unwrap();
    assert_eq!(stored_bytes, payload);
    assert_eq!(stored_ct.as_deref(), Some("audio/flac"));

    let tracks = expect_json(
        server.get("/api/cds/1/tracks").send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    let track = tracks
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == json!(1))
        .expect("track 1 in list");
    assert_eq!(track["file_hash"], json!(id1.clone()));
    assert_eq!(track["file_name"], json!("chapter.flac"));

    // Per-track sign/complete paths on a second upload.
    let payload2: Vec<u8> = (0u16..3000).map(|i| (i % 241) as u8).collect();
    let (_id2, _init2) = audio_upload_flow(
        &server,
        "/api/cds/1/tracks/1/audio/multipart",
        "/api/cds/1/tracks/1/audio/multipart/{id}/parts/1/sign",
        "/api/cds/1/tracks/1/audio/multipart/{id}/complete",
        &payload2,
        "chapter2.flac",
    )
    .await;

    // Abort flow.
    let abort_init = init_multipart(
        &server,
        "/api/uploads/multipart/init",
        json!({
            "expected_size": 64,
            "content_type": "audio/flac",
            "object_kind": "audio",
            "file_name": "abort.flac"
        }),
    )
    .await;
    let abort_id = abort_init["id"].as_str().unwrap().to_string();
    let abort_session = server
        .state
        .db
        .get_multipart_session(&abort_id)
        .unwrap()
        .expect("abort session stored");
    let abort_signed = sign_part(
        &server,
        &format!("/api/uploads/multipart/{abort_id}/parts/1/sign"),
    )
    .await;
    let _ = put_signed_part(
        &server,
        abort_signed["upload_url"].as_str().unwrap(),
        &vec![3u8; 64],
    )
    .await;
    assert!(server.fake_upload_exists(&abort_session.provider_upload_id));

    let abort_resp = server
        .delete(&format!("/api/uploads/multipart/{abort_id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(abort_resp.status(), StatusCode::NO_CONTENT);
    assert!(!server.fake_upload_exists(&abort_session.provider_upload_id));
    let aborted = server
        .state
        .db
        .get_multipart_session(&abort_id)
        .unwrap()
        .unwrap();
    assert_eq!(aborted.status, "aborted");

    let abort_again = server
        .delete(&format!("/api/uploads/multipart/{abort_id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(abort_again.status(), StatusCode::CONFLICT);

    // Metadata mismatch: expected one byte more than the uploaded part.
    let mismatch_init = init_multipart(
        &server,
        "/api/uploads/multipart/init",
        json!({
            "expected_size": payload.len() + 1,
            "content_type": "audio/flac",
            "object_kind": "audio",
            "file_name": "mismatch.flac"
        }),
    )
    .await;
    let mismatch_id = mismatch_init["id"].as_str().unwrap().to_string();
    let mismatch_key = mismatch_init["object_key"].as_str().unwrap().to_string();
    let mismatch_signed = sign_part(
        &server,
        &format!("/api/uploads/multipart/{mismatch_id}/parts/1/sign"),
    )
    .await;
    let mismatch_etag = put_signed_part(
        &server,
        mismatch_signed["upload_url"].as_str().unwrap(),
        &payload,
    )
    .await;
    let mismatch_complete = server
        .post_json(
            &format!("/api/uploads/multipart/{mismatch_id}/complete"),
            json!({"parts": [{"part_number": 1, "etag": mismatch_etag}]}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(mismatch_complete.status(), StatusCode::CONFLICT);
    assert!(
        server.fake_object(&mismatch_key).is_none(),
        "mismatched object must not remain in storage"
    );
    let failed_session = server
        .state
        .db
        .get_multipart_session(&mismatch_id)
        .unwrap()
        .unwrap();
    assert_eq!(failed_session.status, "failed");

    let recomplete = server
        .post_json(
            &format!("/api/uploads/multipart/{mismatch_id}/complete"),
            json!({"parts": [{"part_number": 1, "etag": mismatch_etag}]}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(recomplete.status(), StatusCode::CONFLICT);

    // Expiry: age the session, then run the real cleanup entry point.
    let expiry_init = init_multipart(
        &server,
        "/api/uploads/multipart/init",
        json!({
            "expected_size": 128,
            "content_type": "audio/flac",
            "object_kind": "audio",
            "file_name": "expiry.flac"
        }),
    )
    .await;
    let expiry_id = expiry_init["id"].as_str().unwrap().to_string();
    let expiry_session = server
        .state
        .db
        .get_multipart_session(&expiry_id)
        .unwrap()
        .unwrap();
    server.exec_sql(&format!(
        "UPDATE multipart_uploads SET created_at = '1000' WHERE id = '{expiry_id}'"
    ));
    let expired_count = dantalian::api::multipart::cleanup_expired_sessions(&server.state)
        .await
        .unwrap();
    assert!(expired_count >= 1, "expected at least one expired session");
    assert!(!server.fake_upload_exists(&expiry_session.provider_upload_id));
    let expired_session = server
        .state
        .db
        .get_multipart_session(&expiry_id)
        .unwrap()
        .unwrap();
    // NOTE: mark_multipart_expired transitions pending/uploading to
    // "failed" (there is no "expired" status), so the cleaned session is
    // failed rather than aborted. Asserting the implemented contract.
    assert_eq!(expired_session.status, "failed");

    // Invalid init inputs and session ids.
    let bad_ext = server
        .post_json(
            "/api/uploads/multipart/init",
            json!({
                "expected_size": 10,
                "content_type": "application/epub+zip",
                "object_kind": "epub",
                "file_name": "Book.exe"
            }),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(bad_ext.status(), StatusCode::BAD_REQUEST);

    let bad_ct = server
        .post_json(
            "/api/uploads/multipart/init",
            json!({
                "expected_size": 10,
                "content_type": "text/html",
                "object_kind": "audio",
                "file_name": "x.flac"
            }),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(bad_ct.status(), StatusCode::BAD_REQUEST);

    let zero_size = server
        .post_json(
            "/api/uploads/multipart/init",
            json!({
                "expected_size": 0,
                "content_type": "application/epub+zip",
                "object_kind": "epub",
                "file_name": "Book.epub"
            }),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(zero_size.status(), StatusCode::BAD_REQUEST);

    let bad_sign_id = server
        .post_empty("/api/uploads/multipart/nope/parts/1/sign")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_sign_id.status(), StatusCode::BAD_REQUEST);

    let unknown_id = "a".repeat(32);
    let unknown_sign = server
        .post_empty(&format!("/api/uploads/multipart/{unknown_id}/parts/1/sign"))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown_sign.status(), StatusCode::NOT_FOUND);

    let unknown_complete = server
        .post_json(
            &format!("/api/uploads/multipart/{unknown_id}/complete"),
            json!({"parts": [{"part_number": 1, "etag": "x"}]}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(unknown_complete.status(), StatusCode::NOT_FOUND);
}

// ---------------------------------------------------------------------------
// D. Playback, Range/seek, fallback, and data-saver enqueue
// ---------------------------------------------------------------------------

#[tokio::test]
async fn playback_range_fallback_and_data_saver() {
    let server = start_server().await;
    server.insert_cd();
    server.exec_sql(
        "INSERT INTO tracks(id, cd_id, disc_number, track_number, title, file_hash, file_name) VALUES(1, 1, 1, 1, 'media track', 'media', 'media.flac')",
    );
    server.exec_sql(
        "INSERT INTO tracks(id, cd_id, disc_number, track_number, title, file_hash, file_name) VALUES(2, 1, 1, 2, 'legacy track', 'legacy', 'legacy.flac')",
    );

    let original: Vec<u8> = (0u16..256).map(|i| i as u8).collect();
    let opus: Vec<u8> = (0u8..100).collect();
    server.seed_object("dantalian/audio/media.flac", original, "audio/flac");
    server.seed_object(
        "dantalian/audio/encoded/opus/media.opus",
        opus.clone(),
        "audio/ogg",
    );
    server.seed_object("dantalian/audio/legacy.flac", vec![42u8; 48], "audio/flac");

    let playability = expect_json(
        server
            .get("/api/audio/playability/media.flac?ext=flac")
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(playability["original"]["available"], json!(true));
    assert_eq!(playability["original"]["size_bytes"], json!(256));
    assert_eq!(playability["opus"]["available"], json!(true));
    assert_eq!(playability["opus"]["size_bytes"], json!(100));
    assert_eq!(playability["aac"]["available"], json!(false));
    assert_eq!(playability["preferred_format"], json!("opus"));

    // Encoded stream redirects to the opus object in fake S3.
    let stream_resp = server
        .get("/api/audio/stream/media.flac?ext=flac&format=opus")
        .send()
        .await
        .unwrap();
    assert_eq!(stream_resp.status(), StatusCode::FOUND);
    let location = header_str(&stream_resp, "location");
    assert!(
        location.contains("/test-bucket/dantalian/audio/encoded/opus/media.opus"),
        "{location}"
    );
    assert!(location.contains("X-Amz-Signature"), "{location}");
    let location_path = location.split('?').next().unwrap();
    assert!(
        location_path.ends_with("/audio/encoded/opus/media.opus"),
        "{location}"
    );

    // Range request against the signed URL (no app auth needed).
    let range_resp = server
        .plain
        .get(&location)
        .header("Range", "bytes=10-19")
        .send()
        .await
        .unwrap();
    assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(header_str(&range_resp, "content-range"), "bytes 10-19/100");
    assert_eq!(header_str(&range_resp, "accept-ranges"), "bytes");
    assert_eq!(header_str(&range_resp, "content-length"), "10");
    let range_body = range_resp.bytes().await.unwrap();
    assert_eq!(range_body.as_ref(), &(10u8..=19).collect::<Vec<u8>>());

    // HEAD on the signed URL reports the full size.
    let head_resp = server.plain.head(&location).send().await.unwrap();
    assert_eq!(head_resp.status(), StatusCode::OK);
    assert_eq!(header_str(&head_resp, "content-length"), "100");

    // Missing encoded variant falls back to the original object.
    let fallback_resp = server
        .get("/api/audio/stream/legacy?format=opus")
        .send()
        .await
        .unwrap();
    assert_eq!(fallback_resp.status(), StatusCode::FOUND);
    let fallback_location = header_str(&fallback_resp, "location");
    assert!(
        fallback_location.contains("/audio/legacy.flac"),
        "{fallback_location}"
    );
    assert!(
        !fallback_location.contains("/encoded/"),
        "{fallback_location}"
    );

    // Direct /audio/{hash} resolves the extension from the DB file_name.
    let direct_resp = server.get("/audio/legacy").send().await.unwrap();
    assert_eq!(direct_resp.status(), StatusCode::FOUND);
    let direct_location = header_str(&direct_resp, "location");
    assert!(
        direct_location.contains("/audio/legacy.flac"),
        "{direct_location}"
    );
    assert!(!direct_location.contains("/encoded/"), "{direct_location}");

    // Enabling the data saver enqueues missing-variant jobs on playability.
    let settings = HashMap::from([
        ("audio.data_saver.enabled".to_string(), "true".to_string()),
        (
            "audio.data_saver.extensions".to_string(),
            "flac".to_string(),
        ),
    ]);
    server.state.db.set_settings(&settings).unwrap();
    let _ = expect_json(
        server
            .get("/api/audio/playability/media.flac?ext=flac")
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    let counts = server.state.db.audio_job_counts().unwrap();
    assert!(
        counts.queued >= 1,
        "expected a queued data-saver job, counts: {:?}",
        counts
    );
    let jobs = server.state.db.list_audio_jobs(20).unwrap();
    assert!(
        jobs.iter()
            .any(|job| job.output_object_key.ends_with("media.aac")),
        "expected an aac data-saver job for media: {jobs:?}"
    );
}

// ---------------------------------------------------------------------------
// E. Persistent audio jobs API end-to-end (lease, retry, recovery)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn audio_jobs_lifecycle() {
    let server = start_server().await;
    server.seed_object("dantalian/audio/source.flac", vec![9u8, 8, 7], "audio/flac");

    let create_job = |output: &str, idem: &str| {
        json!({
            "input_object_key": "dantalian/audio/source.flac",
            "output_object_key": output,
            "codec": "opus",
            "bitrate_kbps": 192,
            "idempotency_key": idem
        })
    };
    let claim_body = json!({"processor_id": "proc-test", "lease_seconds": 60});

    // Submit, idempotent replay, and conflicts.
    let job1 = expect_json(
        server
            .post_json(
                "/api/audio/jobs",
                create_job("dantalian/audio/encoded/opus/source.opus", "k1"),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(job1["status"], json!("queued"));
    let job1_id = job1["id"].as_str().unwrap().to_string();
    assert_eq!(job1_id.len(), 32);

    let replay = expect_json(
        server
            .post_json(
                "/api/audio/jobs",
                create_job("dantalian/audio/encoded/opus/source.opus", "k1"),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(replay["id"], json!(job1_id.clone()));

    let same_key_diff_output = server
        .post_json(
            "/api/audio/jobs",
            create_job("dantalian/audio/encoded/opus/source2.opus", "k1"),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(same_key_diff_output.status(), StatusCode::CONFLICT);

    let same_output_diff_key = server
        .post_json(
            "/api/audio/jobs",
            create_job("dantalian/audio/encoded/opus/source.opus", "k-other"),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(same_output_diff_key.status(), StatusCode::CONFLICT);

    // Claim by processor; second claim finds nothing; general token rejected.
    let claim1 = expect_json(
        server
            .post_json_processor("/api/internal/audio/jobs/claim", claim_body.clone())
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(claim1["job"]["id"], json!(job1_id.clone()));
    assert_eq!(claim1["job"]["status"], json!("running"));
    assert_eq!(claim1["job"]["attempt_count"], json!(1));
    let token1 = claim1["lease_token"].as_str().unwrap().to_string();
    assert!(!token1.is_empty());

    let second_claim = server
        .post_json_processor("/api/internal/audio/jobs/claim", claim_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(second_claim.status(), StatusCode::NO_CONTENT);

    let general_claim = server
        .post_json("/api/internal/audio/jobs/claim", claim_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(general_claim.status(), StatusCode::UNAUTHORIZED);

    // Renew works with the right token and conflicts with a wrong one.
    let renewed = expect_json(
        server
            .post_json_processor(
                "/api/internal/audio/jobs/renew",
                json!({"claim": claim1.clone(), "lease_seconds": 60}),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(renewed["lease_token"], claim1["lease_token"]);

    let mut wrong_claim = claim1.clone();
    wrong_claim["lease_token"] = json!("wrong-lease-token");
    let wrong_renew = server
        .post_json_processor(
            "/api/internal/audio/jobs/renew",
            json!({"claim": wrong_claim, "lease_seconds": 60}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_renew.status(), StatusCode::CONFLICT);

    // Complete requires the output object to exist in storage.
    let complete_missing = server
        .post_json_processor(
            "/api/internal/audio/jobs/complete",
            json!({"claim": claim1.clone()}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(complete_missing.status(), StatusCode::NOT_FOUND);

    server.seed_object(
        "dantalian/audio/encoded/opus/source.opus",
        vec![1u8, 2, 3],
        "audio/ogg",
    );
    let completed = expect_json(
        server
            .post_json_processor(
                "/api/internal/audio/jobs/complete",
                json!({"claim": claim1.clone()}),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(completed["status"], json!("completed"));
    assert_eq!(completed["output_size_bytes"], json!(3));

    let stale_complete = server
        .post_json_processor(
            "/api/internal/audio/jobs/complete",
            json!({"claim": claim1.clone()}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(stale_complete.status(), StatusCode::CONFLICT);

    // Retryable failures: queued, queued, then failed at max attempts.
    let job2 = expect_json(
        server
            .post_json(
                "/api/audio/jobs",
                create_job("dantalian/audio/encoded/opus/retry.opus", "k2"),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::ACCEPTED,
    )
    .await;
    let job2_id = job2["id"].as_str().unwrap().to_string();

    let failure = json!({
        "error_summary": "boom",
        "retryable": true,
        "backoff_seconds": 0
    });
    let mut claim2 = expect_json(
        server
            .post_json_processor("/api/internal/audio/jobs/claim", claim_body.clone())
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(claim2["job"]["id"], json!(job2_id.clone()));
    assert_eq!(claim2["job"]["attempt_count"], json!(1));

    let after_fail1 = expect_json(
        server
            .post_json_processor(
                "/api/internal/audio/jobs/fail",
                json!({"claim": claim2.clone(), "failure": failure.clone()}),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(after_fail1["status"], json!("queued"));

    claim2 = expect_json(
        server
            .post_json_processor("/api/internal/audio/jobs/claim", claim_body.clone())
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(claim2["job"]["attempt_count"], json!(2));
    let after_fail2 = expect_json(
        server
            .post_json_processor(
                "/api/internal/audio/jobs/fail",
                json!({"claim": claim2.clone(), "failure": failure.clone()}),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(after_fail2["status"], json!("queued"));

    claim2 = expect_json(
        server
            .post_json_processor("/api/internal/audio/jobs/claim", claim_body.clone())
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(claim2["job"]["attempt_count"], json!(3));
    let after_fail3 = expect_json(
        server
            .post_json_processor(
                "/api/internal/audio/jobs/fail",
                json!({"claim": claim2.clone(), "failure": failure.clone()}),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(after_fail3["status"], json!("failed"));

    // General retry requeues the failed job with attempts reset, then a
    // processor claim picks it up again (and we complete it to tidy up).
    let retried = expect_json(
        server
            .post_empty(&format!("/api/audio/jobs/{job2_id}/retry"))
            .send()
            .await
            .unwrap(),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(retried["status"], json!("queued"));
    assert_eq!(retried["attempt_count"], json!(0));

    let claim2_retry = expect_json(
        server
            .post_json_processor("/api/internal/audio/jobs/claim", claim_body.clone())
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(claim2_retry["job"]["id"], json!(job2_id.clone()));
    assert_eq!(claim2_retry["job"]["attempt_count"], json!(1));
    server.seed_object(
        "dantalian/audio/encoded/opus/retry.opus",
        vec![5u8],
        "audio/ogg",
    );
    let job2_done = expect_json(
        server
            .post_json_processor(
                "/api/internal/audio/jobs/complete",
                json!({"claim": claim2_retry}),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(job2_done["status"], json!("completed"));

    // Expired lease recovery: expire job3, old claim is rejected everywhere,
    // and a fresh claim recovers the same job with a new lease token.
    let job3 = expect_json(
        server
            .post_json(
                "/api/audio/jobs",
                create_job("dantalian/audio/encoded/opus/expired.opus", "k3"),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::ACCEPTED,
    )
    .await;
    let job3_id = job3["id"].as_str().unwrap().to_string();
    let claim3 = expect_json(
        server
            .post_json_processor("/api/internal/audio/jobs/claim", claim_body.clone())
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(claim3["job"]["id"], json!(job3_id.clone()));
    assert_eq!(claim3["job"]["attempt_count"], json!(1));
    let old_token = claim3["lease_token"].as_str().unwrap().to_string();

    server.exec_sql(&format!(
        "UPDATE audio_jobs SET lease_until = '1' WHERE id = '{job3_id}'"
    ));

    let old_renew = server
        .post_json_processor(
            "/api/internal/audio/jobs/renew",
            json!({"claim": claim3.clone(), "lease_seconds": 60}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(old_renew.status(), StatusCode::CONFLICT);

    // Seed the output so the stale complete reaches the lease check (409)
    // instead of the missing-object check (404).
    server.seed_object(
        "dantalian/audio/encoded/opus/expired.opus",
        vec![4u8, 5],
        "audio/ogg",
    );
    let old_complete = server
        .post_json_processor(
            "/api/internal/audio/jobs/complete",
            json!({"claim": claim3.clone()}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(old_complete.status(), StatusCode::CONFLICT);

    let claim3_recovered = expect_json(
        server
            .post_json_processor("/api/internal/audio/jobs/claim", claim_body.clone())
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(claim3_recovered["job"]["id"], json!(job3_id.clone()));
    assert_eq!(claim3_recovered["job"]["attempt_count"], json!(2));
    assert_ne!(
        claim3_recovered["lease_token"].as_str().unwrap(),
        old_token.as_str()
    );

    let old_fail = server
        .post_json_processor(
            "/api/internal/audio/jobs/fail",
            json!({"claim": claim3.clone(), "failure": failure.clone()}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(old_fail.status(), StatusCode::CONFLICT);

    let job3_done = expect_json(
        server
            .post_json_processor(
                "/api/internal/audio/jobs/complete",
                json!({"claim": claim3_recovered}),
            )
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(job3_done["status"], json!("completed"));

    // Invalid and unknown job ids.
    let bad_id = server
        .get("/api/audio/jobs/not-a-valid-id")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_id.status(), StatusCode::BAD_REQUEST);

    let unknown = server
        .get(&format!("/api/audio/jobs/{}", "0".repeat(32)))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), StatusCode::NOT_FOUND);

    // Final queue counts via the status endpoint: all three jobs completed.
    let status = expect_json(
        server.get("/api/system/status").send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["audio_jobs"]["completed"], json!(3));
    assert_eq!(status["audio_jobs"]["queued"], json!(0));
    assert_eq!(status["audio_jobs"]["running"], json!(0));
    assert_eq!(status["audio_jobs"]["failed"], json!(0));
}

// ---------------------------------------------------------------------------
// F. Direct small uploads (Server profile): cover image and track audio
// ---------------------------------------------------------------------------

#[tokio::test]
async fn direct_small_uploads_cover_and_audio() {
    let server = start_server().await;
    server.insert_book();
    server.insert_cd();
    server.insert_cd_track();

    // Cover: multipart field cover with PNG bytes.
    let mut png: Vec<u8> = vec![0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10];
    png.extend_from_slice(b"fake png payload");
    let (cover_body, cover_ct) = multipart_body("cover", "cover.png", "image/png", &png);
    let cover = expect_json(
        server
            .no_redirect
            .post(server.url("/api/books/1/cover"))
            .bearer_auth(GENERAL_TOKEN)
            .header("Content-Type", cover_ct)
            .body(cover_body)
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    let cover_url = cover["cover_url"].as_str().unwrap().to_string();
    assert!(cover_url.ends_with(".png"), "{cover_url}");
    let (cover_bytes, _cover_ct) = server
        .fake_object(&format!("dantalian/images/{cover_url}"))
        .unwrap();
    assert_eq!(cover_bytes, png);

    let cover_redirect = server
        .get(&format!("/images/{cover_url}"))
        .send()
        .await
        .unwrap();
    assert_eq!(cover_redirect.status(), StatusCode::FOUND);
    assert!(
        header_str(&cover_redirect, "location").contains(&cover_url),
        "cover redirect must target the stored image"
    );

    // Track audio: tiny (not valid) mp3 bytes upload through staging to S3.
    let tiny: Vec<u8> = b"tiny fake mp3 bytes for direct upload".to_vec();
    let (audio_body, audio_ct) = multipart_body("audio", "tiny.mp3", "audio/mpeg", &tiny);
    let uploaded = expect_json(
        server
            .no_redirect
            .post(server.url("/api/cds/1/tracks/1/audio"))
            .bearer_auth(GENERAL_TOKEN)
            .header("Content-Type", audio_ct)
            .body(audio_body)
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    let file_hash = uploaded["file_hash"].as_str().unwrap().to_string();
    assert!(file_hash.ends_with(".mp3"), "{file_hash}");
    assert_eq!(uploaded["file_name"], json!("tiny.mp3"));
    let (audio_bytes, _audio_ct) = server
        .fake_object(&format!("dantalian/audio/{file_hash}"))
        .unwrap();
    assert_eq!(audio_bytes, tiny);

    let tracks = expect_json(
        server.get("/api/cds/1/tracks").send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    let track = tracks
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == json!(1))
        .expect("track 1 in list");
    assert_eq!(track["file_hash"], json!(file_hash));
}
