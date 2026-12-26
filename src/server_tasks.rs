//! Background maintenance tasks with bounded cadence for Server profile.
//!
//! - multipart session expiry: aborts only sessions created by this server and
//!   left pending/uploading beyond the configured TTL.
//! - audio job recovery: expires stale leases and periodically re-checks data
//!   saver sources. Loss of S3 connectivity never deletes media or DB rows.
//! - cache directory: enforces the configured size limit by deleting oldest
//!   cache files only (never media, DB, or backup paths).

use std::sync::Arc;
use std::time::Duration;

use tokio::task::JoinHandle;

use crate::{AppState, server_config::ServerOptions};

pub fn spawn_stale_upload_cleanup(uploads_dir: Arc<String>) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60 * 60));
        interval.tick().await;
        loop {
            interval.tick().await;
            let directory = uploads_dir.as_ref().clone();
            if let Err(error) = tokio::task::spawn_blocking(move || {
                crate::api::cleanup_stale_uploads(&directory);
            })
            .await
            {
                tracing::warn!("stale upload cleanup failed: {error}");
            }
        }
    })
}

pub fn spawn_server_maintenance(
    state: AppState,
    options: Arc<ServerOptions>,
) -> Vec<JoinHandle<()>> {
    let mut handles = Vec::new();

    let multipart_state = state.clone();
    let multipart_interval = Duration::from_secs(options.cleanup_interval_seconds.max(30));
    handles.push(tokio::spawn(async move {
        let mut interval = tokio::time::interval(multipart_interval);
        interval.tick().await;
        loop {
            if let Err(error) =
                crate::api::multipart::cleanup_expired_sessions(&multipart_state).await
            {
                tracing::warn!("expired multipart cleanup failed: {error}");
            }
            interval.tick().await;
        }
    }));

    let audio_state = state.clone();
    let audio_interval_seconds = std::env::var("DANTALIAN_AUDIO_MAINTENANCE_INTERVAL_SECONDS")
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .map(|value| value.clamp(10, 3_600))
        .unwrap_or(60);
    handles.push(tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(audio_interval_seconds));
        interval.tick().await;
        let mut iteration: u64 = 0;
        loop {
            interval.tick().await;
            iteration = iteration.wrapping_add(1);
            let service =
                crate::application::audio_jobs::AudioJobService::new(audio_state.db.clone());
            match service.recover_expired().await {
                Ok(count) if count > 0 => {
                    tracing::info!(recovered_jobs = count, "expired audio job leases recovered");
                }
                Ok(_) => {}
                Err(error) => tracing::warn!("audio job lease recovery failed: {error}"),
            }
            // Full data-saver scans are comparatively expensive; run at startup
            // and hourly (matching the Worker's scheduled scan), in addition to
            // upload/settings/playability triggers.
            if iteration % 60 == 0 {
                if let Err(error) =
                    crate::api::audio_jobs::enqueue_all_data_saver_jobs(&audio_state).await
                {
                    tracing::warn!("audio data saver scan failed: {error}");
                }
            }
        }
    }));

    let cache_dir = options.cache_dir.clone();
    let cache_max_bytes = options.cache_max_bytes();
    handles.push(tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(300));
        interval.tick().await;
        loop {
            let dir = cache_dir.clone();
            match tokio::task::spawn_blocking(move || {
                crate::server_config::cleanup_cache_dir(&dir, cache_max_bytes)
            })
            .await
            {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => tracing::warn!("cache cleanup failed: {error}"),
                Err(error) => tracing::warn!("cache cleanup task failed: {error}"),
            }
            interval.tick().await;
        }
    }));

    handles
}
