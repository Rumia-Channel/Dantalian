use super::*;
use crate::application::error::AppError;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MultipartUploadSession {
    pub id: String,
    pub provider_upload_id: String,
    pub object_key: String,
    pub object_kind: String,
    pub expected_size: u64,
    pub content_type: String,
    pub status: String,
    pub owner: String,
    pub created_at: String,
}

const SESSION_COLUMNS: &str = "id, provider_upload_id, object_key, object_kind, expected_size, content_type, status, owner, created_at";
const ALLOWED_STATUSES: [&str; 6] = [
    "pending",
    "uploading",
    "complete",
    "finalized",
    "aborted",
    "failed",
];

fn db_err(error: rusqlite::Error) -> AppError {
    AppError::Database(error.to_string())
}

type SessionTuple = (
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    String,
);

fn session_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionTuple> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        row.get(7)?,
        row.get(8)?,
    ))
}

fn session_from_tuple(t: SessionTuple) -> Result<MultipartUploadSession, AppError> {
    Ok(MultipartUploadSession {
        id: t.0,
        provider_upload_id: t.1,
        object_key: t.2,
        object_kind: t.3,
        expected_size: t
            .4
            .parse::<u64>()
            .map_err(|_| AppError::Database("invalid multipart expected_size".to_string()))?,
        content_type: t.5,
        status: t.6,
        owner: t.7,
        created_at: t.8,
    })
}

fn load_session_conn(
    conn: &Connection,
    id: &str,
) -> Result<Option<MultipartUploadSession>, AppError> {
    let raw = conn
        .query_row(
            &format!("SELECT {SESSION_COLUMNS} FROM multipart_uploads WHERE id = ?1"),
            params![id],
            session_row,
        )
        .optional()
        .map_err(db_err)?;
    match raw {
        None => Ok(None),
        Some(t) => Ok(Some(session_from_tuple(t)?)),
    }
}

impl Db {
    pub fn insert_multipart_session(
        &self,
        session: &MultipartUploadSession,
    ) -> Result<(), AppError> {
        if !matches!(session.object_kind.as_str(), "epub" | "audio") {
            return Err(AppError::Validation(format!(
                "invalid multipart object_kind: {}",
                session.object_kind
            )));
        }
        if !ALLOWED_STATUSES.contains(&session.status.as_str()) {
            return Err(AppError::Validation(format!(
                "invalid multipart status: {}",
                session.status
            )));
        }
        if session.id.is_empty()
            || session.provider_upload_id.is_empty()
            || session.object_key.is_empty()
        {
            return Err(AppError::Validation(
                "multipart session id, provider_upload_id and object_key are required".to_string(),
            ));
        }
        let conn = self.0.lock();
        conn.execute(
            "INSERT INTO multipart_uploads (id, provider_upload_id, object_key, object_kind, expected_size, content_type, status, owner, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![session.id, session.provider_upload_id, session.object_key, session.object_kind, session.expected_size.to_string(), session.content_type, session.status, session.owner, session.created_at],
        ).map_err(|e| { let m = e.to_string().to_ascii_lowercase(); if m.contains("unique") { AppError::Conflict("multipart upload already exists".to_string()) } else { db_err(e) } })?;
        Ok(())
    }

    pub fn get_multipart_session(
        &self,
        id: &str,
    ) -> Result<Option<MultipartUploadSession>, AppError> {
        let conn = self.0.lock();
        load_session_conn(&conn, id)
    }

    fn transition_multipart(&self, id: &str, from: &[&str], to: &str) -> Result<(), AppError> {
        let conn = self.0.lock();
        let changed = match from.len() {
            1 => conn
                .execute(
                    "UPDATE multipart_uploads SET status = ?1 WHERE id = ?2 AND status = ?3",
                    params![to, id, from[0]],
                )
                .map_err(db_err)?,
            2 => conn
                .execute(
                    "UPDATE multipart_uploads SET status = ?1 WHERE id = ?2 AND status IN (?3, ?4)",
                    params![to, id, from[0], from[1]],
                )
                .map_err(db_err)?,
            _ => {
                return Err(AppError::Internal(
                    "unsupported multipart transition".to_string(),
                ));
            }
        };
        if changed == 0 {
            return match load_session_conn(&conn, id)? {
                None => Err(AppError::NotFound),
                Some(session) => Err(AppError::Conflict(format!(
                    "multipart session cannot move to {to} from status {}",
                    session.status
                ))),
            };
        }
        Ok(())
    }

    pub fn mark_multipart_uploading(&self, id: &str) -> Result<(), AppError> {
        self.transition_multipart(id, &["pending"], "uploading")
    }

    pub fn mark_multipart_failed(&self, id: &str) -> Result<(), AppError> {
        self.transition_multipart(id, &["pending", "uploading"], "failed")
    }

    pub fn mark_multipart_complete(&self, id: &str) -> Result<(), AppError> {
        self.transition_multipart(id, &["pending", "uploading"], "complete")
    }

    pub fn abort_multipart_session(&self, id: &str) -> Result<(), AppError> {
        self.transition_multipart(id, &["pending", "uploading"], "aborted")
    }

    pub fn mark_multipart_expired(&self, id: &str) -> Result<(), AppError> {
        self.transition_multipart(id, &["pending", "uploading"], "failed")
    }

    pub fn finalize_multipart_session(
        &self,
        id: &str,
        expected_kind: &str,
    ) -> Result<MultipartUploadSession, AppError> {
        let conn = self.0.lock();
        let session = load_session_conn(&conn, id)?.ok_or(AppError::NotFound)?;
        if session.object_kind != expected_kind {
            return Err(AppError::Validation(format!(
                "multipart session kind {} does not match expected {expected_kind}",
                session.object_kind
            )));
        }
        if session.status != "complete" {
            return Err(AppError::Conflict(format!(
                "multipart session cannot finalize from status {}",
                session.status
            )));
        }
        let changed = conn.execute(
            "UPDATE multipart_uploads SET status = 'finalized' WHERE id = ?1 AND status = 'complete' AND object_kind = ?2",
            params![id, expected_kind],
        ).map_err(db_err)?;
        if changed == 0 {
            return match load_session_conn(&conn, id)? {
                None => Err(AppError::NotFound),
                Some(current) => Err(AppError::Conflict(format!(
                    "multipart session cannot finalize from status {}",
                    current.status
                ))),
            };
        }
        load_session_conn(&conn, id)?.ok_or(AppError::NotFound)
    }

    pub fn expired_multipart_sessions(
        &self,
        cutoff_millis: u64,
    ) -> Result<Vec<MultipartUploadSession>, AppError> {
        let conn = self.0.lock();
        let mut stmt = conn.prepare(&format!("SELECT {SESSION_COLUMNS} FROM multipart_uploads WHERE status IN ('pending', 'uploading') AND CAST(created_at AS INTEGER) < ?1 ORDER BY CAST(created_at AS INTEGER) ASC, id ASC")).map_err(db_err)?;
        let rows = stmt
            .query_map(
                params![i64::try_from(cutoff_millis).unwrap_or(i64::MAX)],
                session_row,
            )
            .map_err(db_err)?;
        let mut sessions = Vec::new();
        for row in rows {
            sessions.push(session_from_tuple(row.map_err(db_err)?)?);
        }
        Ok(sessions)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::audio_jobs::OWNER_SCOPE;
    use std::path::PathBuf;

    fn temp_db(label: &str) -> (Db, PathBuf) {
        let _ = label;
        (Db::new(":memory:").unwrap(), PathBuf::new())
    }
    fn session(id: &str, kind: &str, created_at: &str) -> MultipartUploadSession {
        MultipartUploadSession {
            id: id.to_string(),
            provider_upload_id: format!("provider-{id}"),
            object_key: format!("epubs/{id}.epub"),
            object_kind: kind.to_string(),
            expected_size: 1234567,
            content_type: "application/epub+zip".to_string(),
            status: "pending".to_string(),
            owner: OWNER_SCOPE.to_string(),
            created_at: created_at.to_string(),
        }
    }

    #[test]
    fn insert_get_and_happy_transitions() {
        let (db, path) = temp_db("happy");
        db.insert_multipart_session(&session("a".repeat(32).as_str(), "epub", "1000"))
            .unwrap();
        let got = db
            .get_multipart_session(&"a".repeat(32))
            .unwrap()
            .expect("session");
        assert_eq!(got.expected_size, 1234567);
        assert_eq!(got.status, "pending");
        assert!(db.get_multipart_session(&"b".repeat(32)).unwrap().is_none());
        assert!(matches!(
            db.insert_multipart_session(&session("a".repeat(32).as_str(), "epub", "1000"))
                .unwrap_err(),
            AppError::Conflict(_)
        ));
        db.mark_multipart_uploading(&"a".repeat(32)).unwrap();
        assert_eq!(
            db.get_multipart_session(&"a".repeat(32))
                .unwrap()
                .unwrap()
                .status,
            "uploading"
        );
        assert!(matches!(
            db.mark_multipart_uploading(&"a".repeat(32)).unwrap_err(),
            AppError::Conflict(_)
        ));
        db.mark_multipart_complete(&"a".repeat(32)).unwrap();
        let finalized = db
            .finalize_multipart_session(&"a".repeat(32), "epub")
            .unwrap();
        assert_eq!(finalized.status, "finalized");
        assert_eq!(finalized.expected_size, 1234567);
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn finalize_wrong_kind_and_double_finalize() {
        let (db, path) = temp_db("finalize");
        let id = "c".repeat(32);
        db.insert_multipart_session(&session(&id, "audio", "1000"))
            .unwrap();
        assert!(matches!(
            db.finalize_multipart_session(&id, "audio").unwrap_err(),
            AppError::Conflict(_)
        ));
        db.mark_multipart_complete(&id).unwrap();
        assert!(matches!(
            db.finalize_multipart_session(&id, "epub").unwrap_err(),
            AppError::Validation(_)
        ));
        db.finalize_multipart_session(&id, "audio").unwrap();
        assert!(matches!(
            db.finalize_multipart_session(&id, "audio").unwrap_err(),
            AppError::Conflict(_)
        ));
        assert!(matches!(
            db.finalize_multipart_session(&"d".repeat(32), "audio")
                .unwrap_err(),
            AppError::NotFound
        ));
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn abort_fail_and_missing() {
        let (db, path) = temp_db("abort");
        let id = "e".repeat(32);
        db.insert_multipart_session(&session(&id, "epub", "1000"))
            .unwrap();
        db.abort_multipart_session(&id).unwrap();
        assert_eq!(
            db.get_multipart_session(&id).unwrap().unwrap().status,
            "aborted"
        );
        assert!(matches!(
            db.abort_multipart_session(&id).unwrap_err(),
            AppError::Conflict(_)
        ));
        assert!(matches!(
            db.mark_multipart_uploading(&id).unwrap_err(),
            AppError::Conflict(_)
        ));
        assert!(matches!(
            db.abort_multipart_session(&"f".repeat(32)).unwrap_err(),
            AppError::NotFound
        ));
        let id2 = "1".repeat(32);
        db.insert_multipart_session(&session(&id2, "epub", "1000"))
            .unwrap();
        db.mark_multipart_failed(&id2).unwrap();
        assert_eq!(
            db.get_multipart_session(&id2).unwrap().unwrap().status,
            "failed"
        );
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn expired_sessions_listing_and_marking() {
        let (db, path) = temp_db("expired");
        let old = "2".repeat(32);
        let new_id = "3".repeat(32);
        let done = "4".repeat(32);
        db.insert_multipart_session(&session(&old, "epub", "1000"))
            .unwrap();
        db.insert_multipart_session(&session(&new_id, "epub", "5000"))
            .unwrap();
        db.insert_multipart_session(&session(&done, "epub", "1000"))
            .unwrap();
        db.mark_multipart_complete(&done).unwrap();
        let expired = db.expired_multipart_sessions(2000).unwrap();
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].id, old);
        db.mark_multipart_expired(&old).unwrap();
        assert_eq!(
            db.get_multipart_session(&old).unwrap().unwrap().status,
            "failed"
        );
        assert!(db.expired_multipart_sessions(2000).unwrap().is_empty());
        assert!(matches!(
            db.mark_multipart_expired(&done).unwrap_err(),
            AppError::Conflict(_)
        ));
        drop(db);
        let _ = std::fs::remove_file(path);
    }
}
