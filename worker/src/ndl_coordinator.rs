use dantalian::ndl_authority::{AUTHORITY_BATCH_SIZE, AUTHORITY_ENDPOINT, build_authority_query};
use dantalian::ndl_rate_limit::{NdlCooldown, RateLimitDecision};
use dantalian::ndl_search::{MAXIMUM_RECORDS, RECORD_SCHEMA, SRU_ENDPOINT, isbn_query};
use dantalian::open_library::{
    SEARCH_ENDPOINT, SEARCH_FIELDS, SEARCH_LIMIT, search_query, user_agent,
};
use futures_util::future::{Either, select};
use futures_util::lock::{Mutex, MutexGuard};
use futures_util::pin_mut;
use serde::Deserialize;
use std::time::Duration;
use url::{Url, form_urlencoded};
use worker::wasm_bindgen;
use worker::{
    AbortController, Delay, DurableObject, Env, Fetch, Headers, Method, Request, RequestInit,
    Response, Result, State, Storage, durable_object,
};

use crate::external_api::lookup_error::{
    LookupError, UpstreamLog, log_upstream, now_ms, retry_after_header_seconds,
};
use crate::external_api::{MAX_EXTERNAL_RESPONSE_BYTES, read_bytes_limited, read_text_limited};

const INTERVAL: Duration = Duration::from_secs(2);
/// NDL requests may legitimately take longer than the old 10s budget while
/// their bodies stream in; the coordinator waits up to 30s for headers and
/// body combined. Open Library keeps the previous 10s budget.
const NDL_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const OPEN_LIBRARY_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const COOLDOWN_STORAGE_KEY: &str = "ndl_cooldown";
/// Marks who produced a coordinator response so the outer Worker can tell an
/// upstream HTTP status from a coordinator-generated failure:
/// `upstream` | `cooldown_active` | `coordinator_timeout` | `network_error` |
/// `response_error`.
pub(crate) const UPSTREAM_OUTCOME_HEADER: &str = "x-dantalian-upstream-outcome";

#[durable_object(fetch)]
pub struct NdlCoordinator {
    gate: Mutex<()>,
    /// Lazily loaded shared NDL cooldown; `None` until first read from
    /// Durable Object storage. Persisted on every change so the cooldown
    /// (and its backoff escalation) survives DO eviction.
    cooldown: Mutex<Option<NdlCooldown>>,
    storage: Storage,
    open_library_user_agent: std::borrow::Cow<'static, str>,
}

impl DurableObject for NdlCoordinator {
    fn new(state: State, env: Env) -> Self {
        let contact = env
            .var("OPEN_LIBRARY_CONTACT")
            .ok()
            .map(|value| value.to_string());
        Self {
            gate: Mutex::new(()),
            cooldown: Mutex::new(None),
            storage: state.storage(),
            open_library_user_agent: user_agent(contact.as_deref()),
        }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        if req.method() != Method::Post {
            return Response::error("Method not allowed", 405);
        }
        let (outbound, provider, operation, is_ndl, timeout) = match req.path().as_str() {
            "/sru" => {
                #[derive(Deserialize)]
                struct Input {
                    isbn: String,
                }
                let input: Input = req.json().await?;
                let mut url = Url::parse(SRU_ENDPOINT)?;
                url.query_pairs_mut()
                    .append_pair("operation", "searchRetrieve")
                    .append_pair("version", "1.2")
                    .append_pair("recordSchema", RECORD_SCHEMA)
                    .append_pair("onlyBib", "true")
                    .append_pair("maximumRecords", MAXIMUM_RECORDS)
                    .append_pair("startRecord", "1")
                    .append_pair("recordPacking", "xml")
                    .append_pair("query", &isbn_query(&input.isbn));
                (
                    ndl_request(url.as_str(), None)?,
                    "NDL",
                    "sru",
                    true,
                    NDL_REQUEST_TIMEOUT,
                )
            }
            "/authorities" => {
                #[derive(Deserialize)]
                struct Input {
                    names: Vec<String>,
                }
                let input: Input = req.json().await?;
                if input.names.is_empty() || input.names.len() > AUTHORITY_BATCH_SIZE {
                    return Response::error("Invalid authority batch size", 400);
                }
                let names: Vec<&str> = input.names.iter().map(String::as_str).collect();
                let body = form_urlencoded::Serializer::new(String::new())
                    .append_pair("query", &build_authority_query(&names))
                    .append_pair("format", "json")
                    .finish();
                (
                    ndl_request(AUTHORITY_ENDPOINT, Some(body))?,
                    "NDL",
                    "authorities",
                    true,
                    NDL_REQUEST_TIMEOUT,
                )
            }
            "/open-library" => {
                #[derive(Deserialize)]
                struct Input {
                    isbns: Vec<String>,
                }
                let input: Input = req.json().await?;
                if input.isbns.is_empty() || input.isbns.len() > 2 {
                    return Response::error("Invalid ISBN variant count", 400);
                }
                let mut url = Url::parse(SEARCH_ENDPOINT)?;
                url.query_pairs_mut()
                    .append_pair("q", &search_query(&input.isbns))
                    .append_pair("fields", SEARCH_FIELDS)
                    .append_pair("limit", SEARCH_LIMIT);
                let headers = Headers::new();
                headers.set("User-Agent", self.open_library_user_agent.as_ref())?;
                headers.set("Accept", "application/json")?;
                let mut init = RequestInit::new();
                init.with_headers(headers);
                (
                    Request::new_with_init(url.as_str(), &init)?,
                    "Open Library",
                    "open-library",
                    false,
                    OPEN_LIBRARY_REQUEST_TIMEOUT,
                )
            }
            _ => return Response::error("Not found", 404),
        };
        let started_ms = now_ms();
        // Shared-cooldown check before the pacing gate: a request that
        // arrives while NDL is cooling down is rejected immediately instead
        // of queueing behind the gate first. Open Library is never blocked
        // by the NDL cooldown; it only shares the pacing gate below.
        if is_ndl {
            if let Some(response) = self.cooldown_block_response(operation, started_ms).await? {
                return Ok(response);
            }
        }
        let _guard = self.acquire().await;
        // Re-check after acquiring the gate: this request may have queued
        // while another isolate's upstream call collected the 429 that
        // started the cooldown, and it must not hit upstream now.
        if is_ndl {
            if let Some(response) = self.cooldown_block_response(operation, started_ms).await? {
                return Ok(response);
            }
        }
        let fetch_started_ms = now_ms();
        match fetch_upstream(outbound, provider, timeout).await {
            Ok(upstream) => {
                let status = upstream.status;
                let completed_ms = now_ms();
                let duration_ms = completed_ms.saturating_sub(fetch_started_ms);
                let parsed_retry_after = upstream
                    .retry_after
                    .as_deref()
                    .and_then(retry_after_header_seconds);
                let mut retry_after_override = None;
                let mut decision: Option<RateLimitDecision> = None;
                let mut consecutive_rate_limits = None;
                if is_ndl {
                    if status == 429 {
                        let recorded = self
                            .record_rate_limited(completed_ms, parsed_retry_after)
                            .await;
                        // The effective cooldown (never shorter than the
                        // upstream Retry-After) is what the outer client
                        // receives; when upstream sent no Retry-After this
                        // is exactly the computed backoff.
                        retry_after_override = Some(recorded.cooldown_seconds.to_string());
                        consecutive_rate_limits = Some(recorded.consecutive_rate_limits);
                        decision = Some(recorded);
                    } else if (200..300).contains(&status) {
                        let snapshot = self.record_success().await;
                        consecutive_rate_limits = Some(snapshot.consecutive_rate_limits());
                    } else {
                        consecutive_rate_limits =
                            Some(self.cooldown_snapshot().await.consecutive_rate_limits());
                    }
                }
                let outcome = if (200..300).contains(&status) {
                    "success"
                } else if status == 429 {
                    "rate_limited"
                } else {
                    "upstream_error"
                };
                let detail = format!("{provider} upstream responded HTTP {status}");
                log_upstream(UpstreamLog {
                    event: if is_ndl {
                        "ndl_upstream_response"
                    } else {
                        "open_library_upstream_response"
                    },
                    provider,
                    operation,
                    upstream_status: Some(status),
                    duration_ms,
                    outcome,
                    failure_cause: if outcome == "success" {
                        None
                    } else if status == 429 {
                        Some("rate_limited")
                    } else {
                        Some("upstream_status")
                    },
                    retry_after_seconds: parsed_retry_after,
                    cooldown_seconds: decision.as_ref().map(|value| value.cooldown_seconds),
                    backoff_seconds: decision.as_ref().map(|value| value.backoff_seconds),
                    consecutive_rate_limits,
                    detail: &detail,
                    warn: outcome != "success",
                });
                upstream_passthrough(upstream, retry_after_override)
            }
            Err(FetchFailure::Timeout) => {
                let detail = format!(
                    "{provider} request timed out after {} seconds in Worker coordinator",
                    timeout.as_secs()
                );
                log_upstream(UpstreamLog {
                    event: if is_ndl {
                        "ndl_coordinator_timeout"
                    } else {
                        "open_library_coordinator_timeout"
                    },
                    provider,
                    operation,
                    upstream_status: None,
                    duration_ms: now_ms().saturating_sub(fetch_started_ms),
                    outcome: "coordinator_timeout",
                    failure_cause: Some("timeout"),
                    retry_after_seconds: None,
                    cooldown_seconds: None,
                    backoff_seconds: None,
                    consecutive_rate_limits: None,
                    detail: &detail,
                    warn: true,
                });
                internal_response(504, detail, "coordinator_timeout", None)
            }
            Err(FetchFailure::Network(detail)) => {
                log_upstream(UpstreamLog {
                    event: if is_ndl {
                        "ndl_coordinator_error"
                    } else {
                        "open_library_coordinator_error"
                    },
                    provider,
                    operation,
                    upstream_status: None,
                    duration_ms: now_ms().saturating_sub(fetch_started_ms),
                    outcome: "network_error",
                    failure_cause: Some("transport"),
                    retry_after_seconds: None,
                    cooldown_seconds: None,
                    backoff_seconds: None,
                    consecutive_rate_limits: None,
                    detail: &detail,
                    warn: true,
                });
                internal_response(502, detail, "network_error", None)
            }
            Err(FetchFailure::ResponseError(detail)) => {
                log_upstream(UpstreamLog {
                    event: if is_ndl {
                        "ndl_coordinator_error"
                    } else {
                        "open_library_coordinator_error"
                    },
                    provider,
                    operation,
                    upstream_status: None,
                    duration_ms: now_ms().saturating_sub(fetch_started_ms),
                    outcome: "response_error",
                    failure_cause: Some("response_error"),
                    retry_after_seconds: None,
                    cooldown_seconds: None,
                    backoff_seconds: None,
                    consecutive_rate_limits: None,
                    detail: &detail,
                    warn: true,
                });
                internal_response(502, detail, "response_error", None)
            }
        }
    }
}

impl NdlCoordinator {
    async fn acquire(&self) -> MutexGuard<'_, ()> {
        let guard = loop {
            if let Some(guard) = self.gate.try_lock() {
                break guard;
            }
            // A timer belongs to this invocation; a cross-invocation mutex waker
            // alone would be treated as a hung request by the Workers runtime.
            Delay::from(INTERVAL).await;
        };
        Delay::from(INTERVAL).await;
        guard
    }

    /// `Some(response)` when the shared NDL cooldown is active: a locally
    /// generated 429 carrying the remaining cooldown, without any upstream
    /// request. `None` when upstream traffic may proceed.
    async fn cooldown_block_response(
        &self,
        operation: &str,
        started_ms: u64,
    ) -> Result<Option<Response>> {
        let cooldown = self.cooldown_snapshot().await;
        let current_ms = now_ms();
        if !cooldown.is_cooling_down(current_ms) {
            return Ok(None);
        }
        let remaining_seconds = cooldown.remaining_seconds(current_ms);
        let detail = "NDL request rejected by shared cooldown without contacting upstream";
        log_upstream(UpstreamLog {
            event: "ndl_cooldown_active",
            provider: "NDL",
            operation,
            upstream_status: None,
            duration_ms: current_ms.saturating_sub(started_ms),
            outcome: "cooldown_active",
            failure_cause: Some("cooldown"),
            retry_after_seconds: Some(remaining_seconds),
            cooldown_seconds: Some(remaining_seconds),
            backoff_seconds: None,
            consecutive_rate_limits: Some(cooldown.consecutive_rate_limits()),
            detail,
            warn: true,
        });
        Ok(Some(internal_response(
            429,
            format!("NDL shared cooldown active; retry after {remaining_seconds} seconds"),
            "cooldown_active",
            Some(&remaining_seconds.to_string()),
        )?))
    }

    async fn ensure_cooldown_loaded(&self) {
        let mut slot = self.cooldown.lock().await;
        if slot.is_some() {
            return;
        }
        match self.storage.get::<NdlCooldown>(COOLDOWN_STORAGE_KEY).await {
            Ok(stored) => *slot = Some(stored.unwrap_or_default()),
            Err(error) => {
                let detail =
                    format!("Failed to load NDL cooldown from Durable Object storage: {error}");
                log_upstream(UpstreamLog {
                    event: "ndl_cooldown_storage_error",
                    provider: "NDL",
                    operation: "cooldown",
                    upstream_status: None,
                    duration_ms: 0,
                    outcome: "storage_load_failed",
                    failure_cause: Some("storage"),
                    retry_after_seconds: None,
                    cooldown_seconds: None,
                    backoff_seconds: None,
                    consecutive_rate_limits: None,
                    detail: &detail,
                    warn: true,
                });
            }
        }
    }

    async fn cooldown_snapshot(&self) -> NdlCooldown {
        self.ensure_cooldown_loaded().await;
        let slot = self.cooldown.lock().await;
        slot.unwrap_or_default()
    }

    async fn record_rate_limited(
        &self,
        at_ms: u64,
        retry_after_seconds: Option<u64>,
    ) -> RateLimitDecision {
        self.ensure_cooldown_loaded().await;
        let (decision, snapshot) = {
            let mut slot = self.cooldown.lock().await;
            let cooldown = slot.get_or_insert_with(NdlCooldown::default);
            let decision = cooldown.record_rate_limited(at_ms, retry_after_seconds);
            (decision, *cooldown)
        };
        self.persist_cooldown(snapshot).await;
        decision
    }

    /// A completed 2xx NDL response (body fully read) resets the cooldown
    /// escalation; the reset is persisted only when state actually changed.
    async fn record_success(&self) -> NdlCooldown {
        self.ensure_cooldown_loaded().await;
        let (changed, snapshot) = {
            let mut slot = self.cooldown.lock().await;
            let cooldown = slot.get_or_insert_with(NdlCooldown::default);
            let changed = cooldown.record_success();
            (changed, *cooldown)
        };
        if changed {
            self.persist_cooldown(snapshot).await;
        }
        snapshot
    }

    async fn persist_cooldown(&self, cooldown: NdlCooldown) {
        if let Err(error) = self.storage.put(COOLDOWN_STORAGE_KEY, cooldown).await {
            let detail = format!("Failed to persist NDL cooldown: {error}");
            log_upstream(UpstreamLog {
                event: "ndl_cooldown_storage_error",
                provider: "NDL",
                operation: "cooldown",
                upstream_status: None,
                duration_ms: 0,
                outcome: "storage_store_failed",
                failure_cause: Some("storage"),
                retry_after_seconds: None,
                cooldown_seconds: None,
                backoff_seconds: None,
                consecutive_rate_limits: Some(cooldown.consecutive_rate_limits()),
                detail: &detail,
                warn: true,
            });
        }
    }
}

fn ndl_request(url: &str, body: Option<String>) -> Result<Request> {
    let headers = Headers::new();
    headers.set(
        "User-Agent",
        concat!(
            "Dantalian/",
            env!("CARGO_PKG_VERSION"),
            " (+https://github.com/Rumia-Channel/Dantalian)"
        ),
    )?;
    let mut init = RequestInit::new();
    if let Some(body) = body {
        headers.set("Accept", "application/sparql-results+json")?;
        headers.set("Content-Type", "application/x-www-form-urlencoded")?;
        init.with_method(Method::Post).with_body(Some(body.into()));
    } else {
        headers.set("Accept", "application/xml")?;
    }
    init.with_headers(headers);
    Request::new_with_init(url, &init)
}

struct AbortOnDrop(Option<AbortController>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(controller) = self.0.take() {
            controller.abort();
        }
    }
}

struct UpstreamResponse {
    status: u16,
    content_type: Option<String>,
    retry_after: Option<String>,
    bytes: Vec<u8>,
}

enum FetchFailure {
    /// Headers and body did not complete within the provider timeout.
    Timeout,
    /// The upstream request itself failed (network/transport error).
    Network(String),
    /// A response arrived but could not be carried through the coordinator
    /// (unreadable headers, oversized or broken body, ...).
    ResponseError(String),
}

/// Fetch upstream and read the whole body (size-capped) under one timeout
/// covering both the header wait and the body read.
async fn fetch_upstream(
    request: Request,
    label: &str,
    timeout: Duration,
) -> std::result::Result<UpstreamResponse, FetchFailure> {
    let controller = AbortController::default();
    let signal = controller.signal();
    let _abort = AbortOnDrop(Some(controller));
    let fetch = async {
        let response = Fetch::Request(request)
            .send_with_signal(&signal)
            .await
            .map_err(|error| FetchFailure::Network(error.to_string()))?;
        let status = response.status_code();
        let content_type = response
            .headers()
            .get("Content-Type")
            .map_err(|error| FetchFailure::ResponseError(error.to_string()))?;
        let retry_after = response
            .headers()
            .get("Retry-After")
            .map_err(|error| FetchFailure::ResponseError(error.to_string()))?;
        let bytes = read_bytes_limited(response, label, MAX_EXTERNAL_RESPONSE_BYTES)
            .await
            .map_err(|error| FetchFailure::ResponseError(error.to_string()))?;
        Ok(UpstreamResponse {
            status,
            content_type,
            retry_after,
            bytes,
        })
    };
    let delay = Delay::from(timeout);
    pin_mut!(fetch, delay);
    match select(fetch, delay).await {
        Either::Left((result, _)) => result,
        Either::Right((_, pending)) => {
            drop(pending);
            Err(FetchFailure::Timeout)
        }
    }
}

/// Pass an upstream response through the coordinator, preserving its status,
/// `Content-Type`, and `Retry-After` (or the effective cooldown override for
/// NDL 429s), and marking it as upstream-originated.
fn upstream_passthrough(
    upstream: UpstreamResponse,
    retry_after_override: Option<String>,
) -> Result<Response> {
    let headers = Headers::new();
    if let Some(content_type) = upstream.content_type.as_deref() {
        headers.set("Content-Type", content_type)?;
    }
    if let Some(retry_after) =
        retry_after_override.or(upstream.retry_after.as_deref().map(str::to_string))
    {
        headers.set("Retry-After", &retry_after)?;
    }
    headers.set(UPSTREAM_OUTCOME_HEADER, "upstream")?;
    Ok(Response::from_bytes(upstream.bytes)?
        .with_status(upstream.status)
        .with_headers(headers))
}

/// Build a coordinator-generated response (cooldown, timeout, network or
/// response error). The outcome header keeps these distinguishable from a
/// status actually returned by the upstream service.
fn internal_response(
    status: u16,
    body: String,
    outcome: &str,
    retry_after: Option<&str>,
) -> Result<Response> {
    let headers = Headers::new();
    headers.set("Content-Type", "text/plain; charset=utf-8")?;
    headers.set(UPSTREAM_OUTCOME_HEADER, outcome)?;
    if let Some(retry_after) = retry_after {
        headers.set("Retry-After", retry_after)?;
    }
    Ok(Response::from_bytes(body.into_bytes())?
        .with_status(status)
        .with_headers(headers))
}

/// Send one JSON command to the coordinator DO and map the reply back to
/// either the upstream body (2xx) or a typed `LookupError`. The DO reply's
/// outcome header — never its bare status — decides whether a non-2xx came
/// from upstream or from the coordinator itself.
pub(crate) async fn request(
    env: &Env,
    path: &str,
    body: String,
    provider: &'static str,
) -> std::result::Result<String, LookupError> {
    let operation = path.trim_start_matches('/');
    let transport = |detail: String| LookupError::Transport { provider, detail };
    let namespace = env
        .durable_object("NDL_COORDINATOR")
        .map_err(|error| transport(error.to_string()))?;
    let stub = namespace
        .id_from_name("ndl")
        .map_err(|error| transport(error.to_string()))?
        .get_stub()
        .map_err(|error| transport(error.to_string()))?;
    let headers = Headers::new();
    headers
        .set("Content-Type", "application/json")
        .map_err(|error| transport(error.to_string()))?;
    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_headers(headers)
        .with_body(Some(body.into()));
    let request = Request::new_with_init(&format!("https://ndl.internal{path}"), &init)
        .map_err(|error| transport(error.to_string()))?;
    let started_ms = now_ms();
    let response = match stub.fetch_with_request(request).await {
        Ok(response) => response,
        Err(error) => {
            let detail = error.to_string();
            log_upstream(UpstreamLog {
                event: if provider == "NDL" {
                    "ndl_coordinator_error"
                } else {
                    "open_library_coordinator_error"
                },
                provider,
                operation,
                upstream_status: None,
                duration_ms: now_ms().saturating_sub(started_ms),
                outcome: "network_error",
                failure_cause: Some("transport"),
                retry_after_seconds: None,
                cooldown_seconds: None,
                backoff_seconds: None,
                consecutive_rate_limits: None,
                detail: &detail,
                warn: true,
            });
            return Err(transport(detail));
        }
    };
    let status = response.status_code();
    let outcome = response
        .headers()
        .get(UPSTREAM_OUTCOME_HEADER)
        .ok()
        .flatten();
    let retry_after_seconds = response
        .headers()
        .get("Retry-After")
        .ok()
        .flatten()
        .as_deref()
        .and_then(retry_after_header_seconds);
    match outcome.as_deref() {
        Some("upstream") if (200..300).contains(&status) => read_text_limited(response, provider)
            .await
            .map_err(|error| {
                let detail = error.to_string();
                log_upstream(UpstreamLog {
                    event: "upstream_response_invalid",
                    provider,
                    operation,
                    upstream_status: Some(status),
                    duration_ms: now_ms().saturating_sub(started_ms),
                    outcome: "invalid_response",
                    failure_cause: Some("invalid_response"),
                    retry_after_seconds,
                    cooldown_seconds: None,
                    backoff_seconds: None,
                    consecutive_rate_limits: None,
                    detail: &detail,
                    warn: true,
                });
                LookupError::InvalidResponse { provider, detail }
            }),
        Some("upstream") => Err(if status == 429 {
            LookupError::RateLimited {
                provider,
                from_cooldown: false,
                retry_after_seconds,
            }
        } else {
            LookupError::UpstreamStatus {
                provider,
                status,
                retry_after_seconds,
            }
        }),
        Some("cooldown_active") => {
            let detail = format!("{provider} request blocked by shared cooldown");
            log_upstream(UpstreamLog {
                event: "ndl_cooldown_active",
                provider,
                operation,
                upstream_status: None,
                duration_ms: now_ms().saturating_sub(started_ms),
                outcome: "cooldown_active",
                failure_cause: Some("cooldown"),
                retry_after_seconds,
                cooldown_seconds: retry_after_seconds,
                backoff_seconds: None,
                consecutive_rate_limits: None,
                detail: &detail,
                warn: true,
            });
            Err(LookupError::RateLimited {
                provider,
                from_cooldown: true,
                retry_after_seconds,
            })
        }
        Some("coordinator_timeout") => Err(LookupError::Timeout {
            provider,
            timeout_seconds: if provider == "NDL" {
                NDL_REQUEST_TIMEOUT.as_secs()
            } else {
                OPEN_LIBRARY_REQUEST_TIMEOUT.as_secs()
            },
        }),
        Some("network_error") => {
            let detail = response_text(response).await;
            Err(transport(if detail.is_empty() {
                format!("coordinator returned HTTP {status}")
            } else {
                detail
            }))
        }
        Some("response_error") => {
            let detail = response_text(response).await;
            Err(LookupError::InvalidResponse {
                provider,
                detail: if detail.is_empty() {
                    format!("coordinator returned HTTP {status}")
                } else {
                    detail
                },
            })
        }
        _ => {
            let detail = response_text(response).await;
            Err(transport(if detail.is_empty() {
                format!("coordinator returned HTTP {status}")
            } else {
                format!("coordinator returned HTTP {status}: {detail}")
            }))
        }
    }
}

async fn response_text(mut response: Response) -> String {
    match response.text().await {
        Ok(text) => text.trim().to_string(),
        Err(_) => String::new(),
    }
}
