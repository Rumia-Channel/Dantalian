//! Cloudflare Access JWT 検証。
//!
//! `Cf-Access-Jwt-Assertion` ヘッダーの RS256 JWT を、チームドメイン配下の
//! 公開 JWKS (`/cdn-cgi/access/certs`) だけで検証する。issuer / audience /
//! 有効期限を必須とし、鍵キャッシュの TTL 切れ・未知の kid・署名不一致時は
//! 単一フライトで JWKS を再取得してローテーションへ追従する。
//! トークン・クレーム・鍵素材はログやエラー文字列へ含めない。

use std::collections::HashMap;
use std::time::{Duration, Instant};

use jsonwebtoken::errors::ErrorKind;
use jsonwebtoken::jwk::{AlgorithmParameters, JwkSet, KeyAlgorithm, KeyOperations, PublicKeyUse};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use serde::Deserialize;
use tokio::sync::{Mutex, RwLock};

pub const AUTH_MODE_API_TOKEN: &str = "api-token";
pub const AUTH_MODE_CLOUDFLARE_ACCESS: &str = "cloudflare-access";
pub const ACCESS_ASSERTION_HEADER: &str = "cf-access-jwt-assertion";

const TEAM_DOMAIN_SUFFIX: &str = ".cloudflareaccess.com";
const ACCESS_CERTS_PATH: &str = "/cdn-cgi/access/certs";
const JWKS_CACHE_TTL: Duration = Duration::from_secs(300);
const ROTATION_REFRESH_INTERVAL: Duration = Duration::from_secs(10);
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Cloudflare Access のチームドメインと Application AUD。
#[derive(Clone, PartialEq, Eq)]
pub struct CloudflareAccessConfig {
    team_domain: String,
    audience: String,
    issuer: String,
    certs_url: String,
}

impl std::fmt::Debug for CloudflareAccessConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CloudflareAccessConfig")
            .field("team_domain", &self.team_domain)
            .field("audience", &"<redacted>")
            .finish()
    }
}

impl CloudflareAccessConfig {
    /// 環境変数の値から設定を検証する。必須値の不足・不正形式は起動拒否用のエラー。
    pub fn from_values(team_domain: Option<&str>, audience: Option<&str>) -> Result<Self, String> {
        let team_domain = team_domain.map(str::trim).filter(|value| !value.is_empty()).ok_or_else(
            || {
                "DANTALIAN_AUTH_MODE=cloudflare-access requires DANTALIAN_CF_ACCESS_TEAM_DOMAIN (<team>.cloudflareaccess.com)"
                    .to_string()
            },
        )?;
        let audience = audience
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                "DANTALIAN_AUTH_MODE=cloudflare-access requires DANTALIAN_CF_ACCESS_AUD".to_string()
            })?;

        let team_domain = normalize_team_domain(team_domain)?;
        if audience.len() > 4096
            || !audience.is_ascii()
            || audience.bytes().any(|byte| byte <= 0x20 || byte == 0x7f)
        {
            return Err(
                "DANTALIAN_CF_ACCESS_AUD must be a single non-empty ASCII value without whitespace"
                    .to_string(),
            );
        }

        let issuer = format!("https://{team_domain}");
        let certs_url = format!("{issuer}{ACCESS_CERTS_PATH}");
        Ok(Self {
            team_domain,
            audience: audience.to_string(),
            issuer,
            certs_url,
        })
    }

    pub fn team_domain(&self) -> &str {
        &self.team_domain
    }

    pub fn audience(&self) -> &str {
        &self.audience
    }

    /// JWT の `iss` に要求する完全一致の issuer。
    pub fn issuer(&self) -> &str {
        &self.issuer
    }

    /// 公開鍵を取得する Cloudflare の固定エンドポイント。
    pub fn certs_url(&self) -> &str {
        &self.certs_url
    }
}

fn normalize_team_domain(value: &str) -> Result<String, String> {
    let lower = value.to_ascii_lowercase();
    let label = lower.strip_suffix(TEAM_DOMAIN_SUFFIX).ok_or_else(|| {
        "DANTALIAN_CF_ACCESS_TEAM_DOMAIN must be <team>.cloudflareaccess.com".to_string()
    })?;
    let valid_label = !label.is_empty()
        && label.len() <= 63
        && label
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && label
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && label
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric);
    if !valid_label {
        return Err(
            "DANTALIAN_CF_ACCESS_TEAM_DOMAIN must be <team>.cloudflareaccess.com (team is a single DNS label)"
                .to_string(),
        );
    }
    Ok(lower)
}

/// 認証失敗の分類。ログには静的な `reason()` だけを使う。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AccessAuthError {
    InvalidToken,
    InvalidAlgorithm,
    MissingKeyId,
    UnknownKey,
    InvalidSignature,
    Expired,
    NotYetValid,
    InvalidIssuer,
    InvalidAudience,
    InvalidClaims,
    KeysUnavailable,
    InvalidKeys,
}

impl AccessAuthError {
    pub(crate) fn reason(self) -> &'static str {
        match self {
            Self::InvalidToken => "invalid_token",
            Self::InvalidAlgorithm => "invalid_algorithm",
            Self::MissingKeyId => "missing_key_id",
            Self::UnknownKey => "unknown_key",
            Self::InvalidSignature => "invalid_signature",
            Self::Expired => "expired",
            Self::NotYetValid => "not_yet_valid",
            Self::InvalidIssuer => "invalid_issuer",
            Self::InvalidAudience => "invalid_audience",
            Self::InvalidClaims => "invalid_claims",
            Self::KeysUnavailable => "keys_unavailable",
            Self::InvalidKeys => "invalid_keys",
        }
    }

    /// 鍵取得側の一時障害。呼び出し元は認証を許可せず 503 として扱う。
    pub(crate) fn is_unavailable(self) -> bool {
        matches!(self, Self::KeysUnavailable | Self::InvalidKeys)
    }
}

#[derive(Debug, Deserialize)]
struct AccessClaims {
    #[allow(dead_code)]
    exp: u64,
    #[allow(dead_code)]
    iss: String,
    #[allow(dead_code)]
    aud: serde_json::Value,
    #[serde(default)]
    #[allow(dead_code)]
    nbf: Option<u64>,
}

#[derive(Default)]
struct JwksCacheState {
    keys: HashMap<String, DecodingKey>,
    fetched_at: Option<Instant>,
    last_attempt_at: Option<Instant>,
}

#[derive(Clone, Copy)]
enum RefreshMode {
    IfStale,
    ForRotation,
}

/// 設定済みチームの公開鍵で Access JWT を検証するキャッシュ付き検証器。
pub struct CloudflareAccessVerifier {
    client: reqwest::Client,
    certs_url: String,
    validation: Validation,
    cache: RwLock<JwksCacheState>,
    refresh_lock: Mutex<()>,
    cache_ttl: Duration,
    rotation_refresh_interval: Duration,
}

impl CloudflareAccessVerifier {
    pub fn new(settings: CloudflareAccessConfig) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(HTTP_CONNECT_TIMEOUT)
            .timeout(HTTP_TIMEOUT)
            .build()
            .map_err(|_| {
                "failed to initialize the Cloudflare Access public key client".to_string()
            })?;
        Ok(Self::with_client(settings, client))
    }

    fn with_client(settings: CloudflareAccessConfig, client: reqwest::Client) -> Self {
        let certs_url = settings.certs_url().to_string();
        let validation = validation_for(&settings);
        Self {
            client,
            certs_url,
            validation,
            cache: RwLock::new(JwksCacheState::default()),
            refresh_lock: Mutex::new(()),
            cache_ttl: JWKS_CACHE_TTL,
            rotation_refresh_interval: ROTATION_REFRESH_INTERVAL,
        }
    }

    /// テスト用: JWKS エンドポイントとキャッシュ期間を差し替えた検証器。
    #[cfg(test)]
    pub(crate) fn for_tests(
        settings: CloudflareAccessConfig,
        certs_url: String,
        cache_ttl: Duration,
        rotation_refresh_interval: Duration,
    ) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(HTTP_CONNECT_TIMEOUT)
            .timeout(HTTP_TIMEOUT)
            .build()
            .map_err(|_| "failed to initialize test key client".to_string())?;
        let mut verifier = Self::with_client(settings, client);
        verifier.certs_url = certs_url;
        verifier.cache_ttl = cache_ttl;
        verifier.rotation_refresh_interval = rotation_refresh_interval;
        Ok(verifier)
    }

    /// JWT を検証し、成功時のみ `Ok(())` を返す。失敗は常に拒否。
    pub(crate) async fn verify(&self, token: &str) -> Result<(), AccessAuthError> {
        if token.is_empty() {
            return Err(AccessAuthError::InvalidToken);
        }
        let header = decode_header(token).map_err(|_| AccessAuthError::InvalidToken)?;
        if header.alg != Algorithm::RS256 {
            return Err(AccessAuthError::InvalidAlgorithm);
        }
        let kid = header
            .kid
            .as_deref()
            .map(str::trim)
            .filter(|kid| !kid.is_empty())
            .ok_or(AccessAuthError::MissingKeyId)?;

        self.refresh(RefreshMode::IfStale).await?;
        let mut key = self.cached_key(kid).await;
        if key.is_none() {
            // 未知の kid は鍵ローテーションの可能性があるため再取得する。
            self.refresh(RefreshMode::ForRotation).await?;
            key = self.cached_key(kid).await;
        }
        let Some(key) = key else {
            return Err(AccessAuthError::UnknownKey);
        };

        match self.validate_token(token, &key) {
            Ok(()) => Ok(()),
            Err(AccessAuthError::InvalidSignature) => {
                // 同じ kid のまま鍵素材が差し替わった場合にも一度だけ追従する。
                self.refresh(RefreshMode::ForRotation).await?;
                let refreshed = self
                    .cached_key(kid)
                    .await
                    .ok_or(AccessAuthError::UnknownKey)?;
                self.validate_token(token, &refreshed)
            }
            Err(error) => Err(error),
        }
    }

    fn validate_token(&self, token: &str, key: &DecodingKey) -> Result<(), AccessAuthError> {
        decode::<AccessClaims>(token, key, &self.validation)
            .map(|_| ())
            .map_err(|error| map_decode_error(error.kind()))
    }

    async fn cached_key(&self, kid: &str) -> Option<DecodingKey> {
        self.cache.read().await.keys.get(kid).cloned()
    }

    async fn refresh(&self, mode: RefreshMode) -> Result<(), AccessAuthError> {
        let _guard = self.refresh_lock.lock().await;
        let now = Instant::now();
        {
            let state = self.cache.read().await;
            let fresh = state
                .fetched_at
                .is_some_and(|at| now.saturating_duration_since(at) < self.cache_ttl);
            let attempted_recently = state.last_attempt_at.is_some_and(|at| {
                now.saturating_duration_since(at) < self.rotation_refresh_interval
            });
            match mode {
                RefreshMode::IfStale if fresh => return Ok(()),
                RefreshMode::IfStale if attempted_recently => {
                    // 直近の再取得が失敗している。連続した外部リクエストを避ける。
                    return Err(AccessAuthError::KeysUnavailable);
                }
                RefreshMode::ForRotation if attempted_recently => {
                    // 別リクエストが直前に更新済み。現在のスナップショットを再利用する。
                    return Ok(());
                }
                _ => {}
            }
        }

        let fetched = self.fetch_keys().await;
        let attempted_at = Instant::now();
        let mut state = self.cache.write().await;
        state.last_attempt_at = Some(attempted_at);
        match fetched {
            Ok(keys) => {
                state.keys = keys;
                state.fetched_at = Some(attempted_at);
                Ok(())
            }
            Err(error) => Err(error),
        }
    }

    async fn fetch_keys(&self) -> Result<HashMap<String, DecodingKey>, AccessAuthError> {
        let response = self
            .client
            .get(&self.certs_url)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(|_| AccessAuthError::KeysUnavailable)?;
        if !response.status().is_success() {
            return Err(AccessAuthError::KeysUnavailable);
        }
        let jwks = response
            .json::<JwkSet>()
            .await
            .map_err(|_| AccessAuthError::InvalidKeys)?;
        parse_jwks(&jwks)
    }
}

fn validation_for(settings: &CloudflareAccessConfig) -> Validation {
    let mut validation = Validation::new(Algorithm::RS256);
    validation.leeway = 0;
    validation.reject_tokens_expiring_in_less_than = 0;
    validation.validate_exp = true;
    validation.validate_nbf = true;
    validation.validate_aud = true;
    validation.set_audience(std::slice::from_ref(&settings.audience));
    validation.set_issuer(std::slice::from_ref(&settings.issuer));
    validation.set_required_spec_claims(&["exp", "iss", "aud"]);
    validation
}

fn parse_jwks(jwks: &JwkSet) -> Result<HashMap<String, DecodingKey>, AccessAuthError> {
    let mut keys = HashMap::new();
    for jwk in &jwks.keys {
        if !is_rs256_verification_key(jwk) {
            continue;
        }
        let Some(kid) = jwk
            .common
            .key_id
            .as_deref()
            .map(str::trim)
            .filter(|kid| !kid.is_empty())
        else {
            continue;
        };
        let Ok(decoding_key) = DecodingKey::from_jwk(jwk) else {
            continue;
        };
        keys.entry(kid.to_string()).or_insert(decoding_key);
    }
    if keys.is_empty() {
        return Err(AccessAuthError::InvalidKeys);
    }
    Ok(keys)
}

fn is_rs256_verification_key(jwk: &jsonwebtoken::jwk::Jwk) -> bool {
    if !matches!(jwk.algorithm, AlgorithmParameters::RSA(_)) {
        return false;
    }
    if jwk
        .common
        .key_algorithm
        .is_some_and(|algorithm| algorithm != KeyAlgorithm::RS256)
    {
        return false;
    }
    if jwk
        .common
        .public_key_use
        .as_ref()
        .is_some_and(|usage| *usage != PublicKeyUse::Signature)
    {
        return false;
    }
    if jwk
        .common
        .key_operations
        .as_ref()
        .is_some_and(|operations| !operations.contains(&KeyOperations::Verify))
    {
        return false;
    }
    true
}

fn map_decode_error(kind: &ErrorKind) -> AccessAuthError {
    match kind {
        ErrorKind::InvalidSignature => AccessAuthError::InvalidSignature,
        ErrorKind::ExpiredSignature => AccessAuthError::Expired,
        ErrorKind::ImmatureSignature => AccessAuthError::NotYetValid,
        ErrorKind::InvalidIssuer => AccessAuthError::InvalidIssuer,
        ErrorKind::InvalidAudience => AccessAuthError::InvalidAudience,
        ErrorKind::InvalidAlgorithm
        | ErrorKind::UnsupportedAlgorithm
        | ErrorKind::MissingAlgorithm
        | ErrorKind::InvalidAlgorithmName => AccessAuthError::InvalidAlgorithm,
        ErrorKind::MissingRequiredClaim(_)
        | ErrorKind::InvalidClaimFormat(_)
        | ErrorKind::Json(_)
        | ErrorKind::Utf8(_)
        | ErrorKind::Base64(_) => AccessAuthError::InvalidClaims,
        _ => AccessAuthError::InvalidToken,
    }
}

#[cfg(test)]
mod tests;
