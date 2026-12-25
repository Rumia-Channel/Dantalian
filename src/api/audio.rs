use crate::{AppState, audio_encoding};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::path::Path as FsPath;

use crate::ports::object_storage::{
    AudioCodec, ObjectKind, ObjectStorage, audio_object_keys, media_object_id,
};

#[derive(Debug, Deserialize)]
pub struct StreamQuery {
    pub ext: Option<String>,
    pub format: Option<String>,
    pub cache: Option<bool>,
    pub wait: Option<bool>,
    #[serde(default)]
    pub download: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct PlayabilityQuery {
    pub ext: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AudioVariantAvailability {
    pub available: bool,
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct AudioPlayabilityResponse {
    pub original: AudioVariantAvailability,
    pub opus: AudioVariantAvailability,
    pub aac: AudioVariantAvailability,
    pub preferred_format: Option<&'static str>,
}

fn redirect_response(location: &str, cache_control: &str) -> Response {
    match HeaderValue::from_str(location) {
        Ok(location) => {
            let mut response = Response::new(axum::body::Body::empty());
            *response.status_mut() = StatusCode::FOUND;
            response.headers_mut().insert(header::LOCATION, location);
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, max-age=240"),
            );
            if let Ok(value) = HeaderValue::from_str(cache_control) {
                if cache_control != "private, max-age=240" {
                    response.headers_mut().insert(header::CACHE_CONTROL, value);
                }
            }
            response
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

fn sign_cache_control(state: &AppState) -> String {
    let ttl = state
        .object_storage
        .presign_get_ttl_seconds()
        .unwrap_or(300);
    let max_age = ttl.saturating_sub(60);
    format!("private, max-age={max_age}")
}

fn content_type_for_key(key: &str) -> Option<&'static str> {
    let extension = key
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())?;
    Some(match extension.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "epub" => "application/epub+zip",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "ogg" | "opus" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "webm" => "audio/webm",
        "json" => "application/json",
        "txt" => "text/plain; charset=utf-8",
        _ => return None,
    })
}

fn disposition_for_key(key: &str, download: bool) -> String {
    let file_name = key.rsplit('/').next().unwrap_or("media");
    let safe_name: String = file_name
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_')
        })
        .collect();
    let safe_name = if safe_name.is_empty() {
        "media".to_string()
    } else {
        safe_name
    };
    format!(
        "{}; filename=\"{safe_name}\"",
        if download { "attachment" } else { "inline" }
    )
}

async fn presigned_media_redirect(
    state: &AppState,
    key: &str,
    download: bool,
    head: bool,
) -> Response {
    let content_type = content_type_for_key(key);
    let disposition = disposition_for_key(key, download);
    let result = if head {
        state.object_storage.presigned_head_url(key).await
    } else {
        state
            .object_storage
            .presigned_get_url_with(key, content_type, Some(&disposition))
            .await
    };
    match result {
        Ok(Some(url)) => redirect_response(&url, &sign_cache_control(state)),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(crate::application::error::AppError::NotFound) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::warn!("presigned media URL generation failed: {error}");
            StatusCode::BAD_GATEWAY.into_response()
        }
    }
}

fn original_extension(
    state: &AppState,
    file_hash: &str,
    requested: Option<&str>,
) -> Result<String, StatusCode> {
    if let Some(value) = requested {
        let normalized =
            audio_encoding::normalize_extension(value).ok_or(StatusCode::BAD_REQUEST)?;
        return Ok(normalized);
    }
    if let Some((stem, extension)) = file_hash.rsplit_once('.') {
        if !stem.is_empty() {
            if let Some(extension) = audio_encoding::normalize_extension(extension) {
                return Ok(extension);
            }
        }
    }
    let conn = state.db.0.lock();
    let file_name: Option<String> = conn
        .query_row(
            "SELECT file_name FROM tracks WHERE file_hash = ?1 LIMIT 1",
            rusqlite::params![file_hash],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let extension = file_name
        .as_deref()
        .and_then(|name| name.rsplit_once('.'))
        .and_then(|(_, extension)| audio_encoding::normalize_extension(extension))
        .unwrap_or_else(|| "bin".to_string());
    Ok(extension)
}

fn s3_prefix(state: &AppState) -> Option<String> {
    state
        .object_storage
        .s3_config()
        .and_then(|config| config.normalized_prefix())
}

async fn server_stream(
    state: &AppState,
    file_hash: &str,
    query: &StreamQuery,
    method: &Method,
) -> Result<Response, StatusCode> {
    if !audio_encoding::is_safe_hash(file_hash) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let head = *method == Method::HEAD;
    let format = match query.format.as_deref() {
        None | Some("") => None,
        Some("opus") => Some(AudioCodec::Opus),
        Some("aac") => Some(AudioCodec::Aac),
        Some(_) => return Err(StatusCode::BAD_REQUEST),
    };
    let prefix = s3_prefix(state);
    let object_id = media_object_id(file_hash);
    let download = query.download.as_deref().is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    });
    if let Some(codec) = format {
        let encoded_key = crate::ports::object_storage::object_key(
            prefix.as_deref(),
            ObjectKind::EncodedAudio { codec },
            object_id,
            codec.as_str(),
        )
        .map_err(|_| StatusCode::BAD_REQUEST)?;
        let available = match state.object_storage.head(&encoded_key).await {
            Ok(metadata) => metadata.content_length.is_some_and(|size| size > 0),
            Err(crate::application::error::AppError::NotFound) => false,
            Err(_) => return Err(StatusCode::BAD_GATEWAY),
        };
        if available {
            return Ok(presigned_media_redirect(state, &encoded_key, download, head).await);
        }
        // Ensure the original can be resolved and enqueue data-saver work. The
        // redirect below falls back to the original object so playback starts
        // immediately instead of returning a 404 for a not-yet-encoded variant.
        let extension = original_extension(state, file_hash, query.ext.as_deref())?;
        if let Err(error) =
            crate::api::audio_jobs::enqueue_data_saver_jobs(state, file_hash, &extension).await
        {
            tracing::debug!(
                file_hash,
                "data saver enqueue on stream fallback failed: {error}"
            );
        }
        let keys = audio_object_keys(prefix.as_deref(), file_hash, &extension)
            .map_err(|_| StatusCode::BAD_REQUEST)?;
        return Ok(presigned_media_redirect(state, &keys.original, download, head).await);
    }
    let extension = original_extension(state, file_hash, query.ext.as_deref())?;
    let keys = audio_object_keys(prefix.as_deref(), file_hash, &extension)
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    Ok(presigned_media_redirect(state, &keys.original, download, head).await)
}

pub async fn stream(
    State(state): State<AppState>,
    Path(file_hash): Path<String>,
    Query(query): Query<StreamQuery>,
    method: Method,
) -> Response {
    if state.is_server() {
        return match server_stream(&state, &file_hash, &query, &method).await {
            Ok(response) => response,
            Err(status) => status.into_response(),
        };
    }
    let original = Redirect::temporary(&format!("/audio/{}", file_hash));
    let Some(extension) = query
        .ext
        .as_deref()
        .and_then(audio_encoding::normalize_extension)
    else {
        return original.into_response();
    };
    let format = match query.format.as_deref() {
        Some("opus") => "opus",
        Some("aac") => "aac",
        _ => return original.into_response(),
    };
    if query.cache != Some(true)
        && !audio_encoding::AudioDataSaverConfig::load(&state.db).applies_to(&extension)
    {
        return original.into_response();
    }
    if !audio_encoding::is_safe_hash(&file_hash) {
        return original.into_response();
    }

    if query.cache == Some(true) && query.wait != Some(false) {
        // 明示的なオフラインキャッシュ操作だけは、選択した形式を確実に
        // 保存できるよう、従来どおりこのリクエスト内で生成完了を待つ。
        let audio_dir = state.audio_dir.as_ref().clone();
        let hash_for_log = file_hash.clone();
        let hash_for_encoding = file_hash.clone();
        let result = tokio::task::spawn_blocking(move || {
            audio_encoding::ensure_encoded_variants(&audio_dir, &hash_for_encoding, &extension)
        })
        .await;
        let variants = match result {
            Ok(Ok(variants)) => variants,
            Ok(Err(error)) => {
                tracing::warn!(file_hash = %hash_for_log, "data-saver generation failed: {}", error);
                return original.into_response();
            }
            Err(error) => {
                tracing::warn!(file_hash = %hash_for_log, "data-saver task failed: {}", error);
                return original.into_response();
            }
        };

        let available = match format {
            "opus" => variants.opus,
            "aac" => variants.aac,
            _ => false,
        };
        if !available {
            return original.into_response();
        }
    }

    let encoded_path = audio_encoding::encoded_path(state.audio_dir.as_ref(), &file_hash, format);
    let encoded_exists = tokio::fs::metadata(&encoded_path)
        .await
        .map(|metadata| metadata.is_file())
        .unwrap_or(false);
    if !encoded_exists {
        // 通常の再生ではバックグラウンド生成を待たず、原音を直ちに再生する。
        return original.into_response();
    }
    let encoded_name = audio_encoding::encoded_file_name(&file_hash, format);
    Redirect::temporary(&format!("/audio/encoded/{}/{}", format, encoded_name)).into_response()
}

async fn inspect_audio_variant(path: &FsPath) -> AudioVariantAvailability {
    match tokio::fs::metadata(path).await {
        Ok(metadata) if metadata.is_file() && metadata.len() > 0 => AudioVariantAvailability {
            available: true,
            size_bytes: Some(metadata.len()),
        },
        _ => AudioVariantAvailability {
            available: false,
            size_bytes: None,
        },
    }
}

async fn inspect_server_variant(
    state: &AppState,
    key: &str,
) -> Result<AudioVariantAvailability, StatusCode> {
    match state.object_storage.head(key).await {
        Ok(metadata) => Ok(AudioVariantAvailability {
            available: metadata.content_length.is_some_and(|size| size > 0),
            size_bytes: metadata.content_length,
        }),
        Err(crate::application::error::AppError::NotFound) => Ok(AudioVariantAvailability {
            available: false,
            size_bytes: None,
        }),
        Err(_) => Err(StatusCode::BAD_GATEWAY),
    }
}

pub async fn playability(
    State(state): State<AppState>,
    Path(file_hash): Path<String>,
    Query(query): Query<PlayabilityQuery>,
) -> Result<Json<AudioPlayabilityResponse>, StatusCode> {
    let extension = query
        .ext
        .as_deref()
        .and_then(audio_encoding::normalize_extension)
        .ok_or(StatusCode::BAD_REQUEST)?;
    if !audio_encoding::is_safe_hash(&file_hash) {
        return Err(StatusCode::BAD_REQUEST);
    }

    if state.is_server() {
        let prefix = s3_prefix(&state);
        let keys = audio_object_keys(prefix.as_deref(), &file_hash, &extension)
            .map_err(|_| StatusCode::BAD_REQUEST)?;
        let (original, opus, aac) = tokio::join!(
            inspect_server_variant(&state, &keys.original),
            inspect_server_variant(&state, &keys.opus),
            inspect_server_variant(&state, &keys.aac),
        );
        let original = original?;
        let opus = opus?;
        let aac = aac?;
        let preferred_format = if opus.available {
            Some("opus")
        } else if aac.available {
            Some("aac")
        } else if original.available {
            Some("original")
        } else {
            None
        };
        if original.available && (!opus.available || !aac.available) {
            if let Err(error) =
                crate::api::audio_jobs::enqueue_data_saver_jobs(&state, &file_hash, &extension)
                    .await
            {
                tracing::warn!(file_hash, "data saver job scheduling failed: {error}");
            }
        }
        return Ok(Json(AudioPlayabilityResponse {
            original,
            opus,
            aac,
            preferred_format,
        }));
    }

    let original_path = FsPath::new(state.audio_dir.as_ref()).join(&file_hash);
    let original = inspect_audio_variant(&original_path).await;
    let opus = inspect_audio_variant(&audio_encoding::encoded_path(
        state.audio_dir.as_ref(),
        &file_hash,
        "opus",
    ))
    .await;
    let aac = inspect_audio_variant(&audio_encoding::encoded_path(
        state.audio_dir.as_ref(),
        &file_hash,
        "aac",
    ))
    .await;

    let preferred_format = if opus.available {
        Some("opus")
    } else if aac.available {
        Some("aac")
    } else if original.available {
        Some("original")
    } else {
        None
    };

    Ok(Json(AudioPlayabilityResponse {
        original,
        opus,
        aac,
        preferred_format,
    }))
}
