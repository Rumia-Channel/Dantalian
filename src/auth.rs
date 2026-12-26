//! Native サーバーの認証。
//!
//! Worker (`worker/src/auth.rs`) と同じ資格情報形式
//! (`Authorization: Bearer` または `dantalian_api_token` Cookie) を受け付ける。
//! 加えて Server プロファイル向けの Audio Processor 専用トークン
//! (`DANTALIAN_PROCESSOR_TOKEN`) を内部ジョブ API に限定し、管理 API では
//! 受理しない。Cookie 認証の状態変更リクエストには Origin / Fetch Metadata に
//! よる CSRF 検査を行う。

use axum::{
    extract::{Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};

pub const TOKEN_ENV: &str = "DANTALIAN_API_TOKEN";
pub const PROCESSOR_TOKEN_ENV: &str = "DANTALIAN_PROCESSOR_TOKEN";
pub const PUBLIC_ORIGIN_ENV: &str = "DANTALIAN_PUBLIC_ORIGIN";
pub const TRUST_PROXY_ENV: &str = "DANTALIAN_TRUST_PROXY";
pub const COOKIE_NAME: &str = "dantalian_api_token";
const INTERNAL_AUDIO_PREFIX: &str = "/api/internal/audio/jobs/";
const INTERNAL_AUDIO_POOL_PREFIX: &str = "/api/internal/audio/jobs";

#[derive(Clone, Default)]
pub struct AuthConfig {
    token: Option<String>,
    processor_token: Option<String>,
    public_origin: Option<String>,
    trust_proxy: bool,
}

impl std::fmt::Debug for AuthConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AuthConfig")
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .field(
                "processor_token",
                &self.processor_token.as_ref().map(|_| "<redacted>"),
            )
            .field("public_origin", &self.public_origin)
            .field("trust_proxy", &self.trust_proxy)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SuppliedCredential {
    Bearer(String),
    Cookie(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AuthDecision {
    Allow,
    Reject,
}

impl AuthConfig {
    pub fn new(token: Option<String>) -> Self {
        let token = normalize_secret(token);
        Self {
            token,
            ..Self::default()
        }
    }

    /// 主トークンのみを指定した設定（テスト・既存呼び出し互換）。
    pub fn with_processor_token(mut self, processor_token: Option<String>) -> Self {
        self.processor_token = normalize_secret(processor_token);
        self
    }

    /// 環境変数から設定を読む。`*_FILE` による秘密情報ファイル読み込みにも対応。
    pub fn from_env() -> Self {
        let public_origin = std::env::var(PUBLIC_ORIGIN_ENV)
            .ok()
            .map(|value| value.trim().trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty());
        let trust_proxy = std::env::var(TRUST_PROXY_ENV)
            .map(|value| {
                matches!(
                    value.trim().to_ascii_lowercase().as_str(),
                    "1" | "true" | "yes" | "on"
                )
            })
            .unwrap_or(false);
        Self {
            token: read_secret_env(TOKEN_ENV),
            processor_token: read_secret_env(PROCESSOR_TOKEN_ENV),
            public_origin,
            trust_proxy,
        }
    }

    /// 認証が必須かどうか。トークンが設定されていれば必須。
    pub fn required(&self) -> bool {
        self.token.is_some()
    }

    pub fn processor_token_configured(&self) -> bool {
        self.processor_token.is_some()
    }

    pub fn public_origin(&self) -> Option<&str> {
        self.public_origin.as_deref()
    }

    pub fn trust_proxy(&self) -> bool {
        self.trust_proxy
    }

    fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }

    /// 管理 API トークンと Processor トークンが設定されている場合は別値であること。
    pub fn validate_distinct_tokens(&self) -> Result<(), String> {
        if let (Some(api), Some(processor)) =
            (self.token.as_deref(), self.processor_token.as_deref())
        {
            if constant_time_equal(api, processor) {
                return Err(
                    "DANTALIAN_API_TOKEN and DANTALIAN_PROCESSOR_TOKEN must be different values"
                        .to_string(),
                );
            }
        }
        Ok(())
    }

    /// Server プロファイル起動時の設定検証。
    /// 管理 API トークンと Processor トークンは必須かつ別値でなければならない。
    pub fn validate_server(&self) -> Result<(), String> {
        let _api = self.token.as_deref().ok_or_else(|| {
            "Server profile requires DANTALIAN_API_TOKEN (or DANTALIAN_API_TOKEN_FILE)".to_string()
        })?;
        let _processor = self.processor_token.as_deref().ok_or_else(|| {
            "Server profile requires DANTALIAN_PROCESSOR_TOKEN (or DANTALIAN_PROCESSOR_TOKEN_FILE)".to_string()
        })?;
        self.validate_distinct_tokens()?;
        if let Some(origin) = self.public_origin.as_deref() {
            validate_origin(origin)?;
        }
        Ok(())
    }
}

fn normalize_secret(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn read_secret_env(name: &str) -> Option<String> {
    if let Some(value) = normalize_secret(std::env::var(name).ok()) {
        return Some(value);
    }
    let file_name = format!("{name}_FILE");
    let path = std::env::var(&file_name).ok()?;
    let path = path.trim();
    if path.is_empty() {
        return None;
    }
    match std::fs::read_to_string(path) {
        Ok(value) => normalize_secret(Some(value)),
        Err(error) => {
            tracing::error!(env = %file_name, "could not read secret file: {error}");
            None
        }
    }
}

fn validate_origin(value: &str) -> Result<(), String> {
    let lower = value.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .ok_or_else(|| "DANTALIAN_PUBLIC_ORIGIN must be an http(s) origin".to_string())?;
    let rest = rest.trim_end_matches('/');
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest.chars().any(char::is_whitespace)
    {
        return Err(
            "DANTALIAN_PUBLIC_ORIGIN must not include a path, query, userinfo, or whitespace"
                .to_string(),
        );
    }
    Ok(())
}

/// 認証が必要なパスか。静的アセットはログイン画面を表示するため公開する。
pub fn requires_auth(path: &str) -> bool {
    path.starts_with("/api/")
        || path.starts_with("/audio/")
        || path.starts_with("/images/")
        || path.starts_with("/epubs/")
}

/// 公開 Health Check API。
fn is_public_api_path(path: &str) -> bool {
    path == "/api/health"
}

/// Audio Processor 専用の内部ジョブ API か。
pub fn is_internal_audio_api(path: &str) -> bool {
    path == INTERNAL_AUDIO_POOL_PREFIX
        || path.starts_with(INTERNAL_AUDIO_PREFIX)
        || path == "/api/internal/audio/jobs/claim"
        || path.starts_with("/api/internal/audio/jobs/")
}
// Compatibility alias for older callers/tests that referenced only the per-job boundary.
pub fn is_internal_audio_job_path(path: &str) -> bool {
    path == INTERNAL_AUDIO_POOL_PREFIX || path.starts_with(INTERNAL_AUDIO_PREFIX)
}

fn constant_time_equal(left: &str, right: &str) -> bool {
    let mut difference = left.len() ^ right.len();
    for (left, right) in left.bytes().zip(right.bytes()) {
        difference |= usize::from(left ^ right);
    }
    difference == 0
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = (bytes[index + 1] as char).to_digit(16)?;
            let low = (bytes[index + 2] as char).to_digit(16)?;
            decoded.push((high * 16 + low) as u8);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
}

fn cookie_value(cookie_header: &str, name: &str) -> Option<String> {
    cookie_header.split(';').find_map(|part| {
        let (key, value) = part.trim().split_once('=')?;
        (key == name).then(|| {
            let value = value.trim();
            if value.contains('%') {
                percent_decode(value).unwrap_or_else(|| value.to_string())
            } else {
                value.to_string()
            }
        })
    })
}

fn bearer_value(authorization: &str) -> Option<&str> {
    let (scheme, token) = authorization.split_once(' ')?;
    scheme
        .eq_ignore_ascii_case("bearer")
        .then_some(token.trim())
        .filter(|token| !token.is_empty())
}

fn supplied_credential(request: &Request) -> Option<SuppliedCredential> {
    if let Some(value) = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(bearer_value)
    {
        return Some(SuppliedCredential::Bearer(value.to_string()));
    }
    request
        .headers()
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .and_then(|header| cookie_value(header, COOKIE_NAME))
        .map(SuppliedCredential::Cookie)
}

fn decision(config: &AuthConfig, request: &Request) -> AuthDecision {
    let Some(token) = config.token() else {
        return AuthDecision::Allow;
    };
    match supplied_credential(request) {
        Some(SuppliedCredential::Bearer(value)) if constant_time_equal(&value, token) => {
            AuthDecision::Allow
        }
        Some(SuppliedCredential::Cookie(value)) if constant_time_equal(&value, token) => {
            AuthDecision::Allow
        }
        _ => AuthDecision::Reject,
    }
}

fn is_valid_processor_bearer(config: &AuthConfig, request: &Request) -> bool {
    let Some(expected) = config.processor_token.as_deref() else {
        return false;
    };
    matches!(
        supplied_credential(request),
        Some(SuppliedCredential::Bearer(value)) if constant_time_equal(&value, expected)
    )
}

fn json_error(status: StatusCode, code: &'static str, error: &'static str) -> Response {
    let mut response = (
        status,
        axum::Json(serde_json::json!({ "error": error, "code": code })),
    )
        .into_response();
    if status == StatusCode::UNAUTHORIZED {
        response
            .headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    }
    response
}

fn unauthorized() -> Response {
    json_error(
        StatusCode::UNAUTHORIZED,
        "authentication_required",
        "authentication required",
    )
}

/// Origin (scheme://host[:port]) から正規化 authority を取り出す。
fn origin_authority(origin: &str) -> Option<(&str, String)> {
    let trimmed = origin.trim();
    let lower = trimmed.to_ascii_lowercase();
    let (scheme, rest) = if let Some(rest) = lower.strip_prefix("https://") {
        ("https", rest)
    } else if let Some(rest) = lower.strip_prefix("http://") {
        ("http", rest)
    } else {
        return None;
    };
    let authority_raw = rest.split('/').next()?.trim();
    if authority_raw.is_empty()
        || authority_raw.contains('@')
        || authority_raw.contains('?')
        || authority_raw.contains('#')
        || authority_raw.chars().any(char::is_whitespace)
    {
        return None;
    }
    let authority = normalize_origin_authority(scheme, authority_raw);
    Some((scheme, authority))
}

fn normalize_origin_authority(_scheme: &str, authority: &str) -> String {
    let lower = authority.to_ascii_lowercase();
    match lower.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') && matches!(port, "80" | "443") => {
            host.trim_end_matches('.').to_string()
        }
        _ => lower.trim_end_matches('.').to_string(),
    }
}

fn request_authority(request: &Request, config: &AuthConfig) -> Option<String> {
    if config.trust_proxy {
        if let Some(value) = request
            .headers()
            .get("x-forwarded-host")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(',').next())
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return Some(normalize_origin_authority("https", value));
        }
        if let Some(value) = request
            .headers()
            .get("x-forwarded-proto")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(',').next())
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            // authority normalization below is scheme-insensitive for default ports
            let _ = value;
        }
    }
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| {
            request
                .uri()
                .authority()
                .map(|value| value.as_str().to_string())
        })?;
    Some(normalize_origin_authority("https", &host))
}

/// Cookie 認証の状態変更リクエストで Origin/Fetch Metadata を検査する。
pub fn csrf_check(request: &Request, config: &AuthConfig) -> bool {
    let headers = request.headers();
    if let Some(site) = headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .map(str::to_ascii_lowercase)
    {
        if site == "cross-site" {
            return false;
        }
    }
    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return true;
    };
    let Some((scheme, origin_authority_value)) = origin_authority(origin) else {
        return false;
    };
    if let Some(public_origin) = config.public_origin.as_deref() {
        let Some((public_scheme, public_authority)) = origin_authority(public_origin) else {
            return false;
        };
        return origin_authority_value == public_authority && scheme == public_scheme;
    }
    request_authority(request, config)
        .map(|host| host == origin_authority_value)
        .unwrap_or(false)
}

fn method_is_state_changing(method: &Method) -> bool {
    matches!(
        *method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    )
}

/// `/api`・メディア配信パスにトークン認証を要求するミドルウェア。
/// Processor 専用トークンは内部ジョブ API 以外では 403 で拒否する。
pub async fn require_auth(
    State(config): State<AuthConfig>,
    request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path().to_string();
    let internal_audio = is_internal_audio_api(&path);

    if path == "/healthz" || path == "/readyz" || path == "/version" || path == "/api/health" {
        return next.run(request).await;
    }

    if internal_audio {
        let Some(_) = config.processor_token.as_deref() else {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "processor_authentication_not_configured",
                "processor authentication is not configured",
            );
        };
        if is_valid_processor_bearer(&config, &request) {
            return next.run(request).await;
        }
        return json_error(
            StatusCode::UNAUTHORIZED,
            "processor_authentication_required",
            "processor authentication required",
        );
    }

    // A processor credential must never act as a general API credential.
    if config.processor_token.is_some() && is_valid_processor_bearer(&config, &request) {
        return json_error(
            StatusCode::FORBIDDEN,
            "processor_token_scope_violation",
            "processor token is restricted to internal audio job APIs",
        );
    }

    if !requires_auth(&path) || is_public_api_path(&path) {
        return next.run(request).await;
    }

    match decision(&config, &request) {
        AuthDecision::Reject => unauthorized(),
        AuthDecision::Allow => {
            // CSRF applies only when the request authenticated via cookie.
            let cookie_auth = matches!(
                supplied_credential(&request),
                Some(SuppliedCredential::Cookie(_))
            ) && config.required();
            if cookie_auth
                && method_is_state_changing(request.method())
                && !csrf_check(&request, &config)
            {
                return json_error(
                    StatusCode::FORBIDDEN,
                    "csrf_check_failed",
                    "cross-site request rejected",
                );
            }
            next.run(request).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AuthConfig, COOKIE_NAME, SuppliedCredential, bearer_value, constant_time_equal,
        cookie_value, csrf_check, is_internal_audio_api, normalize_secret, requires_auth,
        supplied_credential,
    };
    use axum::{
        body::Body,
        http::{HeaderValue, Request, header},
    };

    #[test]
    fn protects_api_and_media_but_not_static_assets() {
        assert!(requires_auth("/api/books"));
        assert!(requires_auth("/audio/file"));
        assert!(requires_auth("/images/file"));
        assert!(requires_auth("/epubs/file"));
        assert!(!requires_auth("/"));
        assert!(!requires_auth("/books/"));
        assert!(!requires_auth("/css/base.css"));
        assert!(!requires_auth("/healthz"));
        assert!(!requires_auth("/readyz"));
        assert!(!requires_auth("/version"));
    }

    #[test]
    fn internal_audio_paths_are_identified() {
        assert!(is_internal_audio_api("/api/internal/audio/jobs/claim"));
        assert!(is_internal_audio_api("/api/internal/audio/jobs/renew"));
        assert!(is_internal_audio_api("/api/internal/audio/jobs/complete"));
        assert!(is_internal_audio_api("/api/internal/audio/jobs/fail"));
        assert!(is_internal_audio_api("/api/internal/audio/jobs/abc/claim"));
        assert!(is_internal_audio_api(
            "/api/internal/audio/jobs/0123456789abcdef0123456789abcdef/complete"
        ));
        assert!(!is_internal_audio_api("/api/audio/jobs/claim"));
        assert!(!is_internal_audio_api("/api/books"));
        assert!(!is_internal_audio_api("/api/internal/audio/other"));
    }

    #[test]
    fn compares_tokens_without_prefix_shortcuts() {
        assert!(constant_time_equal("token", "token"));
        assert!(!constant_time_equal("token", "token2"));
        assert!(!constant_time_equal("token", "Token"));
    }

    #[test]
    fn parses_supported_credentials() {
        assert_eq!(bearer_value("Bearer abc"), Some("abc"));
        assert_eq!(bearer_value("bearer abc"), Some("abc"));
        assert_eq!(bearer_value("Basic abc"), None);
        assert_eq!(
            cookie_value("a=1; dantalian_api_token=abc; z=2", COOKIE_NAME),
            Some("abc".into())
        );
        assert_eq!(
            cookie_value("dantalian_api_token=abc%20def", COOKIE_NAME),
            Some("abc def".into())
        );
    }

    #[test]
    fn authentication_is_optional_without_a_token() {
        let config = AuthConfig::new(None);
        assert!(!config.required());
        assert!(!AuthConfig::new(Some("   ".to_string())).required());
        assert!(AuthConfig::new(Some("secret".to_string())).required());
        assert_eq!(
            normalize_secret(Some(" x ".to_string())),
            Some("x".to_string())
        );
    }

    #[test]
    fn server_configuration_requires_distinct_tokens() {
        let missing = AuthConfig::new(None);
        assert!(missing.validate_server().is_err());

        let missing_processor = AuthConfig::new(Some("general".to_string()));
        assert!(missing_processor.validate_server().is_err());

        let same = AuthConfig::new(Some("same".to_string()))
            .with_processor_token(Some("same".to_string()));
        assert!(same.validate_server().is_err());

        let valid = AuthConfig::new(Some("general".to_string()))
            .with_processor_token(Some("processor".to_string()));
        assert!(valid.validate_server().is_ok());
    }

    #[test]
    fn csrf_rejects_cross_site_origin_and_accepts_same_origin() {
        let config = AuthConfig::new(Some("token".to_string()));
        let mut same = Request::builder()
            .method("POST")
            .uri("/api/books")
            .header(header::HOST, "example.test")
            .header(header::ORIGIN, "https://example.test")
            .body(Body::empty())
            .unwrap();
        assert!(csrf_check(&same, &config));

        let cross = Request::builder()
            .method("POST")
            .uri("/api/books")
            .header(header::HOST, "example.test")
            .header(header::ORIGIN, "https://evil.test")
            .body(Body::empty())
            .unwrap();
        assert!(!csrf_check(&cross, &config));

        let cross_site = Request::builder()
            .method("POST")
            .uri("/api/books")
            .header(header::HOST, "example.test")
            .header("sec-fetch-site", "cross-site")
            .body(Body::empty())
            .unwrap();
        assert!(!csrf_check(&cross_site, &config));

        same.headers_mut().remove(header::ORIGIN);
        same.headers_mut()
            .insert("sec-fetch-site", HeaderValue::from_static("same-origin"));
        assert!(csrf_check(&same, &config));
    }

    #[test]
    fn csrf_honors_configured_public_origin_behind_proxy() {
        let mut config = AuthConfig::new(Some("token".to_string()));
        config.public_origin = Some("https://books.example.test".to_string());
        config.trust_proxy = true;
        let request = Request::builder()
            .method("PUT")
            .uri("/api/settings")
            .header(header::HOST, "dantalian:3000")
            .header("x-forwarded-host", "books.example.test")
            .header(header::ORIGIN, "https://books.example.test")
            .body(Body::empty())
            .unwrap();
        assert!(csrf_check(&request, &config));

        let internal_origin = Request::builder()
            .method("PUT")
            .uri("/api/settings")
            .header(header::HOST, "dantalian:3000")
            .header(header::ORIGIN, "http://dantalian:3000")
            .body(Body::empty())
            .unwrap();
        assert!(!csrf_check(&internal_origin, &config));
    }

    #[test]
    fn credential_extraction_prefers_bearer() {
        let request = Request::builder()
            .header(header::AUTHORIZATION, "Bearer abc")
            .header(header::COOKIE, "dantalian_api_token=def")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            supplied_credential(&request),
            Some(SuppliedCredential::Bearer("abc".to_string()))
        );
    }
}
