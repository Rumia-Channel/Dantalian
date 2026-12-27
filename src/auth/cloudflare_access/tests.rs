use super::*;
use crate::auth::{AuthConfig, AuthMode, COOKIE_NAME, require_auth};
use crate::server_config::RuntimeProfile;

use axum::{
    Router,
    body::Body,
    extract::State,
    http::{Request, StatusCode, header},
    response::Response,
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use jsonwebtoken::{EncodingKey, Header, encode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex as AsyncMutex;
use tower::ServiceExt;

const TEAM_DOMAIN: &str = "dantalian-test.cloudflareaccess.com";
const AUDIENCE: &str = "dantalian-test-application-audience-0123456789";
const KID1: &str = "test-key-1";
const KID2: &str = "test-key-2";
const PROCESSOR_TOKEN: &str = "processor-test-token";
const LEGACY_API_TOKEN: &str = "legacy-api-test-token";

#[derive(Deserialize)]
struct KeyFixture {
    key1: FixtureKey,
    key2: FixtureKey,
}

#[derive(Deserialize)]
struct FixtureKey {
    private_der_pkcs1_base64: String,
    n: String,
    e: String,
}

struct TestKey {
    der: Vec<u8>,
    n: String,
    e: String,
}

impl TestKey {
    fn from_fixture(key: &FixtureKey) -> Self {
        Self {
            der: STANDARD
                .decode(&key.private_der_pkcs1_base64)
                .expect("fixture key must be valid base64"),
            n: key.n.clone(),
            e: key.e.clone(),
        }
    }

    fn encoding_key(&self) -> EncodingKey {
        EncodingKey::from_rsa_der(&self.der)
    }

    fn jwk(&self, kid: &str) -> Value {
        json!({
            "kty": "RSA",
            "kid": kid,
            "use": "sig",
            "alg": "RS256",
            "n": self.n,
            "e": self.e,
        })
    }

    fn token(&self, kid: &str, claims: &Value) -> String {
        let mut header = Header::new(Algorithm::RS256);
        header.kid = Some(kid.to_string());
        encode(&header, claims, &self.encoding_key()).expect("test token encoding must succeed")
    }
}

fn test_keys() -> (TestKey, TestKey) {
    let fixture: KeyFixture = serde_json::from_str(include_str!(
        "../../../tests/fixtures/cloudflare_access_keys.json"
    ))
    .expect("fixture JSON must parse");
    (
        TestKey::from_fixture(&fixture.key1),
        TestKey::from_fixture(&fixture.key2),
    )
}

fn settings() -> CloudflareAccessConfig {
    CloudflareAccessConfig::from_values(Some(TEAM_DOMAIN), Some(AUDIENCE))
        .expect("test settings must be valid")
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must be after epoch")
        .as_secs()
}

fn valid_claims() -> Value {
    json!({
        "iss": settings().issuer(),
        "aud": [AUDIENCE],
        "sub": "user-123",
        "email": "reader@example.test",
        "type": "app",
        "iat": now_secs(),
        "exp": now_secs() + 3600,
    })
}

fn with_claim(mut claims: Value, name: &str, value: Value) -> Value {
    claims
        .as_object_mut()
        .expect("claims object")
        .insert(name.to_string(), value);
    claims
}

fn without_claim(mut claims: Value, name: &str) -> Value {
    claims.as_object_mut().expect("claims object").remove(name);
    claims
}

#[derive(Clone)]
struct JwksState {
    response: Arc<AsyncMutex<(u16, String)>>,
    hits: Arc<AtomicUsize>,
}

impl JwksState {
    async fn set_keys(&self, keys: Vec<Value>) {
        let mut response = self.response.lock().await;
        *response = (200, json!({ "keys": keys }).to_string());
    }

    async fn set_raw(&self, status: u16, body: &str) {
        let mut response = self.response.lock().await;
        *response = (status, body.to_string());
    }

    fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }
}

async fn jwks_handler(State(state): State<JwksState>) -> Response {
    state.hits.fetch_add(1, Ordering::SeqCst);
    let (status, body) = {
        let response = state.response.lock().await;
        response.clone()
    };
    Response::builder()
        .status(StatusCode::from_u16(status).expect("valid fake status"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body))
        .expect("fake JWKS response must build")
}

async fn start_jwks(keys: Vec<Value>) -> (String, JwksState) {
    let state = JwksState {
        response: Arc::new(AsyncMutex::new((200, json!({ "keys": keys }).to_string()))),
        hits: Arc::new(AtomicUsize::new(0)),
    };
    let app = Router::new()
        .route("/cdn-cgi/access/certs", get(jwks_handler))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("fake JWKS listener must bind");
    let addr = listener.local_addr().expect("fake JWKS address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}/cdn-cgi/access/certs"), state)
}

fn test_verifier(
    certs_url: String,
    cache_ttl: Duration,
    rotation_refresh_interval: Duration,
) -> CloudflareAccessVerifier {
    CloudflareAccessVerifier::for_tests(settings(), certs_url, cache_ttl, rotation_refresh_interval)
        .expect("test verifier must build")
}

fn access_config(verifier: Arc<CloudflareAccessVerifier>) -> AuthConfig {
    AuthConfig {
        token: None,
        processor_token: Some(PROCESSOR_TOKEN.to_string()),
        public_origin: None,
        trust_proxy: false,
        mode: AuthMode::CloudflareAccess,
        access: Some(verifier),
    }
}

fn test_app(config: AuthConfig) -> Router {
    Router::new()
        .route("/api/health", get(|| async { StatusCode::OK }))
        .route(
            "/api/books",
            get(|| async { StatusCode::OK }).post(|| async { StatusCode::CREATED }),
        )
        .route(
            "/api/internal/audio/jobs/claim",
            post(|| async { StatusCode::NO_CONTENT }),
        )
        .route("/public.txt", get(|| async { StatusCode::OK }))
        .layer(axum::middleware::from_fn_with_state(config, require_auth))
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = app.clone().oneshot(request).await.expect("router call");
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("response body must read");
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, body)
}

fn get_request(path: &str) -> axum::http::request::Builder {
    Request::builder()
        .method("GET")
        .uri(path)
        .header(header::HOST, "example.test")
}

fn post_request(path: &str) -> axum::http::request::Builder {
    Request::builder()
        .method("POST")
        .uri(path)
        .header(header::HOST, "example.test")
        .header(header::CONTENT_TYPE, "application/json")
}

fn empty(request: axum::http::request::Builder) -> Request<Body> {
    request
        .body(Body::empty())
        .expect("test request must build")
}

#[test]
fn auth_mode_defaults_to_api_token_and_rejects_unknown_values() {
    assert_eq!(AuthMode::parse(None).unwrap(), AuthMode::ApiToken);
    assert_eq!(AuthMode::parse(Some("   ")).unwrap(), AuthMode::ApiToken);
    assert_eq!(
        AuthMode::parse(Some("api-token")).unwrap(),
        AuthMode::ApiToken
    );
    assert_eq!(
        AuthMode::parse(Some(" API-TOKEN ")).unwrap(),
        AuthMode::ApiToken
    );
    assert_eq!(
        AuthMode::parse(Some("cloudflare-access")).unwrap(),
        AuthMode::CloudflareAccess
    );
    assert_eq!(
        AuthMode::parse(Some("Cloudflare-Access")).unwrap(),
        AuthMode::CloudflareAccess
    );
    assert!(AuthMode::parse(Some("none")).is_err());
    assert!(AuthMode::parse(Some("cloudflare")).is_err());
    assert!(AuthMode::parse(Some("access")).is_err());
}

#[test]
fn cloudflare_access_config_requires_exact_team_domain_and_audience() {
    for (team, audience) in [
        (None, Some(AUDIENCE)),
        (Some(TEAM_DOMAIN), None),
        (Some("   "), Some(AUDIENCE)),
        (Some(TEAM_DOMAIN), Some("  ")),
    ] {
        let error = CloudflareAccessConfig::from_values(team, audience)
            .expect_err("missing value must fail");
        assert!(
            error.contains("DANTALIAN_CF_ACCESS_"),
            "error must name the missing setting: {error}"
        );
    }

    let config = CloudflareAccessConfig::from_values(
        Some("Dantalian-Team.cloudflareaccess.com"),
        Some(AUDIENCE),
    )
    .expect("valid settings must pass");
    assert_eq!(config.team_domain(), "dantalian-team.cloudflareaccess.com");
    assert_eq!(
        config.issuer(),
        "https://dantalian-team.cloudflareaccess.com"
    );
    assert_eq!(
        config.certs_url(),
        "https://dantalian-team.cloudflareaccess.com/cdn-cgi/access/certs"
    );
    assert_eq!(config.audience(), AUDIENCE);

    for invalid_team in [
        "evil.example.com",
        "team.cloudflareaccess.com.evil.test",
        "https://team.cloudflareaccess.com",
        "team.cloudflareaccess.com/cdn-cgi/access/certs",
        "team.cloudflareaccess.com:443",
        "bad_label.cloudflareaccess.com",
        "-team.cloudflareaccess.com",
        "team-.cloudflareaccess.com",
        "nested.team.cloudflareaccess.com",
        ".cloudflareaccess.com",
        "team.cloudflareaccess.com.",
        "",
    ] {
        assert!(
            CloudflareAccessConfig::from_values(Some(invalid_team), Some(AUDIENCE)).is_err(),
            "team domain must be rejected: {invalid_team:?}"
        );
    }
    for invalid_audience in ["has whitespace", "line\nbreak", "tab\taudience"] {
        assert!(
            CloudflareAccessConfig::from_values(Some(TEAM_DOMAIN), Some(invalid_audience)).is_err(),
            "audience must be rejected: {invalid_audience:?}"
        );
    }
}

#[test]
fn server_validation_in_access_mode_requires_processor_token_but_not_api_token() {
    let access = AuthConfig::new(Some(LEGACY_API_TOKEN.to_string()))
        .with_cloudflare_access(TEAM_DOMAIN, AUDIENCE)
        .expect("builder must accept valid access settings");
    assert_eq!(access.mode(), AuthMode::CloudflareAccess);
    assert!(access.required());
    assert!(!access.api_token_required());
    assert!(
        access.token.is_none(),
        "legacy API token must be discarded in Access mode"
    );
    assert!(
        access.validate_server().is_err(),
        "processor token is still required in Access mode"
    );
    assert!(
        access.validate_for_profile(RuntimeProfile::Server).is_err(),
        "Server startup without processor token must be rejected"
    );

    let with_processor = access.with_processor_token(Some(PROCESSOR_TOKEN.to_string()));
    assert!(with_processor.validate_server().is_ok());
    assert!(
        with_processor
            .validate_for_profile(RuntimeProfile::Server)
            .is_ok()
    );
    assert!(
        with_processor
            .validate_for_profile(RuntimeProfile::Local)
            .is_err(),
        "Access mode is limited to the Server profile"
    );

    let legacy = AuthConfig::new(Some(LEGACY_API_TOKEN.to_string()))
        .with_processor_token(Some(PROCESSOR_TOKEN.to_string()));
    assert_eq!(legacy.mode(), AuthMode::ApiToken);
    assert!(legacy.required());
    assert!(legacy.api_token_required());
    assert!(legacy.validate_server().is_ok());
    assert!(AuthConfig::new(None).validate_server().is_err());
    assert!(
        AuthConfig::new(Some(LEGACY_API_TOKEN.to_string()))
            .validate_server()
            .is_err()
    );
}

#[test]
fn health_report_distinguishes_browser_token_login_from_access_enforcement() {
    let access = AuthConfig::new(None)
        .with_cloudflare_access(TEAM_DOMAIN, AUDIENCE)
        .unwrap()
        .with_processor_token(Some(PROCESSOR_TOKEN.to_string()));
    assert_eq!(
        crate::api::authentication_report(&access),
        (false, "cloudflare-access", true),
        "Access mode must not ask the browser for a Dantalian API token but must enforce authentication"
    );

    let legacy = AuthConfig::new(Some(LEGACY_API_TOKEN.to_string()))
        .with_processor_token(Some(PROCESSOR_TOKEN.to_string()));
    assert_eq!(
        crate::api::authentication_report(&legacy),
        (true, "api-token", true)
    );

    let local_open = AuthConfig::new(None);
    assert_eq!(
        crate::api::authentication_report(&local_open),
        (false, "api-token", false)
    );
}

#[tokio::test]
async fn valid_cloudflare_access_jwt_is_accepted_and_keys_are_cached() {
    let (key1, _key2) = test_keys();
    let (url, state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let verifier = test_verifier(url, Duration::from_secs(300), Duration::from_secs(10));

    let token = key1.token(KID1, &valid_claims());
    verifier
        .verify(&token)
        .await
        .expect("valid token must pass");
    assert_eq!(state.hits(), 1);
    verifier
        .verify(&token)
        .await
        .expect("cached token must pass");
    verifier
        .verify(&token)
        .await
        .expect("cached token must pass again");
    assert_eq!(
        state.hits(),
        1,
        "valid repeated verification must use the cached JWKS"
    );

    let single_audience = with_claim(valid_claims(), "aud", json!(AUDIENCE));
    verifier
        .verify(&key1.token(KID1, &single_audience))
        .await
        .expect("string audience claim must also be accepted");
    assert_eq!(state.hits(), 1);
}

#[tokio::test]
async fn malformed_tampered_expired_and_wrong_claim_tokens_are_rejected() {
    let (key1, key2) = test_keys();
    let (url, state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let verifier = test_verifier(url, Duration::from_secs(300), Duration::ZERO);
    let claims = valid_claims();
    let valid = key1.token(KID1, &claims);
    verifier
        .verify(&valid)
        .await
        .expect("baseline token must pass");
    let initial_hits = state.hits();

    assert_eq!(
        verifier.verify("").await,
        Err(AccessAuthError::InvalidToken)
    );
    assert_eq!(
        verifier.verify("not-a-jwt").await,
        Err(AccessAuthError::InvalidToken)
    );
    assert_eq!(
        verifier.verify("a.b.c").await,
        Err(AccessAuthError::InvalidToken)
    );

    // Header/payload は正しいが署名だけ差し替えたトークン。
    let altered_claims = with_claim(claims.clone(), "email", json!("attacker@example.test"));
    let altered = key1.token(KID1, &altered_claims);
    let altered_parts: Vec<&str> = altered.split('.').collect();
    let valid_parts: Vec<&str> = valid.split('.').collect();
    let tampered = format!(
        "{}.{}.{}",
        altered_parts[0], altered_parts[1], valid_parts[2]
    );
    assert_eq!(
        verifier.verify(&tampered).await,
        Err(AccessAuthError::InvalidSignature)
    );
    // 別鍵で同じ kid を名乗るトークンも署名不一致。
    assert_eq!(
        verifier.verify(&key2.token(KID1, &claims)).await,
        Err(AccessAuthError::InvalidSignature)
    );
    assert!(state.hits() >= initial_hits);

    let expired = with_claim(claims.clone(), "exp", json!(now_secs() - 120));
    assert_eq!(
        verifier.verify(&key1.token(KID1, &expired)).await,
        Err(AccessAuthError::Expired)
    );

    let not_yet_valid = with_claim(claims.clone(), "nbf", json!(now_secs() + 3600));
    assert_eq!(
        verifier.verify(&key1.token(KID1, &not_yet_valid)).await,
        Err(AccessAuthError::NotYetValid)
    );

    for wrong_audience in [json!("another-application"), json!(["another", "third"])] {
        let wrong = with_claim(claims.clone(), "aud", wrong_audience);
        assert_eq!(
            verifier.verify(&key1.token(KID1, &wrong)).await,
            Err(AccessAuthError::InvalidAudience)
        );
    }

    for wrong_issuer in [
        format!("{}/", settings().issuer()),
        "https://other-team.cloudflareaccess.com".to_string(),
        "http://dantalian-test.cloudflareaccess.com".to_string(),
    ] {
        let wrong = with_claim(claims.clone(), "iss", json!(wrong_issuer));
        assert_eq!(
            verifier.verify(&key1.token(KID1, &wrong)).await,
            Err(AccessAuthError::InvalidIssuer)
        );
    }

    for required_claim in ["exp", "iss", "aud"] {
        let missing = without_claim(claims.clone(), required_claim);
        assert_eq!(
            verifier.verify(&key1.token(KID1, &missing)).await,
            Err(AccessAuthError::InvalidClaims),
            "missing {required_claim} must be rejected"
        );
    }
    let bad_exp = with_claim(claims.clone(), "exp", json!("never"));
    assert_eq!(
        verifier.verify(&key1.token(KID1, &bad_exp)).await,
        Err(AccessAuthError::InvalidClaims)
    );

    let mut hs_header = Header::new(Algorithm::HS256);
    hs_header.kid = Some(KID1.to_string());
    let hs_token = encode(
        &hs_header,
        &claims,
        &EncodingKey::from_secret(b"not-an-rsa-key").unwrap(),
    )
    .expect("HS256 fixture must encode");
    assert_eq!(
        verifier.verify(&hs_token).await,
        Err(AccessAuthError::InvalidAlgorithm)
    );

    let mut header = Header::new(Algorithm::RS256);
    header.kid = None;
    let missing_kid = encode(&header, &claims, &key1.encoding_key()).unwrap();
    assert_eq!(
        verifier.verify(&missing_kid).await,
        Err(AccessAuthError::MissingKeyId)
    );
}

#[tokio::test]
async fn unknown_kid_triggers_single_flight_refresh_and_supports_key_rotation() {
    let (key1, key2) = test_keys();
    let (url, state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let verifier = test_verifier(url, Duration::from_secs(300), Duration::ZERO);
    let token1 = key1.token(KID1, &valid_claims());
    let token2 = key2.token(KID2, &valid_claims());

    verifier
        .verify(&token1)
        .await
        .expect("initial key must work");
    assert_eq!(state.hits(), 1);
    verifier
        .verify(&token1)
        .await
        .expect("cached key must work");
    assert_eq!(state.hits(), 1);

    assert_eq!(
        verifier.verify(&token2).await,
        Err(AccessAuthError::UnknownKey),
        "new kid triggers a refresh but stays rejected until the key is published"
    );
    assert_eq!(state.hits(), 2, "unknown kid refreshes the JWKS once");

    state.set_keys(vec![key1.jwk(KID1), key2.jwk(KID2)]).await;
    verifier
        .verify(&token2)
        .await
        .expect("rotated key must be learned from the refreshed JWKS");
    assert_eq!(state.hits(), 3);
    verifier
        .verify(&token1)
        .await
        .expect("previous key in the refreshed set must keep working");
    assert_eq!(
        state.hits(),
        3,
        "successful verification reuses the cached set"
    );
}

#[tokio::test]
async fn rotated_key_material_under_the_same_kid_is_relearned_after_signature_mismatch() {
    let (key1, key2) = test_keys();
    let (url, state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let verifier = test_verifier(url, Duration::from_secs(300), Duration::ZERO);
    let old_token = key1.token(KID1, &valid_claims());
    let new_token = key2.token(KID1, &valid_claims());

    verifier
        .verify(&old_token)
        .await
        .expect("old material must work");
    assert_eq!(state.hits(), 1);
    state.set_keys(vec![key2.jwk(KID1)]).await;
    verifier
        .verify(&new_token)
        .await
        .expect("signature mismatch with a cached kid refreshes the key material");
    assert_eq!(state.hits(), 2);
}

#[tokio::test]
async fn rotation_refresh_is_rate_limited_and_ttl_expiry_refreshes_keys() {
    let (key1, key2) = test_keys();
    let (url, state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let rate_limited = test_verifier(url, Duration::from_secs(300), Duration::from_secs(3600));
    let token1 = key1.token(KID1, &valid_claims());
    let token2 = key2.token(KID2, &valid_claims());
    rate_limited.verify(&token1).await.expect("baseline key");
    assert_eq!(state.hits(), 1);
    assert_eq!(
        rate_limited.verify(&token2).await,
        Err(AccessAuthError::UnknownKey)
    );
    assert_eq!(
        state.hits(),
        1,
        "unknown kids must not trigger an outbound JWKS request during the cooldown"
    );

    let (ttl_url, ttl_state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let ttl_verifier = test_verifier(ttl_url, Duration::from_millis(25), Duration::ZERO);
    ttl_verifier.verify(&token1).await.expect("first key set");
    assert_eq!(ttl_state.hits(), 1);
    tokio::time::sleep(Duration::from_millis(40)).await;
    ttl_state.set_keys(vec![key2.jwk(KID2)]).await;
    ttl_verifier
        .verify(&token2)
        .await
        .expect("expired cache must fetch the rotated key set");
    assert_eq!(ttl_state.hits(), 2);
}

#[tokio::test]
async fn jwks_fetch_or_parse_failures_fail_closed() {
    let (key1, _key2) = test_keys();
    let token = key1.token(KID1, &valid_claims());

    let (url, state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let verifier = test_verifier(url, Duration::from_secs(300), Duration::from_secs(3600));
    state.set_raw(500, "upstream error").await;
    assert_eq!(
        verifier.verify(&token).await,
        Err(AccessAuthError::KeysUnavailable)
    );

    let (url, state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let verifier = test_verifier(url, Duration::from_secs(300), Duration::from_secs(3600));
    state.set_raw(200, "{not-json").await;
    assert_eq!(
        verifier.verify(&token).await,
        Err(AccessAuthError::InvalidKeys)
    );
    assert!(AccessAuthError::InvalidKeys.is_unavailable());

    let (url, _state) = start_jwks(vec![]).await;
    let verifier = test_verifier(url, Duration::from_secs(300), Duration::from_secs(3600));
    assert_eq!(
        verifier.verify(&token).await,
        Err(AccessAuthError::InvalidKeys),
        "an empty JWKS must not authenticate anything"
    );

    let (url, _state) = start_jwks(vec![json!({
        "kty": "RSA",
        "kid": KID1,
        "use": "enc",
        "alg": "RS256",
        "n": key1.n,
        "e": key1.e,
    })])
    .await;
    let verifier = test_verifier(url, Duration::from_secs(300), Duration::from_secs(3600));
    assert_eq!(
        verifier.verify(&token).await,
        Err(AccessAuthError::InvalidKeys),
        "encryption-only or non-RS256 JWKs must be ignored"
    );

    let (url, state) = start_jwks(vec![]).await;
    state.set_raw(503, "").await;
    let verifier = Arc::new(test_verifier(
        url,
        Duration::from_secs(300),
        Duration::from_secs(3600),
    ));
    let app = test_app(access_config(verifier));
    let (status, body) = send(
        &app,
        empty(get_request("/api/books").header(ACCESS_ASSERTION_HEADER, token.as_str())),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["code"], json!("authentication_unavailable"));
}

#[tokio::test]
async fn middleware_requires_a_verified_assertion_header_and_ignores_email_headers() {
    let (key1, _key2) = test_keys();
    let (url, state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let verifier = Arc::new(test_verifier(
        url,
        Duration::from_secs(300),
        Duration::from_secs(10),
    ));
    let app = test_app(access_config(verifier));
    let valid = key1.token(KID1, &valid_claims());

    let (status, body) = send(&app, empty(get_request("/api/books"))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["code"], json!("authentication_required"));

    let (status, body) = send(
        &app,
        empty(
            get_request("/api/books")
                .header("Cf-Access-Authenticated-User-Email", "reader@example.test"),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "an email header alone is never authentication"
    );
    assert_eq!(body["code"], json!("authentication_required"));

    let (status, _) = send(
        &app,
        empty(get_request("/api/books").header(header::AUTHORIZATION, format!("Bearer {valid}"))),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "an Access JWT must be presented in Cf-Access-Jwt-Assertion"
    );

    let (status, _) = send(
        &app,
        empty(get_request("/api/books").header(ACCESS_ASSERTION_HEADER, "not-a-jwt")),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = send(
        &app,
        empty(
            get_request("/api/books")
                .header(ACCESS_ASSERTION_HEADER, valid.as_str())
                .header(ACCESS_ASSERTION_HEADER, valid.as_str()),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "duplicate assertion headers are ambiguous and rejected"
    );

    let (status, _) = send(
        &app,
        empty(get_request("/api/books").header(ACCESS_ASSERTION_HEADER, valid.as_str())),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send(
        &app,
        empty(get_request("/public.txt").header(ACCESS_ASSERTION_HEADER, valid.as_str())),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state.hits(), 1, "the valid assertion reused the cached key");
}

#[tokio::test]
async fn api_token_credentials_are_not_accepted_in_cloudflare_access_mode() {
    let (key1, _key2) = test_keys();
    let (url, _state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let verifier = Arc::new(test_verifier(
        url,
        Duration::from_secs(300),
        Duration::from_secs(10),
    ));
    let mut config = access_config(verifier);
    config.token = Some(LEGACY_API_TOKEN.to_string());
    let app = test_app(config);
    let valid = key1.token(KID1, &valid_claims());

    for request in [
        get_request("/api/books")
            .header(header::AUTHORIZATION, format!("Bearer {LEGACY_API_TOKEN}")),
        get_request("/api/books")
            .header(header::COOKIE, format!("{COOKIE_NAME}={LEGACY_API_TOKEN}")),
    ] {
        let (status, body) = send(&app, empty(request)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["code"], json!("authentication_required"));
    }

    let (status, _) = send(
        &app,
        empty(
            get_request("/api/books")
                .header(header::COOKIE, format!("{COOKIE_NAME}={LEGACY_API_TOKEN}"))
                .header(ACCESS_ASSERTION_HEADER, valid.as_str()),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "a valid Access JWT still authenticates"
    );
}

#[tokio::test]
async fn access_authenticated_mutations_require_same_origin_csrf_validation() {
    let (key1, _key2) = test_keys();
    let (url, _state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let verifier = Arc::new(test_verifier(
        url,
        Duration::from_secs(300),
        Duration::from_secs(10),
    ));
    let valid = key1.token(KID1, &valid_claims());

    let app = test_app(access_config(verifier.clone()));
    let (status, body) = send(
        &app,
        empty(
            post_request("/api/books")
                .header(ACCESS_ASSERTION_HEADER, valid.as_str())
                .header(header::ORIGIN, "https://evil.test"),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], json!("csrf_check_failed"));

    let (status, body) = send(
        &app,
        empty(
            post_request("/api/books")
                .header(ACCESS_ASSERTION_HEADER, valid.as_str())
                .header("Sec-Fetch-Site", "cross-site"),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], json!("csrf_check_failed"));

    let (status, _) = send(
        &app,
        empty(
            post_request("/api/books")
                .header(ACCESS_ASSERTION_HEADER, valid.as_str())
                .header(header::ORIGIN, "https://example.test"),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "same-origin Access mutation must pass"
    );

    let (status, _) = send(
        &app,
        empty(
            get_request("/api/books")
                .header(ACCESS_ASSERTION_HEADER, valid.as_str())
                .header(header::ORIGIN, "https://evil.test"),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "safe GET methods are not CSRF-gated"
    );

    let (status, _) = send(
        &app,
        empty(
            post_request("/api/books")
                .header(ACCESS_ASSERTION_HEADER, "tampered")
                .header(header::ORIGIN, "https://example.test"),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "authentication precedes CSRF"
    );

    let mut public_config = access_config(verifier);
    public_config.public_origin = Some("https://dantalian.rumia-ch.uk".to_string());
    let public_app = test_app(public_config);
    for (origin, expected) in [
        ("https://dantalian.rumia-ch.uk", StatusCode::CREATED),
        ("http://dantalian.rumia-ch.uk", StatusCode::FORBIDDEN),
        ("https://evil.test", StatusCode::FORBIDDEN),
    ] {
        let (status, _) = send(
            &public_app,
            empty(
                post_request("/api/books")
                    .header(header::HOST, "dantalian:3000")
                    .header(ACCESS_ASSERTION_HEADER, valid.as_str())
                    .header(header::ORIGIN, origin),
            ),
        )
        .await;
        assert_eq!(
            status, expected,
            "configured public Origin handling for {origin}"
        );
    }
}

#[tokio::test]
async fn access_jwt_cannot_access_internal_audio_and_processor_token_scope_is_preserved() {
    let (key1, _key2) = test_keys();
    let (url, _state) = start_jwks(vec![key1.jwk(KID1)]).await;
    let verifier = Arc::new(test_verifier(
        url,
        Duration::from_secs(300),
        Duration::from_secs(10),
    ));
    let app = test_app(access_config(verifier));
    let valid = key1.token(KID1, &valid_claims());

    let (status, body) = send(
        &app,
        empty(
            post_request("/api/internal/audio/jobs/claim")
                .header(ACCESS_ASSERTION_HEADER, valid.as_str())
                .header(header::ORIGIN, "https://example.test"),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["code"], json!("processor_authentication_required"));

    let (status, body) = send(
        &app,
        empty(
            post_request("/api/internal/audio/jobs/claim")
                .header(ACCESS_ASSERTION_HEADER, valid.as_str())
                .header(header::AUTHORIZATION, format!("Bearer {LEGACY_API_TOKEN}")),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["code"], json!("processor_authentication_required"));

    let (status, _) = send(
        &app,
        empty(
            post_request("/api/internal/audio/jobs/claim")
                .header(header::AUTHORIZATION, format!("Bearer {PROCESSOR_TOKEN}")),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "the processor token still authenticates internal audio jobs"
    );

    let (status, body) = send(
        &app,
        empty(
            get_request("/api/books")
                .header(ACCESS_ASSERTION_HEADER, valid.as_str())
                .header(header::AUTHORIZATION, format!("Bearer {PROCESSOR_TOKEN}")),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], json!("processor_token_scope_violation"));
}
