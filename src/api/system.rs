//! Public liveness/readiness/version probes and the authenticated operational
//! status report. Public probes stay deliberately minimal; detailed internals
//! (DB, migration state, storage configuration, job queue, processor heartbeat)
//! are only exposed through /api/system/status behind the normal API auth.

use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;

use crate::AppState;

pub async fn healthz() -> Json<serde_json::Value> {
    Json(json!({ "ok": true }))
}

fn db_ping(state: &AppState) -> Result<u32, String> {
    let conn = state.db.0.lock();
    conn.query_row("SELECT 1", [], |_| Ok(()))
        .map_err(|error| format!("database ping failed: {error}"))?;
    let version: u32 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|error| format!("schema version read failed: {error}"))?;
    Ok(version)
}

pub async fn readyz(State(state): State<AppState>) -> Response {
    let database_ok = db_ping(&state).is_ok();
    let storage_configured = !state.is_server() || state.object_storage.s3_config().is_some();
    let ready = database_ok && storage_configured;
    let status = if ready {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (status, Json(json!({ "ready": ready }))).into_response()
}

pub async fn version(State(state): State<AppState>) -> Json<serde_json::Value> {
    Json(json!({
        "name": "dantalian",
        "version": env!("CARGO_PKG_VERSION"),
        "profile": state.profile.as_str(),
    }))
}

pub async fn status(State(state): State<AppState>) -> Json<serde_json::Value> {
    let db_result = db_ping(&state);
    let (database_ok, schema_version) = match db_result {
        Ok(version) => (true, Some(version)),
        Err(error) => {
            tracing::warn!("system status database check failed: {error}");
            (false, None)
        }
    };
    let latest_schema = crate::db::schema::SCHEMA_VERSION;
    let migrations_up_to_date = schema_version == Some(latest_schema);
    let storage = storage_report(&state);

    let jobs = state.db.audio_job_counts();
    let processor_heartbeat = state.db.latest_processor_heartbeat();
    let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
    let processor = match processor_heartbeat {
        Ok(Some(heartbeat)) => {
            let seen = heartbeat.last_seen_at.parse::<u64>().ok();
            let age_ms = seen.map(|seen| now_ms.saturating_sub(seen));
            json!({
                "configured": state.auth.processor_token_configured(),
                "last_seen_at": heartbeat.last_seen_at,
                "last_seen_age_seconds": age_ms.map(|ms| ms / 1000),
                "connected": age_ms.is_some_and(|ms| ms <= 180_000),
                "last_claim_at": heartbeat.last_claim_at,
                "last_error_at": heartbeat.last_error_at,
                "last_job_id": heartbeat.last_job_id,
                "version": heartbeat.version,
            })
        }
        Ok(None) => json!({
            "configured": state.auth.processor_token_configured(),
            "last_seen_at": null,
            "last_seen_age_seconds": null,
            "connected": false,
            "last_claim_at": null,
            "last_error_at": null,
            "last_job_id": null,
            "version": null,
        }),
        Err(error) => {
            tracing::warn!("system status processor heartbeat read failed: {error}");
            json!({
                "configured": state.auth.processor_token_configured(),
                "error": "processor status unavailable",
                "connected": false,
            })
        }
    };

    let audio_jobs = match jobs {
        Ok(summary) => json!({
            "queued": summary.queued,
            "running": summary.running,
            "completed": summary.completed,
            "failed": summary.failed,
            "limits": crate::api::audio_jobs::audio_job_limits(),
        }),
        Err(error) => {
            tracing::warn!("system status job count failed: {error}");
            json!({ "error": "audio job status unavailable" })
        }
    };

    let ok = database_ok && migrations_up_to_date && storage["configured"] == true;
    Json(json!({
        "ok": ok,
        "version": env!("CARGO_PKG_VERSION"),
        "profile": state.profile.as_str(),
        "database": {
            "ok": database_ok,
            "schema_version": schema_version,
        },
        "migrations": {
            "current": schema_version,
            "latest": latest_schema,
            "up_to_date": migrations_up_to_date,
        },
        "storage": storage,
        "audio_jobs": audio_jobs,
        "processor": processor,
        "cache": state.server_options().map(|options| json!({
            "dir": options.cache_dir,
            "max_mb": options.cache_max_mb,
        })),
    }))
}

fn storage_report(state: &AppState) -> serde_json::Value {
    match state.object_storage.s3_config() {
        Some(config) => json!({
            "backend": "s3",
            "configured": true,
            "endpoint": config.endpoint,
            "region": config.region,
            "bucket": config.bucket,
            "prefix": config.prefix,
            "path_style": true,
            "presign_get_ttl_seconds": config.presign_get_ttl_seconds,
            "presign_put_ttl_seconds": config.presign_put_ttl_seconds,
            "credentials_configured": true,
        }),
        None => json!({
            "backend": "local",
            "configured": true,
        }),
    }
}
