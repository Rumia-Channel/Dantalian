//! Persistent audio job queue API for the Native Server profile.
//!
//! The HTTP shapes mirror the Worker contract:
//! - submit / get / retry
//! - processor claim / renew / complete / fail (pool routes under
//!   /api/internal/audio/jobs and per-job routes under
//!   /api/internal/audio/jobs/:id; legacy public aliases are accepted with the
//!   general API token for older polling processors).

use std::collections::HashSet;

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};

use crate::{
    AppState,
    api::error::{ApiError, error_response},
    application::{
        audio_jobs::{AudioJobService, DEFAULT_AUDIO_BITRATE_KBPS, prepare_request},
        error::AppError,
    },
    audio_encoding::AudioDataSaverConfig,
    ports::{
        audio_jobs::{
            AudioJob, AudioJobClaim, AudioJobFailure, DEFAULT_AUDIO_JOB_LEASE_SECONDS,
            MAX_AUDIO_JOB_ATTEMPTS,
        },
        object_storage::{AudioCodec, ObjectStorage, audio_object_keys},
    },
};

const MIN_LEASE_SECONDS: u64 = 30;
const MAX_LEASE_SECONDS: u64 = 3_600;
const MAX_BACKOFF_SECONDS: u64 = 86_400;

#[derive(Debug, Deserialize)]
pub struct CreateAudioJobRequest {
    pub input_object_key: String,
    pub output_object_key: String,
    pub codec: AudioCodec,
    #[serde(default)]
    pub bitrate_kbps: Option<u32>,
    #[serde(default)]
    pub idempotency_key: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ClaimRequest {
    pub processor_id: String,
    #[serde(default)]
    pub lease_seconds: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ClaimBody {
    pub claim: AudioJobClaim,
}

#[derive(Debug, Deserialize)]
pub struct RenewRequest {
    pub claim: AudioJobClaim,
    #[serde(default)]
    pub lease_seconds: Option<u64>,
}

#[derive(Debug, Deserialize)]
pub struct FailureBody {
    pub claim: AudioJobClaim,
    pub failure: AudioJobFailure,
}

fn service(state: &AppState) -> AudioJobService<crate::db::Db> {
    AudioJobService::new(state.db.clone())
}

fn valid_job_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_processor_id(value: &str) -> Result<(), AppError> {
    let value = value.trim();
    if value.is_empty()
        || value.len() > 128
        || value.chars().any(|character| character.is_control())
    {
        return Err(AppError::Validation(
            "processor_id must be 1-128 printable characters".to_string(),
        ));
    }
    Ok(())
}

fn job_id_path(id: &str) -> Result<&str, AppError> {
    if valid_job_id(id) {
        Ok(id)
    } else {
        Err(AppError::Validation(
            "audio job id must be a 32-character hex id".to_string(),
        ))
    }
}

fn lease_seconds(requested: Option<u64>) -> u64 {
    requested
        .unwrap_or(DEFAULT_AUDIO_JOB_LEASE_SECONDS)
        .clamp(MIN_LEASE_SECONDS, MAX_LEASE_SECONDS)
}

fn validate_claim_path(id: &str, claim: &AudioJobClaim) -> Result<(), AppError> {
    let id = job_id_path(id)?;
    if claim.job.id != id {
        return Err(AppError::Validation(
            "job id in path does not match claim".to_string(),
        ));
    }
    Ok(())
}

fn api_result<T: Serialize>(status: StatusCode, value: &T) -> Result<Response, ApiError> {
    Ok((status, Json(value)).into_response())
}

pub async fn create(
    State(state): State<AppState>,
    Json(body): Json<CreateAudioJobRequest>,
) -> Result<Response, ApiError> {
    let request = prepare_request(
        body.input_object_key,
        body.output_object_key,
        body.codec,
        Some(body.bitrate_kbps.unwrap_or(DEFAULT_AUDIO_BITRATE_KBPS)),
        body.idempotency_key,
    )
    .map_err(error_response)?;
    let job = service(&state)
        .submit(state.object_storage.as_ref(), request)
        .await
        .map_err(error_response)?;
    api_result(StatusCode::ACCEPTED, &job)
}

pub async fn get_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = job_id_path(&id).map_err(error_response)?;
    let job = service(&state).get(id).await.map_err(error_response)?;
    api_result(StatusCode::OK, &job)
}

pub async fn retry(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = job_id_path(&id).map_err(error_response)?;
    let job = service(&state).retry(id).await.map_err(error_response)?;
    api_result(StatusCode::ACCEPTED, &job)
}

pub async fn claim_pool(
    State(state): State<AppState>,
    Json(body): Json<ClaimRequest>,
) -> Result<Response, ApiError> {
    if let Err(error) = valid_processor_id(&body.processor_id) {
        return Err(error_response(error));
    }
    let lease = lease_seconds(body.lease_seconds);
    let claim = service(&state)
        .claim_next(body.processor_id.trim(), lease)
        .await
        .map_err(error_response)?;
    match claim {
        Some(claim) => api_result(StatusCode::OK, &claim),
        None => Ok(StatusCode::NO_CONTENT.into_response()),
    }
}

pub async fn claim_by_id(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<ClaimRequest>,
) -> Result<Response, ApiError> {
    let id = job_id_path(&id).map_err(error_response)?;
    if let Err(error) = valid_processor_id(&body.processor_id) {
        return Err(error_response(error));
    }
    let lease = lease_seconds(body.lease_seconds);
    let claim = service(&state)
        .claim_by_id(id, body.processor_id.trim(), lease)
        .await
        .map_err(error_response)?;
    match claim {
        Some(claim) => api_result(StatusCode::OK, &claim),
        None => Ok(StatusCode::NO_CONTENT.into_response()),
    }
}

fn renew_lease_for(
    _state: &AppState,
    _claim: &AudioJobClaim,
    requested: Option<u64>,
) -> Result<u64, ApiError> {
    Ok(lease_seconds(requested))
}

pub async fn renew(
    State(state): State<AppState>,
    Json(body): Json<RenewRequest>,
) -> Result<Response, ApiError> {
    let lease = renew_lease_for(&state, &body.claim, body.lease_seconds)?;
    let claim = service(&state)
        .renew_lease(&body.claim, lease)
        .await
        .map_err(error_response)?;
    api_result(StatusCode::OK, &claim)
}

pub async fn renew_by_id(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RenewRequest>,
) -> Result<Response, ApiError> {
    validate_claim_path(&id, &body.claim).map_err(error_response)?;
    let lease = lease_seconds(body.lease_seconds);
    let claim = service(&state)
        .renew_lease(&body.claim, lease)
        .await
        .map_err(error_response)?;
    api_result(StatusCode::OK, &claim)
}

pub async fn complete(
    State(state): State<AppState>,
    Json(body): Json<ClaimBody>,
) -> Result<Response, ApiError> {
    let job = service(&state)
        .complete(state.object_storage.as_ref(), &body.claim)
        .await
        .map_err(error_response)?;
    api_result(StatusCode::OK, &job)
}

pub async fn complete_by_id(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<ClaimBody>,
) -> Result<Response, ApiError> {
    validate_claim_path(&id, &body.claim).map_err(error_response)?;
    let job = service(&state)
        .complete(state.object_storage.as_ref(), &body.claim)
        .await
        .map_err(error_response)?;
    api_result(StatusCode::OK, &job)
}

pub async fn fail(
    State(state): State<AppState>,
    Json(body): Json<FailureBody>,
) -> Result<Response, ApiError> {
    let failure = normalize_failure(body.failure);
    let job = service(&state)
        .fail(&body.claim, failure)
        .await
        .map_err(error_response)?;
    api_result(StatusCode::OK, &job)
}

pub async fn fail_by_id(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<FailureBody>,
) -> Result<Response, ApiError> {
    validate_claim_path(&id, &body.claim).map_err(error_response)?;
    let failure = normalize_failure(body.failure);
    let job = service(&state)
        .fail(&body.claim, failure)
        .await
        .map_err(error_response)?;
    api_result(StatusCode::OK, &job)
}

/// Validates the processor failure backoff clamp before it reaches storage.
/// (The repository clamps as well; this keeps the HTTP layer's error mapping
/// close to the Worker contract.)
pub fn normalize_failure(mut failure: AudioJobFailure) -> AudioJobFailure {
    failure.backoff_seconds = failure.backoff_seconds.min(MAX_BACKOFF_SECONDS);
    if failure.error_summary.trim().is_empty() {
        failure.error_summary = "audio processor failed".to_string();
    }
    if failure.error_summary.len() > 1000 {
        failure.error_summary.truncate(1000);
    }
    failure
}

fn source_extension(file_name: Option<&str>, file_hash: &str) -> Option<String> {
    let from_name = file_name.and_then(|name| {
        name.rsplit_once('.')
            .map(|(_, extension)| extension)
            .and_then(crate::audio_encoding::normalize_extension)
    });
    from_name.or_else(|| {
        file_hash
            .rsplit_once('.')
            .and_then(|(_, extension)| crate::audio_encoding::normalize_extension(extension))
    })
}

/// Enqueues Opus/AAC data-saver jobs for one source object. Only the Server
/// profile uses the persistent queue; Local keeps the in-process worker.
pub async fn enqueue_data_saver_jobs(
    state: &AppState,
    file_hash: &str,
    extension: &str,
) -> Result<Vec<AudioJob>, AppError> {
    if !state.is_server() {
        return Ok(Vec::new());
    }
    let config = AudioDataSaverConfig::load(&state.db);
    if !config.applies_to(extension) {
        return Ok(Vec::new());
    }
    let prefix = state
        .object_storage
        .s3_config()
        .and_then(|config| config.normalized_prefix());
    let keys = audio_object_keys(prefix.as_deref(), file_hash, extension)?;
    if !matches!(state.object_storage.head(&keys.original).await, Ok(_)) {
        return Ok(Vec::new());
    }
    let service = service(state);
    let mut created = Vec::new();
    for (codec, output_key) in [(AudioCodec::Opus, keys.opus), (AudioCodec::Aac, keys.aac)] {
        let request = prepare_request(
            keys.original.clone(),
            output_key,
            codec,
            None,
            Some(format!("data-saver:{file_hash}:{}", codec.as_str())),
        )?;
        match service.submit(state.object_storage.as_ref(), request).await {
            Ok(job) => created.push(job),
            Err(AppError::Conflict(_)) | Err(AppError::NotFound) => {
                // Output already exists or the same active job was submitted
                // earlier: nothing to enqueue.
            }
            Err(error) => {
                tracing::warn!(
                    file_hash = %file_hash,
                    codec = %codec.as_str(),
                    "data saver job enqueue failed: {error}"
                );
            }
        }
    }
    Ok(created)
}

/// Scans tracks/sources in the database and enqueues jobs for the configured
/// data-saver extensions. Used on settings changes and by the Server background
/// loop, mirroring the Worker's periodic scan semantics without a Queue.
pub async fn enqueue_all_data_saver_jobs(state: &AppState) -> Result<usize, AppError> {
    if !state.is_server() {
        return Ok(0);
    }
    let config = AudioDataSaverConfig::load(&state.db);
    if !config.enabled || config.extensions.is_empty() {
        return Ok(0);
    }
    let sources = state
        .db
        .list_audio_encoding_sources()
        .map_err(|error| AppError::Database(error.to_string()))?;
    let mut seen = HashSet::new();
    let mut created = 0usize;
    for (file_hash, file_name) in sources {
        if !seen.insert(file_hash.clone()) {
            continue;
        }
        let Some(extension) = source_extension(Some(&file_name), &file_hash) else {
            continue;
        };
        if !config.applies_to(&extension) {
            continue;
        }
        match enqueue_data_saver_jobs(state, &file_hash, &extension).await {
            Ok(jobs) => created += jobs.len(),
            Err(error) => {
                tracing::warn!(file_hash = %file_hash, "data saver scan failed for source: {error}");
            }
        }
    }
    Ok(created)
}

/// Background housekeeping for Server jobs: recovers expired leases and
/// re-enqueues missing data-saver jobs for the current settings.
pub async fn server_audio_maintenance(state: &AppState) -> Result<u32, AppError> {
    let service = service(state);
    let recovered = service.recover_expired().await?;
    let _ = enqueue_all_data_saver_jobs(state).await;
    Ok(recovered)
}

pub fn audio_job_limits() -> serde_json::Value {
    serde_json::json!({
        "max_attempts": MAX_AUDIO_JOB_ATTEMPTS,
        "default_lease_seconds": DEFAULT_AUDIO_JOB_LEASE_SECONDS,
        "min_lease_seconds": MIN_LEASE_SECONDS,
        "max_lease_seconds": MAX_LEASE_SECONDS,
        "default_bitrate_kbps": DEFAULT_AUDIO_BITRATE_KBPS,
    })
}
