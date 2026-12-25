use super::track_access::{TrackParent, require_track};
use crate::api::upload_chunks::{ChunkQuery, StoreResult};
use axum::{
    Json,
    extract::{Path, Query, State},
};
use axum_extra::extract::Multipart;
use tokio::fs;

pub async fn list_tracks(
    State(state): State<crate::AppState>,
    Path(book_id): Path<i64>,
) -> Result<Json<Vec<crate::db_models::Track>>, axum::http::StatusCode> {
    let db = state.db.clone();
    let tracks = tokio::task::spawn_blocking(move || db.list_tracks(book_id))
        .await
        .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?
        .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(tracks))
}

pub async fn get_book_track_metadata(
    State(state): State<crate::AppState>,
    Path((book_id, track_id)): Path<(i64, i64)>,
) -> Result<Json<serde_json::Value>, axum::http::StatusCode> {
    require_track(&state, TrackParent::Book(book_id), track_id).await?;
    let db = state.db.clone();
    let meta =
        tokio::task::spawn_blocking(move || db.get_track_metadata_with_cd_inheritance(track_id))
            .await
            .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?
            .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?;
    let json = serde_json::to_value(&meta).map_err(|e| {
        tracing::error!(track_id, "book track_metadata serialize failed: {}", e);
        axum::http::StatusCode::INTERNAL_SERVER_ERROR
    })?;
    Ok(Json(json))
}

pub async fn put_book_track_metadata(
    State(state): State<crate::AppState>,
    Path((book_id, track_id)): Path<(i64, i64)>,
    Json(body): Json<serde_json::Value>,
) -> Result<axum::http::StatusCode, axum::http::StatusCode> {
    super::track_access::patch_metadata(&state, TrackParent::Book(book_id), track_id, body).await
}

pub async fn update_track(
    State(state): State<crate::AppState>,
    Path((book_id, track_id)): Path<(i64, i64)>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<String>, axum::http::StatusCode> {
    require_track(&state, TrackParent::Book(book_id), track_id).await?;
    let patch = super::track_access::parse_track_patch(body)?;
    if patch.is_empty() {
        return Err(axum::http::StatusCode::BAD_REQUEST);
    }
    let db = state.db.clone();
    let updated = tokio::task::spawn_blocking(move || {
        db.update_track_fields(
            track_id,
            patch.title.as_deref(),
            patch.duration.as_deref(),
            patch.disc_number,
            patch.track_number,
        )
    })
    .await
    .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?
    .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?;
    if !updated {
        return Err(axum::http::StatusCode::NOT_FOUND);
    }
    Ok(Json("ok".into()))
}

pub async fn upload_track_audio(
    State(state): State<crate::AppState>,
    Path((book_id, track_id)): Path<(i64, i64)>,
    Query(chunk): Query<ChunkQuery>,
    mut multipart: Multipart,
) -> Result<Json<serde_json::Value>, axum::http::StatusCode> {
    require_track(&state, TrackParent::Book(book_id), track_id).await?;
    let audio_dir = state.audio_dir.as_str();
    let chunk_info = chunk
        .validate()
        .map_err(|_| axum::http::StatusCode::BAD_REQUEST)?;
    if state.is_server() && chunk_info.is_some() {
        return Err(axum::http::StatusCode::BAD_REQUEST);
    }

    let audio_max = crate::api::upload_limit_bytes(
        &state,
        crate::api::KEY_UPLOAD_AUDIO_MB,
        crate::api::AUDIO_MAX_BYTES,
    );
    let audio_max = if state.is_server() {
        audio_max.min(crate::api::server_upload::SERVER_DIRECT_UPLOAD_MAX_BYTES)
    } else {
        audio_max
    };
    let mut file_hash: Option<String> = None;
    let mut file_name: Option<String> = None;
    let mut server_upload_payload: Option<(Vec<u8>, String)> = None;

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|_| axum::http::StatusCode::BAD_REQUEST)?
    {
        let name = field.file_name().unwrap_or("unknown").to_string();
        let read_limit = if chunk_info.is_some() {
            crate::api::upload_chunks::MAX_CHUNK_BYTES
        } else {
            audio_max
        };
        let data = crate::api::upload_chunks::read_field_limited(&mut field, read_limit)
            .await
            .map_err(|error| {
                tracing::warn!(track_id, "Audio read failed: {}", error);
                axum::http::StatusCode::BAD_REQUEST
            })?;
        if state.is_server() {
            server_upload_payload = Some((data, name));
            continue;
        }
        let (saved_name, _ext) = match chunk_info.as_ref() {
            Some(info) => match crate::api::upload_chunks::store_chunk(
                state.uploads_dir.as_str(),
                "audio",
                info.clone(),
                &data,
                audio_max,
            )
            .map_err(|_| axum::http::StatusCode::BAD_REQUEST)?
            {
                StoreResult::Partial { part, total_parts } => {
                    return Ok(Json(serde_json::json!({
                        "chunked": true,
                        "complete": false,
                        "part": part,
                        "total_parts": total_parts,
                    })));
                }
                StoreResult::Complete { path, cleanup_dir } => {
                    let result = crate::external::save_uploaded_audio_path(
                        &path, &name, audio_dir, audio_max,
                    );
                    let _ = std::fs::remove_dir_all(cleanup_dir);
                    result
                }
            }
            .map_err(|e| {
                tracing::warn!(track_id, "Audio save failed: {}", e);
                axum::http::StatusCode::BAD_REQUEST
            })?,
            None => crate::external::save_uploaded_audio(&data, &name, audio_dir, audio_max)
                .map_err(|e| {
                    tracing::warn!(track_id, "Audio save failed: {}", e);
                    axum::http::StatusCode::BAD_REQUEST
                })?,
        };

        file_hash = Some(saved_name);
        file_name = Some(name);
    }

    if let Some((bytes, original_name)) = server_upload_payload {
        if file_hash.is_some() {
            return Err(axum::http::StatusCode::BAD_REQUEST);
        }
        let uploaded =
            crate::api::server_upload::store_audio(&state, &bytes, &original_name, audio_max)
                .await
                .map_err(|error| {
                    tracing::warn!(track_id, "Server audio staging/upload failed: {error}");
                    if error.contains("Unsupported")
                        || error.contains("too large")
                        || error.contains("valid")
                    {
                        axum::http::StatusCode::BAD_REQUEST
                    } else {
                        axum::http::StatusCode::BAD_GATEWAY
                    }
                })?;
        let hash = uploaded.saved_name.clone();
        let fname = original_name;
        let db = state.db.clone();
        let t_hash = hash.clone();
        let t_name = fname.clone();
        let update_result = tokio::task::spawn_blocking(move || {
            db.update_track_audio(track_id, Some(&t_hash), Some(&t_name))
        })
        .await
        .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?
        .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        if let Err(status) = update_result {
            uploaded.cleanup();
            return Err(status);
        }
        let metadata =
            extract_and_save_metadata(&state, track_id, uploaded.staging_path.clone()).await;
        uploaded.cleanup();
        if let Err(error) =
            crate::api::audio_jobs::enqueue_data_saver_jobs(&state, &hash, &uploaded.extension)
                .await
        {
            tracing::warn!(track_id, file_hash = %hash, "data saver job scheduling deferred: {error}");
        }
        return Ok(Json(serde_json::json!({
            "file_hash": hash,
            "file_name": fname,
            "metadata": metadata,
        })));
    }

    let (hash, fname) = match (file_hash, file_name) {
        (Some(h), Some(n)) => (h, n),
        _ => return Err(axum::http::StatusCode::BAD_REQUEST),
    };

    let db = state.db.clone();
    let t_hash = hash.clone();
    let t_name = fname.clone();
    tokio::task::spawn_blocking(move || {
        db.update_track_audio(track_id, Some(&t_hash), Some(&t_name))
    })
    .await
    .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?
    .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?;

    let source_path = std::path::PathBuf::from(state.audio_dir.as_str()).join(&hash);
    let metadata = extract_and_save_metadata(&state, track_id, source_path).await;
    state.audio_encoding_notify.notify_one();

    Ok(Json(serde_json::json!({
        "file_hash": hash,
        "file_name": fname,
        "metadata": metadata,
    })))
}

async fn extract_and_save_metadata(
    state: &crate::AppState,
    track_id: i64,
    path: std::path::PathBuf,
) -> Option<serde_json::Value> {
    let path_for_task = path.clone();

    let extracted = match tokio::task::spawn_blocking(move || {
        crate::external::audio_meta::extract(&path_for_task)
    })
    .await
    {
        Ok(Ok(meta)) => meta,
        Ok(Err(e)) => {
            tracing::debug!(track_id, "Audio metadata extraction failed: {}", e);
            return None;
        }
        Err(e) => {
            tracing::warn!(track_id, "Metadata extraction task failed: {}", e);
            return None;
        }
    };

    let db = state.db.clone();
    let meta_clone = extracted.clone();
    if tokio::task::spawn_blocking(move || db.upsert_track_metadata(track_id, &meta_clone))
        .await
        .map_err(|e| {
            tracing::warn!(track_id, "Metadata save task failed: {}", e);
        })
        .and_then(|r| {
            r.map_err(|e| {
                tracing::warn!(track_id, "Metadata upsert failed: {}", e);
            })
        })
        .is_err()
    {
        return None;
    }

    serde_json::to_value(&extracted).ok()
}

pub async fn delete_track_audio(
    State(state): State<crate::AppState>,
    Path((book_id, track_id)): Path<(i64, i64)>,
) -> Result<Json<String>, axum::http::StatusCode> {
    let db = state.db.clone();
    let audio_dir = state.audio_dir.as_str();

    let track = tokio::task::spawn_blocking(move || db.find_track_by_id(track_id))
        .await
        .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?
        .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?;

    if track.as_ref().map(|track| track.book_id) != Some(book_id) {
        return Err(axum::http::StatusCode::NOT_FOUND);
    }
    if let Some(track) = track {
        if let Some(ref hash) = track.file_hash {
            if state.is_server() {
                crate::api::server_upload::delete_original_audio(
                    &state,
                    hash,
                    track.file_name.as_deref(),
                )
                .await;
            } else {
                let path = format!("{}/{}", audio_dir, hash);
                let _ = fs::remove_file(&path).await;
            }
        }
    }

    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.update_track_audio(track_id, None, None))
        .await
        .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?
        .map_err(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR)?;

    Ok(Json("ok".into()))
}

#[cfg(test)]
mod tests;
