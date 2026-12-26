use super::*;
use crate::application::error::AppError;
use crate::ports::audio_jobs::{
    AudioJob, AudioJobClaim, AudioJobFailure, AudioJobRepository, AudioJobRequest, AudioJobStatus,
    MAX_AUDIO_JOB_ATTEMPTS,
};
use crate::ports::object_storage::AudioCodec;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::future::Future;
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) const OWNER_SCOPE: &str = "api-token";
const MIN_LEASE_SECONDS: u64 = 30;
const MAX_LEASE_SECONDS: u64 = 3600;
const MAX_BACKOFF_SECONDS: u64 = 86400;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioJobQueueSummary {
    pub queued: u64,
    pub running: u64,
    pub completed: u64,
    pub failed: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessorHeartbeat {
    pub processor_id: String,
    pub last_seen_at: String,
    pub last_claim_at: Option<String>,
    pub last_error_at: Option<String>,
    pub last_job_id: Option<String>,
    pub version: Option<String>,
}

const JOB_COLUMNS: &str = "id, status, input_object_key, output_object_key, codec, bitrate_kbps, idempotency_key, attempt_count, lease_until, started_at, finished_at, next_attempt_at, processor_id, provider_job_id, output_size_bytes, error_summary, created_at, updated_at";
const CLAIM_COLUMNS: &str = concat!(
    "id, status, input_object_key, output_object_key, codec, bitrate_kbps, idempotency_key, attempt_count, lease_until, started_at, finished_at, next_attempt_at, processor_id, provider_job_id, output_size_bytes, error_summary, created_at, updated_at, lease_token"
);

fn db_err(error: rusqlite::Error) -> AppError {
    AppError::Database(error.to_string())
}

fn now_millis_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn now_millis() -> String {
    now_millis_u64().to_string()
}

fn validate_processor_id(value: &str) -> Result<(), AppError> {
    if value.is_empty() || value.len() > 128 || value.chars().any(char::is_control) {
        return Err(AppError::Validation(
            "processor id must be 1-128 printable characters".to_string(),
        ));
    }
    Ok(())
}

fn validate_error_summary(value: &str) -> Result<String, AppError> {
    let value = value.trim();
    if value.is_empty() || value.len() > 1000 || value.chars().any(char::is_control) {
        return Err(AppError::Validation(
            "audio job error summary must be 1-1000 printable characters".to_string(),
        ));
    }
    Ok(value.to_string())
}

struct JobRow {
    id: String,
    status: String,
    input_object_key: String,
    output_object_key: String,
    codec: String,
    bitrate_kbps: i64,
    idempotency_key: Option<String>,
    attempt_count: i64,
    lease_until: Option<String>,
    started_at: Option<String>,
    finished_at: Option<String>,
    next_attempt_at: Option<String>,
    processor_id: Option<String>,
    provider_job_id: Option<String>,
    output_size_bytes: Option<i64>,
    error_summary: Option<String>,
    created_at: String,
    updated_at: String,
    lease_token: Option<String>,
}

fn job_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<JobRow> {
    Ok(JobRow {
        id: row.get(0)?,
        status: row.get(1)?,
        input_object_key: row.get(2)?,
        output_object_key: row.get(3)?,
        codec: row.get(4)?,
        bitrate_kbps: row.get(5)?,
        idempotency_key: row.get(6)?,
        attempt_count: row.get(7)?,
        lease_until: row.get(8)?,
        started_at: row.get(9)?,
        finished_at: row.get(10)?,
        next_attempt_at: row.get(11)?,
        processor_id: row.get(12)?,
        provider_job_id: row.get(13)?,
        output_size_bytes: row.get(14)?,
        error_summary: row.get(15)?,
        created_at: row.get(16)?,
        updated_at: row.get(17)?,
        lease_token: row.get(18).ok(),
    })
}

impl JobRow {
    fn into_job(self) -> Result<AudioJob, AppError> {
        let codec = match self.codec.as_str() {
            "opus" => AudioCodec::Opus,
            "aac" => AudioCodec::Aac,
            _ => return Err(AppError::Database("invalid audio job codec".to_string())),
        };
        let bitrate_kbps = u32::try_from(self.bitrate_kbps)
            .map_err(|_| AppError::Database("invalid audio job bitrate".to_string()))?;
        let attempt_count = u32::try_from(self.attempt_count)
            .map_err(|_| AppError::Database("invalid audio job attempt count".to_string()))?;
        let output_size_bytes = self
            .output_size_bytes
            .map(|v| {
                u64::try_from(v)
                    .map_err(|_| AppError::Database("invalid audio output size".to_string()))
            })
            .transpose()?;
        Ok(AudioJob {
            id: self.id,
            status: AudioJobStatus::parse(&self.status)?,
            input_object_key: self.input_object_key,
            output_object_key: self.output_object_key,
            codec,
            bitrate_kbps,
            idempotency_key: self.idempotency_key,
            attempt_count,
            lease_until: self.lease_until,
            started_at: self.started_at,
            finished_at: self.finished_at,
            next_attempt_at: self.next_attempt_at,
            processor_id: self.processor_id,
            provider_job_id: self.provider_job_id,
            output_size_bytes,
            error_summary: self.error_summary,
            created_at: self.created_at,
            updated_at: self.updated_at,
        })
    }
    fn into_claim(self) -> Result<AudioJobClaim, AppError> {
        let lease_token = self
            .lease_token
            .clone()
            .ok_or_else(|| AppError::Database("audio job lease token is missing".to_string()))?;
        Ok(AudioJobClaim {
            job: self.into_job()?,
            lease_token,
        })
    }
}

fn load_job_row(conn: &Connection, job_id: &str) -> Result<Option<JobRow>, AppError> {
    conn.query_row(
        &format!("SELECT {JOB_COLUMNS} FROM audio_jobs WHERE owner = ?1 AND id = ?2"),
        params![OWNER_SCOPE, job_id],
        job_row,
    )
    .optional()
    .map_err(db_err)
}

fn load_job(conn: &Connection, job_id: &str) -> Result<AudioJob, AppError> {
    load_job_row(conn, job_id)?
        .ok_or(AppError::NotFound)?
        .into_job()
}

fn touch_heartbeat_raw(
    conn: &Connection,
    processor_id: &str,
    last_claim_at: Option<String>,
    last_error_at: Option<String>,
    last_job_id: Option<String>,
    version: Option<String>,
) -> Result<(), AppError> {
    let now = now_millis();
    conn.execute(
        "INSERT INTO processor_heartbeats (processor_id, last_seen_at, last_claim_at, last_error_at, last_job_id, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(processor_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, last_claim_at = COALESCE(excluded.last_claim_at, processor_heartbeats.last_claim_at), last_error_at = COALESCE(excluded.last_error_at, processor_heartbeats.last_error_at), last_job_id = COALESCE(excluded.last_job_id, processor_heartbeats.last_job_id), version = COALESCE(excluded.version, processor_heartbeats.version)",
        params![processor_id, now, last_claim_at, last_error_at, last_job_id, version],
    ).map_err(db_err)?;
    Ok(())
}

fn touch_seen(conn: &Connection, processor_id: &str) -> Result<(), AppError> {
    touch_heartbeat_raw(conn, processor_id, None, None, None, None)
}

fn touch_claimed(conn: &Connection, processor_id: &str, job_id: &str) -> Result<(), AppError> {
    touch_heartbeat_raw(
        conn,
        processor_id,
        Some(now_millis()),
        None,
        Some(job_id.to_string()),
        None,
    )
}

fn recover_expired_conn(conn: &Connection, now: &str) -> Result<u32, AppError> {
    let max_attempts = i64::try_from(MAX_AUDIO_JOB_ATTEMPTS).unwrap_or(i64::MAX);
    let failed = conn.execute(
        "UPDATE audio_jobs SET status = 'failed', error_summary = 'audio job lease expired after max attempts', finished_at = ?1, updated_at = ?1, lease_until = NULL, processor_id = NULL, lease_token = NULL, next_attempt_at = NULL WHERE owner = ?2 AND status = 'running' AND (lease_until IS NULL OR CAST(lease_until AS INTEGER) <= ?3) AND attempt_count >= ?4",
        params![now, OWNER_SCOPE, now, max_attempts],
    ).map_err(db_err)?;
    let requeued = conn.execute(
        "UPDATE audio_jobs SET status = 'queued', error_summary = 'audio job lease expired; requeued', finished_at = NULL, updated_at = ?1, lease_until = NULL, processor_id = NULL, lease_token = NULL, next_attempt_at = NULL WHERE owner = ?2 AND status = 'running' AND (lease_until IS NULL OR CAST(lease_until AS INTEGER) <= ?3) AND attempt_count < ?4",
        params![now, OWNER_SCOPE, now, max_attempts],
    ).map_err(db_err)?;
    Ok((failed + requeued) as u32)
}

fn claim_locked(
    conn: &Connection,
    processor_id: &str,
    lease_seconds: u64,
    only_job_id: Option<&str>,
) -> Result<Option<AudioJobClaim>, AppError> {
    let lease_seconds = lease_seconds.clamp(MIN_LEASE_SECONDS, MAX_LEASE_SECONDS);
    let now_u = now_millis_u64();
    let now = now_u.to_string();
    let lease_until = now_u
        .checked_add(lease_seconds.saturating_mul(1000))
        .ok_or_else(|| AppError::Validation("audio lease is too long".to_string()))?
        .to_string();
    recover_expired_conn(conn, &now)?;
    let lease_token = uuid::Uuid::new_v4().simple().to_string();
    let max_attempts = i64::try_from(MAX_AUDIO_JOB_ATTEMPTS).unwrap_or(i64::MAX);
    let row: Option<JobRow> = if let Some(job_id) = only_job_id {
        let sql = format!(
            "UPDATE audio_jobs SET status = 'running', attempt_count = attempt_count + 1, lease_until = ?1, started_at = COALESCE(started_at, ?2), finished_at = NULL, next_attempt_at = NULL, processor_id = ?3, lease_token = ?4, updated_at = ?2 WHERE id = ?5 AND owner = ?6 AND attempt_count < ?7 AND ((status = 'queued' AND (next_attempt_at IS NULL OR CAST(next_attempt_at AS INTEGER) <= ?2)) OR (status = 'running' AND lease_until IS NOT NULL AND CAST(lease_until AS INTEGER) <= ?2)) RETURNING {CLAIM_COLUMNS}"
        );
        conn.query_row(
            &sql,
            params![
                lease_until,
                now,
                processor_id,
                lease_token,
                job_id,
                OWNER_SCOPE,
                max_attempts
            ],
            job_row,
        )
        .optional()
        .map_err(db_err)?
    } else {
        let sql = format!(
            "UPDATE audio_jobs SET status = 'running', attempt_count = attempt_count + 1, lease_until = ?1, started_at = COALESCE(started_at, ?2), finished_at = NULL, next_attempt_at = NULL, processor_id = ?3, lease_token = ?4, updated_at = ?2 WHERE id = (SELECT id FROM audio_jobs WHERE owner = ?5 AND attempt_count < ?6 AND ((status = 'queued' AND (next_attempt_at IS NULL OR CAST(next_attempt_at AS INTEGER) <= ?2)) OR (status = 'running' AND lease_until IS NOT NULL AND CAST(lease_until AS INTEGER) <= ?2)) ORDER BY (status = 'running') ASC, created_at ASC, id ASC LIMIT 1) AND owner = ?5 AND attempt_count < ?6 AND status IN ('queued', 'running') RETURNING {CLAIM_COLUMNS}"
        );
        conn.query_row(
            &sql,
            params![
                lease_until,
                now,
                processor_id,
                lease_token,
                OWNER_SCOPE,
                max_attempts
            ],
            job_row,
        )
        .optional()
        .map_err(db_err)?
    };
    match row {
        Some(row) => {
            let job_id = row.id.clone();
            let claim = row.into_claim()?;
            touch_claimed(conn, processor_id, &job_id)?;
            Ok(Some(claim))
        }
        None => {
            touch_seen(conn, processor_id)?;
            Ok(None)
        }
    }
}

impl Db {
    fn submit_inner(&self, request: AudioJobRequest) -> Result<AudioJob, AppError> {
        let mut conn = self.0.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        if let Some(key) = request.idempotency_key.as_deref() {
            let existing = tx.query_row(&format!("SELECT {JOB_COLUMNS} FROM audio_jobs WHERE owner = ?1 AND idempotency_key = ?2"), params![OWNER_SCOPE, key], job_row).optional().map_err(db_err)?;
            if let Some(row) = existing {
                let job = row.into_job()?;
                let same = job.input_object_key == request.input_object_key
                    && job.output_object_key == request.output_object_key
                    && job.codec == request.codec
                    && job.bitrate_kbps == request.bitrate_kbps;
                if same {
                    return Ok(job);
                }
                return Err(AppError::Conflict(
                    "idempotency key is already used for another audio job".to_string(),
                ));
            }
        }
        let active: Option<String> = tx.query_row("SELECT id FROM audio_jobs WHERE owner = ?1 AND output_object_key = ?2 AND status IN ('queued', 'running', 'completed') LIMIT 1", params![OWNER_SCOPE, request.output_object_key], |r| r.get(0)).optional().map_err(db_err)?;
        if active.is_some() {
            return Err(AppError::Conflict(
                "audio job output object is already assigned".to_string(),
            ));
        }
        let id = uuid::Uuid::new_v4().simple().to_string();
        let now = now_millis();
        let bitrate = i64::try_from(request.bitrate_kbps)
            .map_err(|_| AppError::Validation("invalid audio bitrate".to_string()))?;
        tx.execute(
            "INSERT INTO audio_jobs (id, status, input_object_key, output_object_key, codec, bitrate_kbps, idempotency_key, attempt_count, error_summary, owner, created_at, updated_at) VALUES (?1, 'queued', ?2, ?3, ?4, ?5, ?6, 0, NULL, ?7, ?8, ?8)",
            params![id, request.input_object_key, request.output_object_key, request.codec.as_str(), bitrate, request.idempotency_key, OWNER_SCOPE, now],
        ).map_err(|e| { let m = e.to_string().to_ascii_lowercase(); if m.contains("unique") { AppError::Conflict("audio job already exists".to_string()) } else { db_err(e) } })?;
        let job = load_job(&tx, &id)?;
        tx.commit().map_err(db_err)?;
        Ok(job)
    }

    fn get_inner(&self, job_id: &str) -> Result<AudioJob, AppError> {
        let conn = self.0.lock();
        load_job(&conn, job_id)
    }

    fn claim_next_inner(
        &self,
        processor_id: &str,
        lease_seconds: u64,
    ) -> Result<Option<AudioJobClaim>, AppError> {
        validate_processor_id(processor_id)?;
        let mut conn = self.0.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        let claim = claim_locked(&tx, processor_id, lease_seconds, None)?;
        tx.commit().map_err(db_err)?;
        Ok(claim)
    }

    fn claim_by_id_inner(
        &self,
        job_id: &str,
        processor_id: &str,
        lease_seconds: u64,
    ) -> Result<Option<AudioJobClaim>, AppError> {
        validate_processor_id(processor_id)?;
        let mut conn = self.0.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        let claim = claim_locked(&tx, processor_id, lease_seconds, Some(job_id))?;
        tx.commit().map_err(db_err)?;
        Ok(claim)
    }

    fn renew_inner(
        &self,
        claim: &AudioJobClaim,
        lease_seconds: u64,
    ) -> Result<AudioJobClaim, AppError> {
        let lease_seconds = lease_seconds.clamp(MIN_LEASE_SECONDS, MAX_LEASE_SECONDS);
        let now_u = now_millis_u64();
        let now = now_u.to_string();
        let lease_until = now_u
            .checked_add(lease_seconds.saturating_mul(1000))
            .ok_or_else(|| AppError::Validation("audio lease is too long".to_string()))?
            .to_string();
        let processor_id = claim.job.processor_id.clone().unwrap_or_default();
        let mut conn = self.0.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        let sql = format!(
            "UPDATE audio_jobs SET lease_until = ?1, updated_at = ?2 WHERE id = ?3 AND owner = ?4 AND status = 'running' AND processor_id = ?5 AND lease_token = ?6 AND lease_until IS NOT NULL AND CAST(lease_until AS INTEGER) > ?2 RETURNING {CLAIM_COLUMNS}"
        );
        let row = tx
            .query_row(
                &sql,
                params![
                    lease_until,
                    now,
                    claim.job.id,
                    OWNER_SCOPE,
                    processor_id,
                    claim.lease_token
                ],
                job_row,
            )
            .optional()
            .map_err(db_err)?;
        let row = row
            .ok_or_else(|| AppError::Conflict("audio job lease is no longer valid".to_string()))?;
        touch_seen(&tx, &processor_id)?;
        let refreshed = row.into_claim()?;
        tx.commit().map_err(db_err)?;
        Ok(refreshed)
    }

    fn complete_inner(
        &self,
        claim: &AudioJobClaim,
        output_size_bytes: u64,
    ) -> Result<AudioJob, AppError> {
        if output_size_bytes == 0 {
            return Err(AppError::Validation(
                "audio job output is empty".to_string(),
            ));
        }
        let output_size = i64::try_from(output_size_bytes)
            .map_err(|_| AppError::Validation("audio output is too large".to_string()))?;
        let now = now_millis();
        let processor_id = claim.job.processor_id.clone().unwrap_or_default();
        let mut conn = self.0.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        let changed = tx.execute(
            "UPDATE audio_jobs SET status = 'completed', finished_at = ?1, updated_at = ?1, lease_until = NULL, processor_id = NULL, lease_token = NULL, next_attempt_at = NULL, output_size_bytes = ?2, error_summary = NULL WHERE id = ?3 AND owner = ?4 AND status = 'running' AND processor_id = ?5 AND lease_token = ?6 AND lease_until IS NOT NULL AND CAST(lease_until AS INTEGER) > ?7",
            params![now, output_size, claim.job.id, OWNER_SCOPE, processor_id, claim.lease_token, now],
        ).map_err(db_err)?;
        if changed == 0 {
            return Err(AppError::Conflict(
                "audio job lease is no longer valid".to_string(),
            ));
        }
        let job = load_job(&tx, &claim.job.id)?;
        tx.commit().map_err(db_err)?;
        Ok(job)
    }

    fn fail_inner(
        &self,
        claim: &AudioJobClaim,
        failure: AudioJobFailure,
    ) -> Result<AudioJob, AppError> {
        let error_summary = validate_error_summary(&failure.error_summary)?;
        let now_u = now_millis_u64();
        let now = now_u.to_string();
        let processor_id = claim.job.processor_id.clone().unwrap_or_default();
        let can_retry = failure.retryable && claim.job.attempt_count < MAX_AUDIO_JOB_ATTEMPTS;
        let mut conn = self.0.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        let changed = if can_retry {
            let backoff = failure.backoff_seconds.min(MAX_BACKOFF_SECONDS);
            let next_attempt = now_u
                .checked_add(backoff.saturating_mul(1000))
                .ok_or_else(|| AppError::Validation("audio retry delay is too long".to_string()))?
                .to_string();
            tx.execute(
                "UPDATE audio_jobs SET status = 'queued', error_summary = ?1, finished_at = NULL, next_attempt_at = ?2, lease_until = NULL, processor_id = NULL, lease_token = NULL, updated_at = ?3 WHERE id = ?4 AND owner = ?5 AND status = 'running' AND processor_id = ?6 AND lease_token = ?7 AND lease_until IS NOT NULL AND CAST(lease_until AS INTEGER) > ?8",
                params![error_summary, next_attempt, now, claim.job.id, OWNER_SCOPE, processor_id, claim.lease_token, now],
            ).map_err(db_err)?
        } else {
            tx.execute(
                "UPDATE audio_jobs SET status = 'failed', error_summary = ?1, finished_at = ?2, next_attempt_at = NULL, lease_until = NULL, processor_id = NULL, lease_token = NULL, updated_at = ?2 WHERE id = ?3 AND owner = ?4 AND status = 'running' AND processor_id = ?5 AND lease_token = ?6 AND lease_until IS NOT NULL AND CAST(lease_until AS INTEGER) > ?7",
                params![error_summary, now, claim.job.id, OWNER_SCOPE, processor_id, claim.lease_token, now],
            ).map_err(db_err)?
        };
        if changed == 0 {
            return Err(AppError::Conflict(
                "audio job lease is no longer valid".to_string(),
            ));
        }
        let job = load_job(&tx, &claim.job.id)?;
        tx.commit().map_err(db_err)?;
        Ok(job)
    }

    fn retry_inner(&self, job_id: &str, missing_output: bool) -> Result<AudioJob, AppError> {
        let now = now_millis();
        let mut conn = self.0.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        let changed = if missing_output {
            tx.execute(
                "UPDATE audio_jobs SET status = 'queued', attempt_count = 0, error_summary = 'completed output object is missing; requeued', lease_until = NULL, started_at = NULL, finished_at = NULL, next_attempt_at = NULL, processor_id = NULL, lease_token = NULL, output_size_bytes = NULL, updated_at = ?1 WHERE id = ?2 AND owner = ?3 AND status = 'completed'",
                params![now, job_id, OWNER_SCOPE],
            ).map_err(db_err)?
        } else {
            tx.execute(
                "UPDATE audio_jobs SET status = 'queued', attempt_count = 0, error_summary = NULL, lease_until = NULL, started_at = NULL, finished_at = NULL, next_attempt_at = NULL, processor_id = NULL, lease_token = NULL, output_size_bytes = NULL, updated_at = ?1 WHERE id = ?2 AND owner = ?3 AND status = 'failed'",
                params![now, job_id, OWNER_SCOPE],
            ).map_err(db_err)?
        };
        if changed == 0 {
            return match load_job_row(&tx, job_id)? {
                None => Err(AppError::NotFound),
                Some(row) => {
                    let job = row.into_job()?;
                    let msg = if missing_output {
                        format!(
                            "audio job cannot requeue missing output from {}",
                            job.status.as_str()
                        )
                    } else {
                        format!("audio job cannot retry from {}", job.status.as_str())
                    };
                    Err(AppError::Conflict(msg))
                }
            };
        }
        let job = load_job(&tx, job_id)?;
        tx.commit().map_err(db_err)?;
        Ok(job)
    }

    fn recover_inner(&self) -> Result<u32, AppError> {
        let conn = self.0.lock();
        recover_expired_conn(&conn, &now_millis())
    }

    fn dispatchable_inner(&self, limit: u32) -> Result<Vec<String>, AppError> {
        let limit = i64::from(limit.clamp(1, 100));
        let now = now_millis();
        let conn = self.0.lock();
        let mut stmt = conn.prepare("SELECT id FROM audio_jobs WHERE owner = ?1 AND status = 'queued' AND attempt_count < ?2 AND (next_attempt_at IS NULL OR CAST(next_attempt_at AS INTEGER) <= ?3) ORDER BY created_at ASC, id ASC LIMIT ?4").map_err(db_err)?;
        let max_attempts = i64::try_from(MAX_AUDIO_JOB_ATTEMPTS).unwrap_or(i64::MAX);
        let rows = stmt
            .query_map(params![OWNER_SCOPE, max_attempts, now, limit], |r| {
                r.get::<_, String>(0)
            })
            .map_err(db_err)?;
        let mut ids = Vec::new();
        for row in rows {
            ids.push(row.map_err(db_err)?);
        }
        Ok(ids)
    }

    pub fn audio_job_counts(&self) -> Result<AudioJobQueueSummary, String> {
        let conn = self.0.lock();
        let mut stmt = conn
            .prepare("SELECT status, COUNT(*) FROM audio_jobs WHERE owner = ?1 GROUP BY status")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![OWNER_SCOPE], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut summary = AudioJobQueueSummary {
            queued: 0,
            running: 0,
            completed: 0,
            failed: 0,
        };
        for row in rows {
            let (status, count) = row.map_err(|e| e.to_string())?;
            let count = u64::try_from(count).unwrap_or(0);
            match status.as_str() {
                "queued" => summary.queued = count,
                "running" => summary.running = count,
                "completed" => summary.completed = count,
                "failed" => summary.failed = count,
                _ => {}
            }
        }
        Ok(summary)
    }

    pub fn latest_processor_heartbeat(&self) -> Result<Option<ProcessorHeartbeat>, String> {
        let conn = self.0.lock();
        conn.query_row(
            "SELECT processor_id, last_seen_at, last_claim_at, last_error_at, last_job_id, version FROM processor_heartbeats ORDER BY CAST(last_seen_at AS INTEGER) DESC, processor_id ASC LIMIT 1",
            [],
            |row| Ok(ProcessorHeartbeat { processor_id: row.get(0)?, last_seen_at: row.get(1)?, last_claim_at: row.get(2)?, last_error_at: row.get(3)?, last_job_id: row.get(4)?, version: row.get(5)? }),
        ).optional().map_err(|e| e.to_string())
    }

    pub fn touch_processor_error(
        &self,
        processor_id: &str,
        job_id: Option<&str>,
        version: &str,
    ) -> Result<(), String> {
        if processor_id.trim().is_empty() {
            return Err("processor id must not be empty".to_string());
        }
        let conn = self.0.lock();
        let version = if version.is_empty() {
            None
        } else {
            Some(version.to_string())
        };
        touch_heartbeat_raw(
            &conn,
            processor_id,
            None,
            Some(now_millis()),
            job_id.map(|s| s.to_string()),
            version,
        )
        .map_err(|e| e.to_string())
    }

    pub fn list_audio_jobs(&self, limit: u32) -> Result<Vec<AudioJob>, String> {
        let limit = i64::from(limit.clamp(1, 1000));
        let conn = self.0.lock();
        let mut stmt = conn.prepare(&format!("SELECT {JOB_COLUMNS} FROM audio_jobs WHERE owner = ?1 ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ?2")).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![OWNER_SCOPE, limit], job_row)
            .map_err(|e| e.to_string())?;
        let mut jobs = Vec::new();
        for row in rows {
            let row = row.map_err(|e| e.to_string())?;
            jobs.push(row.into_job().map_err(|e| e.to_string())?);
        }
        Ok(jobs)
    }
}

impl AudioJobRepository for Db {
    fn submit(&self, request: AudioJobRequest) -> impl Future<Output = Result<AudioJob, AppError>> {
        let db = self.clone();
        async move { db.submit_inner(request) }
    }
    fn get(&self, job_id: &str) -> impl Future<Output = Result<AudioJob, AppError>> {
        let db = self.clone();
        let job_id = job_id.to_string();
        async move { db.get_inner(&job_id) }
    }
    fn claim_next(
        &self,
        processor_id: &str,
        lease_seconds: u64,
    ) -> impl Future<Output = Result<Option<AudioJobClaim>, AppError>> {
        let db = self.clone();
        let processor_id = processor_id.to_string();
        async move { db.claim_next_inner(&processor_id, lease_seconds) }
    }
    fn claim_by_id(
        &self,
        job_id: &str,
        processor_id: &str,
        lease_seconds: u64,
    ) -> impl Future<Output = Result<Option<AudioJobClaim>, AppError>> {
        let db = self.clone();
        let job_id = job_id.to_string();
        let processor_id = processor_id.to_string();
        async move { db.claim_by_id_inner(&job_id, &processor_id, lease_seconds) }
    }
    fn renew_lease(
        &self,
        claim: &AudioJobClaim,
        lease_seconds: u64,
    ) -> impl Future<Output = Result<AudioJobClaim, AppError>> {
        let db = self.clone();
        let claim = claim.clone();
        async move { db.renew_inner(&claim, lease_seconds) }
    }
    fn complete(
        &self,
        claim: &AudioJobClaim,
        output_size_bytes: u64,
    ) -> impl Future<Output = Result<AudioJob, AppError>> {
        let db = self.clone();
        let claim = claim.clone();
        async move { db.complete_inner(&claim, output_size_bytes) }
    }
    fn fail(
        &self,
        claim: &AudioJobClaim,
        failure: AudioJobFailure,
    ) -> impl Future<Output = Result<AudioJob, AppError>> {
        let db = self.clone();
        let claim = claim.clone();
        async move { db.fail_inner(&claim, failure) }
    }
    fn retry(&self, job_id: &str) -> impl Future<Output = Result<AudioJob, AppError>> {
        let db = self.clone();
        let job_id = job_id.to_string();
        async move { db.retry_inner(&job_id, false) }
    }
    fn requeue_missing_output(
        &self,
        job_id: &str,
    ) -> impl Future<Output = Result<AudioJob, AppError>> {
        let db = self.clone();
        let job_id = job_id.to_string();
        async move { db.retry_inner(&job_id, true) }
    }
    fn recover_expired(&self) -> impl Future<Output = Result<u32, AppError>> {
        let db = self.clone();
        async move { db.recover_inner() }
    }
    fn dispatchable_ids(&self, limit: u32) -> impl Future<Output = Result<Vec<String>, AppError>> {
        let db = self.clone();
        async move { db.dispatchable_inner(limit) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_db(label: &str) -> (Db, PathBuf) {
        let _ = label;
        // In-memory: fast, parallel-safe, and immune to temp-dir sandboxing.
        (Db::new(":memory:").unwrap(), PathBuf::new())
    }
    fn req(output: &str, idem: Option<&str>) -> AudioJobRequest {
        AudioJobRequest {
            input_object_key: "audio/in.flac".to_string(),
            output_object_key: output.to_string(),
            codec: AudioCodec::Opus,
            bitrate_kbps: 192,
            idempotency_key: idem.map(|s| s.to_string()),
        }
    }
    fn set_col(db: &Db, job_id: &str, sql: &str) {
        let conn = db.0.lock();
        conn.execute(sql, params![job_id]).unwrap();
    }

    #[tokio::test]
    async fn submit_idempotency_and_active_output() {
        let (db, path) = temp_db("submit");
        let job = db
            .submit(req("audio/encoded/opus/a.opus", Some("key-1")))
            .await
            .unwrap();
        assert_eq!(job.status, AudioJobStatus::Queued);
        assert_eq!(job.attempt_count, 0);
        assert_eq!(job.id.len(), 32);
        let again = db
            .submit(req("audio/encoded/opus/a.opus", Some("key-1")))
            .await
            .unwrap();
        assert_eq!(again.id, job.id);
        let conflict = db
            .submit(req("audio/encoded/opus/b.opus", Some("key-1")))
            .await
            .unwrap_err();
        assert!(matches!(conflict, AppError::Conflict(_)), "{conflict:?}");
        let active = db
            .submit(req("audio/encoded/opus/a.opus", None))
            .await
            .unwrap_err();
        assert!(matches!(active, AppError::Conflict(_)), "{active:?}");
        assert!(matches!(
            db.get("0".repeat(32).as_str()).await.unwrap_err(),
            AppError::NotFound
        ));
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn unique_claim_renew_complete_and_heartbeat() {
        let (db, path) = temp_db("claim");
        let job = db
            .submit(req("audio/encoded/opus/a.opus", None))
            .await
            .unwrap();
        let c1 = db
            .claim_next("proc-1", 600)
            .await
            .unwrap()
            .expect("first claim");
        assert_eq!(c1.job.id, job.id);
        assert_eq!(c1.job.attempt_count, 1);
        assert_eq!(c1.lease_token.len(), 32);
        assert!(db.claim_next("proc-2", 600).await.unwrap().is_none());
        let renewed = db.renew_lease(&c1, 900).await.unwrap();
        assert_eq!(renewed.lease_token, c1.lease_token);
        let mut stale = c1.clone();
        stale.lease_token = "0".repeat(32);
        assert!(matches!(
            db.renew_lease(&stale, 900).await.unwrap_err(),
            AppError::Conflict(_)
        ));
        assert!(matches!(
            db.complete(&c1, 0).await.unwrap_err(),
            AppError::Validation(_)
        ));
        let done = db.complete(&c1, 12345).await.unwrap();
        assert_eq!(done.status, AudioJobStatus::Completed);
        assert_eq!(done.output_size_bytes, Some(12345));
        assert!(done.lease_until.is_none());
        assert!(done.processor_id.is_none());
        let hb = db.latest_processor_heartbeat().unwrap().expect("heartbeat");
        assert_eq!(hb.processor_id, "proc-1");
        assert!(hb.last_claim_at.is_some());
        assert_eq!(hb.last_job_id.as_deref(), Some(job.id.as_str()));
        let counts = db.audio_job_counts().unwrap();
        assert_eq!(counts.completed, 1);
        assert_eq!(db.list_audio_jobs(10).unwrap().len(), 1);
        assert!(
            db.claim_by_id(&job.id, "proc-1", 600)
                .await
                .unwrap()
                .is_none()
        );
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn expired_lease_rejected_and_recovered() {
        let (db, path) = temp_db("expiry");
        let job = db
            .submit(req("audio/encoded/opus/a.opus", None))
            .await
            .unwrap();
        let c1 = db.claim_next("proc-1", 600).await.unwrap().unwrap();
        set_col(
            &db,
            &job.id,
            "UPDATE audio_jobs SET lease_until = '1' WHERE id = ?1",
        );
        assert!(matches!(
            db.complete(&c1, 10).await.unwrap_err(),
            AppError::Conflict(_)
        ));
        assert!(matches!(
            db.renew_lease(&c1, 600).await.unwrap_err(),
            AppError::Conflict(_)
        ));
        assert!(matches!(
            db.fail(
                &c1,
                AudioJobFailure {
                    error_summary: "late".into(),
                    retryable: true,
                    backoff_seconds: 1
                }
            )
            .await
            .unwrap_err(),
            AppError::Conflict(_)
        ));
        assert_eq!(db.recover_expired().await.unwrap(), 1);
        let recovered = db.get(&job.id).await.unwrap();
        assert_eq!(recovered.status, AudioJobStatus::Queued);
        assert_eq!(
            recovered.error_summary.as_deref(),
            Some("audio job lease expired; requeued")
        );
        let c2 = db
            .claim_next("proc-2", 600)
            .await
            .unwrap()
            .expect("reclaim");
        assert_eq!(c2.job.attempt_count, 2);
        assert_ne!(c2.lease_token, c1.lease_token);
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn expired_lease_at_max_attempts_fails() {
        let (db, path) = temp_db("maxattempts");
        let job = db
            .submit(req("audio/encoded/opus/a.opus", None))
            .await
            .unwrap();
        let _c = db.claim_next("proc-1", 600).await.unwrap().unwrap();
        set_col(
            &db,
            &job.id,
            "UPDATE audio_jobs SET lease_until = '1', attempt_count = 3 WHERE id = ?1",
        );
        assert_eq!(db.recover_expired().await.unwrap(), 1);
        assert_eq!(
            db.get(&job.id).await.unwrap().status,
            AudioJobStatus::Failed
        );
        assert!(db.claim_next("proc-1", 600).await.unwrap().is_none());
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn fail_backoff_retry_and_requeue() {
        let (db, path) = temp_db("fail");
        let job = db
            .submit(req("audio/encoded/opus/a.opus", None))
            .await
            .unwrap();
        let c1 = db.claim_next("proc-1", 600).await.unwrap().unwrap();
        let before = now_millis_u64();
        let failed = db
            .fail(
                &c1,
                AudioJobFailure {
                    error_summary: " boom ".into(),
                    retryable: true,
                    backoff_seconds: 3600,
                },
            )
            .await
            .unwrap();
        assert_eq!(failed.status, AudioJobStatus::Queued);
        let next: u64 = failed.next_attempt_at.unwrap().parse().unwrap();
        assert!(
            next >= before + 3_600_000 && next <= before + 3_600_000 + 5000,
            "next={next} before={before}"
        );
        assert_eq!(failed.error_summary.as_deref(), Some("boom"));
        assert!(db.dispatchable_ids(10).await.unwrap().is_empty());
        assert!(db.claim_next("proc-1", 600).await.unwrap().is_none());
        set_col(
            &db,
            &job.id,
            "UPDATE audio_jobs SET next_attempt_at = NULL WHERE id = ?1",
        );
        assert_eq!(db.dispatchable_ids(10).await.unwrap(), vec![job.id.clone()]);
        let c2 = db.claim_next("proc-1", 600).await.unwrap().unwrap();
        let failed2 = db
            .fail(
                &c2,
                AudioJobFailure {
                    error_summary: "fatal".into(),
                    retryable: false,
                    backoff_seconds: 0,
                },
            )
            .await
            .unwrap();
        assert_eq!(failed2.status, AudioJobStatus::Failed);
        assert!(failed2.finished_at.is_some());
        assert!(matches!(
            db.requeue_missing_output(&job.id).await.unwrap_err(),
            AppError::Conflict(_)
        ));
        let retried = db.retry(&job.id).await.unwrap();
        assert_eq!(retried.status, AudioJobStatus::Queued);
        assert_eq!(retried.attempt_count, 0);
        assert!(matches!(
            db.retry(&job.id).await.unwrap_err(),
            AppError::Conflict(_)
        ));
        assert!(matches!(
            db.retry(&"0".repeat(32)).await.unwrap_err(),
            AppError::NotFound
        ));
        let c3 = db.claim_next("proc-1", 600).await.unwrap().unwrap();
        db.complete(&c3, 99).await.unwrap();
        let requeued = db.requeue_missing_output(&job.id).await.unwrap();
        assert_eq!(requeued.status, AudioJobStatus::Queued);
        assert_eq!(
            requeued.error_summary.as_deref(),
            Some("completed output object is missing; requeued")
        );
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn fail_at_max_attempts_is_terminal_and_error_touch() {
        let (db, path) = temp_db("failmax");
        let job = db
            .submit(req("audio/encoded/opus/a.opus", None))
            .await
            .unwrap();
        set_col(
            &db,
            &job.id,
            "UPDATE audio_jobs SET attempt_count = 2 WHERE id = ?1",
        );
        let c = db.claim_next("proc-9", 600).await.unwrap().unwrap();
        assert_eq!(c.job.attempt_count, 3);
        let failed = db
            .fail(
                &c,
                AudioJobFailure {
                    error_summary: "again".into(),
                    retryable: true,
                    backoff_seconds: 5,
                },
            )
            .await
            .unwrap();
        assert_eq!(failed.status, AudioJobStatus::Failed);
        db.touch_processor_error("proc-9", Some(&job.id), "1.2.3")
            .unwrap();
        let hb = db.latest_processor_heartbeat().unwrap().unwrap();
        assert!(hb.last_error_at.is_some());
        assert_eq!(hb.version.as_deref(), Some("1.2.3"));
        assert_eq!(db.audio_job_counts().unwrap().failed, 1);
        drop(db);
        let _ = std::fs::remove_file(path);
    }
}
