//! Direct media redirect endpoints for Server profile: /images/:file and
//! /epubs/:file. /audio/:file is served by api::audio::stream.

use axum::{
    extract::{Path, Query, State},
    http::{HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;

use crate::AppState;

#[derive(Debug, Deserialize, Default)]
pub struct MediaQuery {
    #[serde(default)]
    pub download: Option<String>,
}

fn wants_download(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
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
        "media"
    } else {
        &safe_name
    };
    format!(
        "{}; filename=\"{safe_name}\"",
        if download { "attachment" } else { "inline" }
    )
}

async fn redirect_object(
    state: &AppState,
    logical_key: &str,
    query: &MediaQuery,
    method: &Method,
) -> Response {
    let key = match state.object_storage.storage_key(logical_key) {
        Ok(key) => key,
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
    let download = wants_download(query.download.as_deref());
    let result = if *method == Method::HEAD {
        state.object_storage.presigned_head_url(&key).await
    } else {
        state
            .object_storage
            .presigned_get_url_with(
                &key,
                content_type_for_key(&key),
                Some(&disposition_for_key(&key, download)),
            )
            .await
    };
    match result {
        Ok(Some(url)) => match HeaderValue::from_str(&url) {
            Ok(location) => {
                let ttl = state
                    .object_storage
                    .presign_get_ttl_seconds()
                    .unwrap_or(300);
                let max_age = ttl.saturating_sub(60);
                let mut response = Response::new(axum::body::Body::empty());
                *response.status_mut() = StatusCode::FOUND;
                response.headers_mut().insert(header::LOCATION, location);
                if let Ok(cache) = HeaderValue::from_str(&format!("private, max-age={max_age}")) {
                    response.headers_mut().insert(header::CACHE_CONTROL, cache);
                }
                response
            }
            Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        },
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(crate::application::error::AppError::NotFound) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::warn!("presigned media URL generation failed: {error}");
            StatusCode::BAD_GATEWAY.into_response()
        }
    }
}

fn validate_file_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && !value.contains('/')
        && !value.contains('\\')
        && value != "."
        && value != ".."
}

pub async fn image(
    State(state): State<AppState>,
    Path(file_hash): Path<String>,
    Query(query): Query<MediaQuery>,
    method: Method,
) -> Response {
    if !state.is_server() {
        return StatusCode::NOT_FOUND.into_response();
    }
    if !validate_file_name(&file_hash) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    redirect_object(&state, &format!("images/{file_hash}"), &query, &method).await
}

pub async fn epub(
    State(state): State<AppState>,
    Path(file_hash): Path<String>,
    Query(query): Query<MediaQuery>,
    method: Method,
) -> Response {
    if !state.is_server() {
        return StatusCode::NOT_FOUND.into_response();
    }
    if !validate_file_name(&file_hash) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    redirect_object(&state, &format!("epubs/{file_hash}"), &query, &method).await
}
