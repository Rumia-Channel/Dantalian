//! Presigned browser-to-Wasabi multipart upload sessions for the Native Server
//! profile. The HTTP contract is byte-for-byte compatible with the Worker's
//! multipart API; only the transport (axum + SQLite) differs.

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    AppState,
    api::error::{ApiError, error_response},
    application::error::AppError,
    db::multipart_uploads::MultipartUploadSession,
    ports::object_storage::{
        MULTIPART_PART_SIZE, MultipartPart, MultipartUploadStorage, ObjectKind, ObjectStorage,
    },
    server_config::DEFAULT_MULTIPART_SESSION_TTL_SECONDS,
};

const OWNER_SCOPE: &str = "api-token";
const MAX_MULTIPART_SIZE: u64 = 5 * 1024 * 1024 * 1024 * 1024;
const EPUB_KIND: &str = "epub";
const AUDIO_KIND: &str = "audio";
const BOOK_EXTENSIONS: &[&str] = &["epub", "pdf", "zip"];
const AUDIO_EXTENSIONS: &[&str] = &["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "webm"];
const EPUB_CONTENT_TYPES: &[&str] = &[
    "application/epub+zip",
    "application/pdf",
    "application/zip",
    "application/x-zip-compressed",
    "application/octet-stream",
];

#[derive(Debug, Deserialize)]
pub struct MultipartInitRequest {
    pub expected_size: u64,
    pub content_type: String,
    #[serde(default)]
    pub object_kind: Option<String>,
    #[serde(default)]
    pub file_name: Option<String>,
}

#[derive(Debug, Serialize)]
struct MultipartInitResponse {
    id: String,
    object_key: String,
    object_kind: String,
    content_type: String,
    part_size: u64,
    status: &'static str,
}

#[derive(Debug, Serialize)]
struct PartSignResponse {
    upload_url: String,
    part_number: u32,
    expires_in: u64,
}

#[derive(Debug, Deserialize)]
pub struct MultipartCompleteRequest {
    pub parts: Vec<MultipartPartRequest>,
}

#[derive(Debug, Deserialize)]
pub struct MultipartPartRequest {
    pub part_number: u32,
    pub etag: String,
}

#[derive(Debug, Serialize)]
struct MultipartCompleteResponse {
    id: String,
    object_key: String,
    object_kind: String,
    expected_size: u64,
    content_type: String,
    status: &'static str,
}

#[derive(Debug, Deserialize)]
pub struct FinalizeRequest {
    pub session_id: String,
    #[serde(default)]
    pub name: Option<String>,
}

fn now_millis() -> String {
    chrono::Utc::now().timestamp_millis().to_string()
}

fn validate_session_id(value: &str) -> Result<(), AppError> {
    if value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(AppError::Validation(
            "multipart session id must be a 32-character hex id".to_string(),
        ))
    }
}

fn validate_part_number(value: u32) -> Result<(), AppError> {
    if (1..=10_000).contains(&value) {
        Ok(())
    } else {
        Err(AppError::Validation(
            "multipart part number must be between 1 and 10000".to_string(),
        ))
    }
}

fn validate_parts(parts: &[MultipartPartRequest]) -> Result<Vec<MultipartPart>, AppError> {
    if parts.is_empty() {
        return Err(AppError::Validation(
            "multipart completion requires at least one part".to_string(),
        ));
    }
    if parts.len() > 10_000 {
        return Err(AppError::Validation(
            "multipart completion has too many parts".to_string(),
        ));
    }
    let mut validated = Vec::with_capacity(parts.len());
    for (index, part) in parts.iter().enumerate() {
        let expected_number = u32::try_from(index + 1)
            .map_err(|_| AppError::Validation("multipart part number overflow".to_string()))?;
        if part.part_number != expected_number {
            return Err(AppError::Validation(
                "multipart parts must be consecutive starting at 1".to_string(),
            ));
        }
        validate_part_number(part.part_number)?;
        let etag = part.etag.trim();
        if etag.is_empty()
            || etag.len() > 1024
            || etag
                .chars()
                .any(|character| character.is_control() || matches!(character, '<' | '>' | '&'))
        {
            return Err(AppError::Validation("invalid multipart ETag".to_string()));
        }
        validated.push(MultipartPart {
            part_number: part.part_number,
            etag: etag.to_string(),
        });
    }
    Ok(validated)
}

fn sanitize_original_name(name: Option<String>) -> Option<String> {
    let name = name?.trim().to_string();
    if name.is_empty() || name.len() > 512 || name.chars().any(char::is_control) {
        return None;
    }
    // Keep only the final path component: the browser never supplies a path,
    // but reject traversal attempts defensively.
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    if base.is_empty() || base == "." || base == ".." {
        return None;
    }
    Some(base.to_string())
}

fn normalized_extension(file_name: Option<&str>, default: &str) -> String {
    file_name
        .and_then(|name| name.rsplit_once('.'))
        .map(|(_, extension)| extension.trim().to_ascii_lowercase())
        .filter(|extension| {
            !extension.is_empty()
                && extension.len() <= 12
                && extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
        .unwrap_or_else(|| default.to_string())
}

fn object_kind_name(value: Option<&str>) -> Result<&'static str, AppError> {
    match value
        .unwrap_or(EPUB_KIND)
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        EPUB_KIND => Ok(EPUB_KIND),
        AUDIO_KIND => Ok(AUDIO_KIND),
        _ => Err(AppError::Validation(
            "object_kind must be epub or audio".to_string(),
        )),
    }
}

fn validate_content_type(kind: &str, value: &str) -> Result<String, AppError> {
    let content_type = value.trim().to_ascii_lowercase();
    if content_type.is_empty()
        || content_type.len() > 128
        || content_type.chars().any(char::is_control)
    {
        return Err(AppError::Validation("invalid content_type".to_string()));
    }
    let allowed = match kind {
        EPUB_KIND => EPUB_CONTENT_TYPES.contains(&content_type.as_str()),
        AUDIO_KIND => {
            content_type.starts_with("audio/") || content_type == "application/octet-stream"
        }
        _ => false,
    };
    if !allowed {
        return Err(AppError::Validation(format!(
            "content_type is not allowed for {kind} uploads"
        )));
    }
    Ok(content_type)
}

fn validate_init(
    request: &MultipartInitRequest,
    forced_kind: Option<&str>,
) -> Result<(&'static str, String, String), AppError> {
    if !(1..=MAX_MULTIPART_SIZE).contains(&request.expected_size) {
        return Err(AppError::Validation(
            "expected_size must be between 1 byte and 5 TiB".to_string(),
        ));
    }
    let kind = object_kind_name(request.object_kind.as_deref())?;
    if let Some(forced) = forced_kind {
        if kind != forced {
            return Err(AppError::Validation(format!(
                "this endpoint only accepts {forced} multipart uploads"
            )));
        }
    }
    let content_type = validate_content_type(kind, &request.content_type)?;
    let default_extension = if kind == EPUB_KIND { "epub" } else { "bin" };
    let extension = normalized_extension(request.file_name.as_deref(), default_extension);
    let allowed_extensions = if kind == EPUB_KIND {
        BOOK_EXTENSIONS
    } else {
        AUDIO_EXTENSIONS
    };
    if !allowed_extensions.contains(&extension.as_str()) {
        return Err(AppError::Validation(if kind == EPUB_KIND {
            "book uploads must use .epub, .pdf or .zip".to_string()
        } else {
            "audio uploads must use a supported audio extension".to_string()
        }));
    }
    Ok((kind, extension, content_type))
}

fn storage_object_kind(kind: &str) -> ObjectKind {
    if kind == AUDIO_KIND {
        ObjectKind::OriginalAudio
    } else {
        ObjectKind::Epub
    }
}

async fn init_impl(
    state: &AppState,
    request: MultipartInitRequest,
    forced_kind: Option<&str>,
) -> Result<Response, ApiError> {
    let (kind, extension, content_type) =
        validate_init(&request, forced_kind).map_err(error_response)?;
    let id = Uuid::new_v4().simple().to_string();
    let object_key = state
        .object_storage
        .full_key(storage_object_kind(kind), &id, &extension)
        .map_err(error_response)?;
    let provider_upload_id = state
        .object_storage
        .create_multipart_upload(&object_key, &content_type)
        .await
        .map_err(error_response)?;
    let session = MultipartUploadSession {
        id: id.clone(),
        provider_upload_id: provider_upload_id.clone(),
        object_key: object_key.clone(),
        object_kind: kind.to_string(),
        expected_size: request.expected_size,
        content_type: content_type.clone(),
        status: "pending".to_string(),
        owner: OWNER_SCOPE.to_string(),
        created_at: now_millis(),
    };
    if let Err(error) = state.db.insert_multipart_session(&session) {
        let _ = state
            .object_storage
            .abort_multipart_upload(&object_key, &provider_upload_id)
            .await;
        return Err(error_response(error));
    }
    Ok(Json(MultipartInitResponse {
        id,
        object_key,
        object_kind: kind.to_string(),
        content_type,
        part_size: MULTIPART_PART_SIZE,
        status: "pending",
    })
    .into_response())
}

pub async fn init(
    State(state): State<AppState>,
    Json(request): Json<MultipartInitRequest>,
) -> Result<Response, ApiError> {
    init_impl(&state, request, None).await
}

pub async fn init_track_audio(
    State(state): State<AppState>,
    Path((_parent_id, _track_id)): Path<(i64, i64)>,
    Json(request): Json<MultipartInitRequest>,
) -> Result<Response, ApiError> {
    init_impl(&state, request, Some(AUDIO_KIND)).await
}

async fn load_owned_session(
    state: &AppState,
    session_id: &str,
) -> Result<MultipartUploadSession, ApiError> {
    validate_session_id(session_id).map_err(error_response)?;
    let session = state
        .db
        .get_multipart_session(session_id)
        .map_err(error_response)?
        .ok_or_else(|| error_response(AppError::NotFound))?;
    if session.owner != OWNER_SCOPE {
        return Err(error_response(AppError::NotFound));
    }
    Ok(session)
}

async fn sign_part_impl(
    state: &AppState,
    session_id: &str,
    part_number: u32,
) -> Result<Response, ApiError> {
    validate_session_id(session_id).map_err(error_response)?;
    validate_part_number(part_number).map_err(error_response)?;
    let session = load_owned_session(state, session_id).await?;
    if !matches!(session.status.as_str(), "pending" | "uploading") {
        return Err(error_response(AppError::Conflict(
            "multipart session is no longer uploadable".to_string(),
        )));
    }
    let upload_url = state
        .object_storage
        .presigned_upload_part_url(
            &session.object_key,
            &session.provider_upload_id,
            part_number,
        )
        .await
        .map_err(error_response)?;
    if session.status == "pending" {
        state
            .db
            .mark_multipart_uploading(&session.id)
            .map_err(error_response)?;
    }
    let expires_in = state
        .object_storage
        .s3_config()
        .map(|config| config.presign_put_ttl_seconds)
        .unwrap_or(crate::server_config::DEFAULT_PRESIGN_PUT_TTL_SECONDS);
    Ok(Json(PartSignResponse {
        upload_url,
        part_number,
        expires_in,
    })
    .into_response())
}

pub async fn sign_part(
    State(state): State<AppState>,
    Path((session_id, part_number)): Path<(String, u32)>,
) -> Result<Response, ApiError> {
    sign_part_impl(&state, &session_id, part_number).await
}

pub async fn sign_part_track(
    State(state): State<AppState>,
    Path((_parent_id, _track_id, session_id, part_number)): Path<(i64, i64, String, u32)>,
) -> Result<Response, ApiError> {
    sign_part_impl(&state, &session_id, part_number).await
}

async fn complete_impl(
    state: &AppState,
    session_id: &str,
    request: MultipartCompleteRequest,
) -> Result<Response, ApiError> {
    let session = load_owned_session(state, session_id).await?;
    if !matches!(session.status.as_str(), "pending" | "uploading") {
        return Err(error_response(AppError::Conflict(
            "multipart session is no longer completable".to_string(),
        )));
    }
    let parts = validate_parts(&request.parts).map_err(error_response)?;
    let metadata = match state
        .object_storage
        .complete_multipart_upload(&session.object_key, &session.provider_upload_id, &parts)
        .await
    {
        Ok(metadata) => metadata,
        Err(error) => {
            // The provider may have assembled the parts even when a response was
            // unreadable; never leave a newly created object orphaned.
            let _ = state.object_storage.delete(&session.object_key).await;
            let _ = state.db.mark_multipart_failed(&session.id);
            return Err(error_response(error));
        }
    };
    let metadata_matches = metadata.content_length == session.expected_size
        && metadata
            .content_type
            .as_deref()
            .is_none_or(|value| value.eq_ignore_ascii_case(&session.content_type));
    if !metadata_matches {
        let _ = state.object_storage.delete(&session.object_key).await;
        let _ = state.db.mark_multipart_failed(&session.id);
        return Err(error_response(AppError::Conflict(
            "completed object metadata does not match multipart session".to_string(),
        )));
    }
    if let Err(error) = state.db.mark_multipart_complete(&session.id) {
        // Do not leave an object that cannot be finalized.
        let _ = state.object_storage.delete(&session.object_key).await;
        let _ = state.db.mark_multipart_failed(&session.id);
        return Err(error_response(error));
    }
    Ok(Json(MultipartCompleteResponse {
        id: session.id,
        object_key: session.object_key,
        object_kind: session.object_kind,
        expected_size: session.expected_size,
        content_type: session.content_type,
        status: "complete",
    })
    .into_response())
}

pub async fn complete(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
    Json(request): Json<MultipartCompleteRequest>,
) -> Result<Response, ApiError> {
    complete_impl(&state, &session_id, request).await
}

pub async fn complete_track(
    State(state): State<AppState>,
    Path((_parent_id, _track_id, session_id)): Path<(i64, i64, String)>,
    Json(request): Json<MultipartCompleteRequest>,
) -> Result<Response, ApiError> {
    complete_impl(&state, &session_id, request).await
}

async fn abort_impl(state: &AppState, session_id: &str) -> Result<Response, ApiError> {
    let session = load_owned_session(state, session_id).await?;
    if !matches!(session.status.as_str(), "pending" | "uploading") {
        return Err(error_response(AppError::Conflict(
            "multipart session is no longer abortable".to_string(),
        )));
    }
    if let Err(error) = state
        .object_storage
        .abort_multipart_upload(&session.object_key, &session.provider_upload_id)
        .await
    {
        if !matches!(error, AppError::NotFound) {
            return Err(error_response(error));
        }
    }
    state
        .db
        .abort_multipart_session(&session.id)
        .map_err(error_response)?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub async fn abort(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
) -> Result<Response, ApiError> {
    abort_impl(&state, &session_id).await
}

pub async fn abort_track(
    State(state): State<AppState>,
    Path((_parent_id, _track_id, session_id)): Path<(i64, i64, String)>,
) -> Result<Response, ApiError> {
    abort_impl(&state, &session_id).await
}

fn epub_key_parts(object_key: &str) -> Result<(String, String), AppError> {
    let components: Vec<&str> = object_key.split('/').collect();
    if components.len() < 2 || components[components.len() - 2] != "epubs" {
        return Err(AppError::Validation(
            "epub objects must live under the epubs/ prefix".to_string(),
        ));
    }
    let name = components[components.len() - 1];
    let (stem, extension) = name
        .rsplit_once('.')
        .ok_or_else(|| AppError::Validation("invalid epub object name".to_string()))?;
    if stem.is_empty()
        || !stem
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(AppError::Validation("invalid epub object name".to_string()));
    }
    let extension = extension.to_ascii_lowercase();
    if !BOOK_EXTENSIONS.contains(&extension.as_str()) {
        return Err(AppError::Validation(
            "book objects must end with .epub, .pdf or .zip".to_string(),
        ));
    }
    Ok((stem.to_string(), extension))
}

fn audio_key_parts(object_key: &str) -> Result<(String, String), AppError> {
    let components: Vec<&str> = object_key.split('/').collect();
    if components.len() < 2
        || components[components.len() - 2] != "audio"
        || components.contains(&"encoded")
    {
        return Err(AppError::Validation(
            "audio objects must live under the audio/ prefix".to_string(),
        ));
    }
    let name = components[components.len() - 1];
    let (stem, extension) = name
        .rsplit_once('.')
        .ok_or_else(|| AppError::Validation("invalid audio object name".to_string()))?;
    if stem.is_empty()
        || !stem
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(AppError::Validation(
            "invalid audio object name".to_string(),
        ));
    }
    let extension = extension.to_ascii_lowercase();
    if !AUDIO_EXTENSIONS.contains(&extension.as_str()) {
        return Err(AppError::Validation(
            "audio objects must use a supported audio extension".to_string(),
        ));
    }
    Ok((stem.to_string(), extension))
}

async fn verify_completed_object(
    state: &AppState,
    session: &MultipartUploadSession,
) -> Result<(), ApiError> {
    let metadata = state
        .object_storage
        .head(&session.object_key)
        .await
        .map_err(error_response)?;
    if metadata.content_length != Some(session.expected_size) {
        return Err(error_response(AppError::Conflict(
            "uploaded object size does not match the multipart session".to_string(),
        )));
    }
    Ok(())
}

/// Restores a finalized session to complete if the following media-table write
/// failed, so the operator/client can retry without losing the uploaded object.
fn compensating_complete(state: &AppState, session_id: &str) {
    let conn = state.db.0.lock();
    let _ = conn.execute(
        "UPDATE multipart_uploads SET status = 'complete' WHERE id = ?1 AND status = 'finalized'",
        rusqlite::params![session_id],
    );
}

pub async fn finalize_book_file(
    State(state): State<AppState>,
    Path(book_id): Path<i64>,
    Json(request): Json<FinalizeRequest>,
) -> Result<Response, ApiError> {
    validate_session_id(&request.session_id).map_err(error_response)?;
    let _book = state
        .db
        .find_by_id(book_id)
        .map_err(|error| error_response(AppError::Database(error.to_string())))?
        .ok_or_else(|| error_response(AppError::NotFound))?;
    let session = load_owned_session(&state, &request.session_id).await?;
    if session.status != "complete" {
        return Err(error_response(AppError::Conflict(
            "multipart session is not complete".to_string(),
        )));
    }
    if session.object_kind != EPUB_KIND {
        return Err(error_response(AppError::Validation(
            "multipart session is not a book file upload".to_string(),
        )));
    }
    verify_completed_object(&state, &session).await?;
    let (stem, extension) = epub_key_parts(&session.object_key).map_err(error_response)?;
    let object_name = format!("{stem}.{extension}");
    let display_name = sanitize_original_name(request.name).unwrap_or_else(|| object_name.clone());
    let finalized = state
        .db
        .finalize_multipart_session(&session.id, EPUB_KIND)
        .map_err(error_response)?;
    if let Err(error) = state.db.add_book_file(book_id, &object_name, &display_name) {
        compensating_complete(&state, &finalized.id);
        return Err(error_response(AppError::Database(error.to_string())));
    }
    Ok(Json(serde_json::json!({
        "file_hash": object_name,
        "file_name": display_name,
        "object_key": finalized.object_key,
        "object_kind": EPUB_KIND,
        "size": finalized.expected_size,
    }))
    .into_response())
}

enum TrackParent {
    Book(i64),
    Cd(i64),
}

async fn finalize_track_audio_impl(
    state: &AppState,
    parent: TrackParent,
    track_id: i64,
    request: FinalizeRequest,
) -> Result<Response, ApiError> {
    validate_session_id(&request.session_id).map_err(error_response)?;
    let track = state
        .db
        .find_track_by_id(track_id)
        .map_err(|error| error_response(AppError::Database(error.to_string())))?
        .ok_or_else(|| error_response(AppError::NotFound))?;
    let owned = match parent {
        TrackParent::Book(book_id) => track.book_id == book_id && track.cd_id.is_none(),
        TrackParent::Cd(cd_id) => track.cd_id == Some(cd_id),
    };
    if !owned {
        return Err(error_response(AppError::NotFound));
    }
    let session = load_owned_session(state, &request.session_id).await?;
    if session.status != "complete" {
        return Err(error_response(AppError::Conflict(
            "multipart session is not complete".to_string(),
        )));
    }
    if session.object_kind != AUDIO_KIND {
        return Err(error_response(AppError::Validation(
            "multipart session is not an audio upload".to_string(),
        )));
    }
    verify_completed_object(state, &session).await?;
    let (file_hash, extension) = audio_key_parts(&session.object_key).map_err(error_response)?;
    let display_name =
        sanitize_original_name(request.name).unwrap_or_else(|| format!("{file_hash}.{extension}"));
    let finalized = state
        .db
        .finalize_multipart_session(&session.id, AUDIO_KIND)
        .map_err(error_response)?;
    match state
        .db
        .update_track_audio(track_id, Some(&file_hash), Some(&display_name))
    {
        Ok(true) => {}
        Ok(false) => {
            compensating_complete(state, &finalized.id);
            return Err(error_response(AppError::NotFound));
        }
        Err(error) => {
            compensating_complete(state, &finalized.id);
            return Err(error_response(AppError::Database(error.to_string())));
        }
    }
    if let Err(error) =
        crate::api::audio_jobs::enqueue_data_saver_jobs(state, &file_hash, &extension).await
    {
        tracing::warn!(
            track_id,
            file_hash = %file_hash,
            "data saver job scheduling deferred after finalize: {error}"
        );
    }
    Ok(Json(serde_json::json!({
        "file_hash": file_hash,
        "file_name": display_name,
        "object_key": finalized.object_key,
        "object_kind": AUDIO_KIND,
        "size": finalized.expected_size,
    }))
    .into_response())
}

pub async fn finalize_book_audio(
    State(state): State<AppState>,
    Path((book_id, track_id)): Path<(i64, i64)>,
    Json(request): Json<FinalizeRequest>,
) -> Result<Response, ApiError> {
    finalize_track_audio_impl(&state, TrackParent::Book(book_id), track_id, request).await
}

pub async fn finalize_cd_audio(
    State(state): State<AppState>,
    Path((cd_id, track_id)): Path<(i64, i64)>,
    Json(request): Json<FinalizeRequest>,
) -> Result<Response, ApiError> {
    finalize_track_audio_impl(&state, TrackParent::Cd(cd_id), track_id, request).await
}

/// Aborts sessions whose TTL elapsed and marks them expired. S3 failures leave
/// rows active for retry; an unreachable bucket never causes destructive
/// local bookkeeping changes.
pub async fn cleanup_expired_sessions(state: &AppState) -> Result<usize, AppError> {
    if !state.is_server() {
        return Ok(0);
    }
    let ttl_seconds = state
        .server_options()
        .map(|options| options.multipart_session_ttl_seconds)
        .unwrap_or(DEFAULT_MULTIPART_SESSION_TTL_SECONDS);
    let now = chrono::Utc::now().timestamp_millis().max(0) as u64;
    let cutoff = now.saturating_sub(ttl_seconds.saturating_mul(1000));
    let sessions = state.db.expired_multipart_sessions(cutoff)?;
    let mut expired = 0usize;
    for session in sessions {
        match state
            .object_storage
            .abort_multipart_upload(&session.object_key, &session.provider_upload_id)
            .await
        {
            Ok(()) | Err(AppError::NotFound) => {}
            Err(error) => {
                tracing::warn!(
                    session_id = %session.id,
                    "expired multipart abort deferred: {error}"
                );
                continue;
            }
        }
        if let Err(error) = state.db.mark_multipart_expired(&session.id) {
            tracing::warn!(session_id = %session.id, "expired multipart mark failed: {error}");
            continue;
        }
        expired += 1;
    }
    Ok(expired)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_multipart_init_contract() {
        let valid_book = MultipartInitRequest {
            expected_size: 1024,
            content_type: "application/epub+zip".to_string(),
            object_kind: Some("epub".to_string()),
            file_name: Some("Book.EPUB".to_string()),
        };
        assert_eq!(
            validate_init(&valid_book, None).unwrap(),
            (
                "epub",
                "epub".to_string(),
                "application/epub+zip".to_string()
            )
        );

        let valid_audio = MultipartInitRequest {
            expected_size: 8 * 1024 * 1024,
            content_type: "audio/flac".to_string(),
            object_kind: Some("audio".to_string()),
            file_name: Some("track.flac".to_string()),
        };
        assert_eq!(
            validate_init(&valid_audio, Some("audio")).unwrap().0,
            "audio"
        );

        let missing_kind_defaults_epub = MultipartInitRequest {
            expected_size: 1,
            content_type: "application/zip".to_string(),
            object_kind: None,
            file_name: Some("file.zip".to_string()),
        };
        assert_eq!(
            validate_init(&missing_kind_defaults_epub, None).unwrap().0,
            "epub"
        );

        let bad_kind = MultipartInitRequest {
            object_kind: Some("video".to_string()),
            ..valid_book
        };
        assert!(validate_init(&bad_kind, None).is_err());

        let forced_mismatch = MultipartInitRequest {
            expected_size: 1024,
            content_type: "audio/mpeg".to_string(),
            object_kind: Some("epub".to_string()),
            file_name: Some("track.mp3".to_string()),
        };
        assert!(validate_init(&forced_mismatch, Some("audio")).is_err());

        let bad_ext = MultipartInitRequest {
            expected_size: 1024,
            content_type: "application/epub+zip".to_string(),
            object_kind: Some("epub".to_string()),
            file_name: Some("payload.exe".to_string()),
        };
        assert!(validate_init(&bad_ext, None).is_err());

        let bad_content_type = MultipartInitRequest {
            content_type: "text/html".to_string(),
            ..valid_audio
        };
        assert!(validate_init(&bad_content_type, Some("audio")).is_err());

        let zero_size = MultipartInitRequest {
            expected_size: 0,
            ..MultipartInitRequest {
                expected_size: 1024,
                content_type: "application/epub+zip".to_string(),
                object_kind: Some("epub".to_string()),
                file_name: Some("Book.EPUB".to_string()),
            }
        };
        assert!(validate_init(&zero_size, None).is_err());
    }

    #[test]
    fn validates_multipart_parts_and_etags() {
        let parts = vec![
            MultipartPartRequest {
                part_number: 1,
                etag: "\"abc\"".to_string(),
            },
            MultipartPartRequest {
                part_number: 2,
                etag: "def".to_string(),
            },
        ];
        let validated = validate_parts(&parts).unwrap();
        assert_eq!(validated.len(), 2);
        assert_eq!(validated[1].part_number, 2);

        let gap = vec![MultipartPartRequest {
            part_number: 2,
            etag: "abc".to_string(),
        }];
        assert!(validate_parts(&gap).is_err());

        let missing_etag = vec![MultipartPartRequest {
            part_number: 1,
            etag: " ".to_string(),
        }];
        assert!(validate_parts(&missing_etag).is_err());

        let xml_injection = vec![MultipartPartRequest {
            part_number: 1,
            etag: "<x>".to_string(),
        }];
        assert!(validate_parts(&xml_injection).is_err());

        let too_many = vec![MultipartPartRequest {
            part_number: 1,
            etag: "x".repeat(1025),
        }];
        assert!(validate_parts(&too_many).is_err());
    }

    #[test]
    fn parses_only_canonical_object_key_shapes() {
        assert_eq!(
            epub_key_parts("epubs/0123456789abcdef0123456789abcdef.epub").unwrap(),
            (
                "0123456789abcdef0123456789abcdef".to_string(),
                "epub".to_string()
            )
        );
        assert_eq!(
            epub_key_parts("production/epubs/abc.pdf").unwrap(),
            ("abc".to_string(), "pdf".to_string())
        );
        assert!(epub_key_parts("audio/abc.mp3").is_err());
        assert!(epub_key_parts("epubs/../secret.epub").is_err());
        assert!(epub_key_parts("epubs/abc.exe").is_err());

        assert_eq!(
            audio_key_parts("production/audio/abcdef.flac").unwrap(),
            ("abcdef".to_string(), "flac".to_string())
        );
        assert!(audio_key_parts("audio/encoded/opus/abcdef.opus").is_err());
        assert!(audio_key_parts("epubs/abcdef.epub").is_err());
        assert!(audio_key_parts("audio/abcdef.wma").is_err());
    }

    #[test]
    fn sanitizes_original_file_names() {
        assert_eq!(
            sanitize_original_name(Some("  My Book.epub ".to_string())),
            Some("My Book.epub".to_string())
        );
        assert_eq!(
            sanitize_original_name(Some("folder/My Book.pdf".to_string())),
            Some("My Book.pdf".to_string())
        );
        assert_eq!(sanitize_original_name(Some("".to_string())), None);
        assert_eq!(sanitize_original_name(Some("..".to_string())), None);
        assert_eq!(sanitize_original_name(Some("bad\nname".to_string())), None);
        assert_eq!(sanitize_original_name(None), None);
    }

    #[test]
    fn session_ids_are_strict_hex() {
        assert!(validate_session_id("0123456789abcdef0123456789abcdef").is_ok());
        assert!(validate_session_id("0123").is_err());
        assert!(validate_session_id("0123456789abcdef0123456789abcdeZ").is_err());
    }
}
