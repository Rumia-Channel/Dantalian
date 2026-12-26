//! Server-profile direct-upload staging helpers.
//!
//! Small audio files (<8 MiB) and cover images still arrive as same-origin
//! multipart form data. For Server, the existing local validators/hashers write
//! into a unique staging directory under uploads/, the file is streamed to
//! Wasabi with put_file, and the staging directory is removed. Large media uses
//! browser-to-Wasabi presigned multipart uploads and never passes through here.

use std::path::{Path, PathBuf};

use crate::{
    AppState, external,
    ports::object_storage::{ObjectStorage, WORKER_DIRECT_UPLOAD_MAX_BYTES},
};

pub const SERVER_DIRECT_UPLOAD_MAX_BYTES: usize = 95 * 1024 * 1024;

pub struct DirectUpload {
    pub saved_name: String,
    pub extension: String,
    pub staging_path: PathBuf,
    staging_dir: PathBuf,
}

impl DirectUpload {
    pub fn cleanup(&self) {
        let _ = std::fs::remove_dir_all(&self.staging_dir);
    }
}

fn staging_dir(state: &AppState) -> PathBuf {
    PathBuf::from(state.uploads_dir.as_str())
        .join(format!("server-staging-{}", uuid::Uuid::new_v4().simple()))
}

fn content_type_for_extension(extension: &str) -> &'static str {
    match extension {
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
        _ => "application/octet-stream",
    }
}

fn capped_direct_limit(configured_max: usize) -> usize {
    configured_max.min(usize::try_from(WORKER_DIRECT_UPLOAD_MAX_BYTES).unwrap_or(usize::MAX))
}

async fn upload_staged(
    state: &AppState,
    logical_key: &str,
    content_type: &str,
    local_path: &Path,
) -> Result<(), String> {
    let full_key = state
        .object_storage
        .storage_key(logical_key)
        .map_err(|error| format!("invalid media object key: {error}"))?;
    state
        .object_storage
        .put_file(&full_key, content_type, local_path)
        .await
        .map_err(|error| format!("media upload failed: {error}"))
}

pub async fn store_epub(
    state: &AppState,
    bytes: &[u8],
    original_name: &str,
    configured_max: usize,
) -> Result<DirectUpload, String> {
    let limit = capped_direct_limit(configured_max);
    let dir = staging_dir(state);
    let dir_string = dir.to_string_lossy().to_string();
    let (saved_name, extension) =
        external::save_uploaded_file(bytes, original_name, &dir_string, limit)?;
    let staging_path = dir.join(&saved_name);
    let logical_key = format!("epubs/{saved_name}");
    if let Err(error) = upload_staged(
        state,
        &logical_key,
        content_type_for_extension(&extension),
        &staging_path,
    )
    .await
    {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(error);
    }
    Ok(DirectUpload {
        saved_name,
        extension,
        staging_path,
        staging_dir: dir,
    })
}

pub async fn store_audio(
    state: &AppState,
    bytes: &[u8],
    original_name: &str,
    configured_max: usize,
) -> Result<DirectUpload, String> {
    let limit = capped_direct_limit(configured_max);
    let dir = staging_dir(state);
    let dir_string = dir.to_string_lossy().to_string();
    let (saved_name, extension) =
        external::save_uploaded_audio(bytes, original_name, &dir_string, limit)?;
    let staging_path = dir.join(&saved_name);
    let logical_key = format!("audio/{saved_name}");
    if let Err(error) = upload_staged(
        state,
        &logical_key,
        content_type_for_extension(&extension),
        &staging_path,
    )
    .await
    {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(error);
    }
    Ok(DirectUpload {
        saved_name,
        extension,
        staging_path,
        staging_dir: dir,
    })
}

/// Returns the original audio object key for a stored track reference.
/// Direct uploads stored `<hash>.<ext>` in file_hash; presigned finalize stores
/// the bare hash stem and keeps the original extension in file_name.
pub fn track_original_key(
    state: &AppState,
    file_hash: &str,
    file_name: Option<&str>,
) -> Result<String, String> {
    let logical = if file_hash.contains('.') && !file_hash.ends_with('.') {
        format!("audio/{file_hash}")
    } else {
        let extension = file_name
            .and_then(|name| name.rsplit_once('.'))
            .map(|(_, extension)| extension.trim().to_ascii_lowercase())
            .filter(|extension| {
                !extension.is_empty()
                    && extension.len() <= 10
                    && extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
            })
            .unwrap_or_else(|| "bin".to_string());
        format!("audio/{file_hash}.{extension}")
    };
    state
        .object_storage
        .storage_key(&logical)
        .map_err(|error| error.to_string())
}

pub async fn delete_original_audio(state: &AppState, file_hash: &str, file_name: Option<&str>) {
    match track_original_key(state, file_hash, file_name) {
        Ok(key) => match state.object_storage.delete(&key).await {
            Ok(()) | Err(crate::application::error::AppError::NotFound) => {}
            Err(error) => tracing::warn!("original audio object delete failed: {error}"),
        },
        Err(error) => tracing::warn!("original audio object key resolution failed: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::capped_direct_limit;

    #[test]
    fn direct_upload_limit_is_capped_at_the_worker_direct_boundary() {
        assert_eq!(capped_direct_limit(10 * 1024 * 1024), 10 * 1024 * 1024);
        assert_eq!(
            capped_direct_limit(4 * 1024 * 1024 * 1024),
            95 * 1024 * 1024
        );
    }
}
