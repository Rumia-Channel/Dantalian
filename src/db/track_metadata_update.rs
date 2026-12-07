use super::Db;
use crate::application::error::AppError;
use rusqlite::{ErrorCode, params, types::Value};

#[derive(PartialEq, Eq)]
enum FieldKind {
    Text,
    Integer,
    Real,
}

fn map_error(error: rusqlite::Error) -> AppError {
    if error.sqlite_error_code() == Some(ErrorCode::ConstraintViolation) {
        AppError::Validation(error.to_string())
    } else {
        AppError::Database(error.to_string())
    }
}

impl Db {
    pub fn patch_track_metadata(
        &self,
        track_id: i64,
        mut body: serde_json::Value,
    ) -> Result<(), AppError> {
        let object = body
            .as_object_mut()
            .ok_or_else(|| AppError::Validation("Expected a JSON object".into()))?;
        let artists = object
            .remove("artists")
            .map(serde_json::from_value::<Vec<i64>>)
            .transpose()
            .map_err(|error| AppError::Validation(format!("Invalid artists: {error}")))?;
        if artists
            .as_ref()
            .is_some_and(|ids| ids.iter().any(|id| *id <= 0))
        {
            return Err(AppError::Validation("Artist ids must be positive".into()));
        }
        let mut fields = Vec::with_capacity(object.len().min(24) + 1);
        fields.push(("track_id", Value::Integer(track_id)));
        use FieldKind::{Integer, Real, Text};
        for (column, kind) in [
            ("title", Text),
            ("artist", Text),
            ("album", Text),
            ("album_artist", Text),
            ("track_number", Integer),
            ("track_total", Integer),
            ("disc_number", Integer),
            ("disc_total", Integer),
            ("year", Integer),
            ("genre", Text),
            ("composer", Text),
            ("publisher", Text),
            ("label", Text),
            ("encoder", Text),
            ("comment", Text),
            ("lyrics", Text),
            ("replay_gain_track_gain_db", Real),
            ("replay_gain_track_peak", Real),
            ("replay_gain_album_gain_db", Real),
            ("replay_gain_album_peak", Real),
            ("file_type", Text),
            ("raw_size_bytes", Integer),
        ] {
            let Some(value) = object.remove(column) else {
                continue;
            };
            let value = match value {
                serde_json::Value::Null => Value::Null,
                serde_json::Value::String(text) if kind == Text => Value::Text(text),
                serde_json::Value::Number(number) if kind == Integer && number.is_i64() => {
                    Value::Integer(number.as_i64().unwrap())
                }
                serde_json::Value::Number(number) if kind == Real => {
                    Value::Real(number.as_f64().unwrap())
                }
                _ => return Err(AppError::Validation(format!("Invalid {column}"))),
            };
            fields.push((column, value));
        }
        // ブラウザスキャン由来の拡張メタデータは custom_json へマージ保持する
        // (worker と同じキーset・同じ 256KiB 上限)。
        let mut custom = serde_json::Map::new();
        for key in [
            "duration_seconds",
            "sample_rate",
            "channels",
            "bitrate_kbps",
            "tags",
        ] {
            if let Some(value) = object.remove(key) {
                custom.insert(key.to_string(), value);
            }
        }
        if !custom.is_empty() {
            let serialized =
                serde_json::to_string(&serde_json::Value::Object(custom)).map_err(|error| {
                    AppError::Validation(format!("invalid custom metadata: {error}"))
                })?;
            if serialized.len() > 256 * 1024 {
                return Err(AppError::Validation(
                    "custom audio metadata is too large".to_string(),
                ));
            }
            fields.push(("custom_json", Value::Text(serialized)));
        }

        let mut conn = self.0.lock();
        let tx = conn.transaction().map_err(map_error)?;
        if fields.len() > 1 {
            let mut sql = String::with_capacity(2048);
            sql.push_str("INSERT INTO track_metadata(");
            for (index, (column, _)) in fields.iter().enumerate() {
                if index > 0 {
                    sql.push(',');
                }
                sql.push_str(column);
            }
            sql.push_str(") VALUES(");
            for index in 0..fields.len() {
                if index > 0 {
                    sql.push(',');
                }
                sql.push('?');
            }
            sql.push_str(") ON CONFLICT(track_id) DO UPDATE SET ");
            for (column, _) in fields.iter().skip(1) {
                if *column == "custom_json" {
                    // 拡張メタデータは既存値へマージする (null で個別キーを削除)。
                    sql.push_str("custom_json=json_patch(COALESCE(track_metadata.custom_json,'{}'),excluded.custom_json),");
                } else {
                    sql.push_str(column);
                    sql.push_str("=excluded.");
                    sql.push_str(column);
                    sql.push(',');
                }
            }
            sql.push_str("updated_at=CURRENT_TIMESTAMP");
            tx.execute(
                &sql,
                rusqlite::params_from_iter(fields.iter().map(|(_, value)| value)),
            )
            .map_err(map_error)?;
        } else if artists.is_some() {
            tx.execute(
                "INSERT INTO track_metadata(track_id) VALUES (?1) ON CONFLICT(track_id) DO NOTHING",
                params![track_id],
            )
            .map_err(map_error)?;
        }
        if let Some(artists) = artists {
            tx.execute(
                "DELETE FROM track_authors WHERE track_id=?1",
                params![track_id],
            )
            .map_err(map_error)?;
            let mut insert = tx
                .prepare(
                    "INSERT INTO track_authors(track_id,author_id,sort_order) VALUES (?1,?2,?3)",
                )
                .map_err(map_error)?;
            for (index, author_id) in artists.into_iter().enumerate() {
                insert
                    .execute(params![track_id, author_id, index as i64])
                    .map_err(map_error)?;
            }
        }
        tx.commit().map_err(map_error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db_models::{NewBook, NewTrack};

    fn book_track(db: &Db) -> i64 {
        let book = db
            .insert_book(&NewBook {
                title: "custom metadata test".to_string(),
                ..NewBook::default()
            })
            .expect("book");
        db.insert_track(
            book.id,
            &NewTrack {
                disc_number: None,
                track_number: 1,
                title: "track".to_string(),
                duration: None,
            },
        )
        .expect("track")
        .id
    }

    #[test]
    fn custom_metadata_roundtrips_and_merges() {
        let db = Db::new(":memory:").expect("database");
        let track_id = book_track(&db);

        db.patch_track_metadata(
            track_id,
            serde_json::json!({
                "title": "Tagged title",
                "duration_seconds": 123.5,
                "sample_rate": 48000,
                "channels": 2,
                "tags": {"REVIEW_NOTE": "note"},
            }),
        )
        .expect("patch");

        let resp = db
            .get_track_metadata_with_cd_inheritance(track_id)
            .expect("read")
            .expect("metadata");
        assert_eq!(resp.title.as_deref(), Some("Tagged title"));
        assert_eq!(
            resp.custom.get("duration_seconds").cloned(),
            Some(serde_json::json!(123.5))
        );
        assert_eq!(
            resp.custom.get("sample_rate").cloned(),
            Some(serde_json::json!(48000))
        );
        assert_eq!(
            resp.custom.get("channels").cloned(),
            Some(serde_json::json!(2))
        );
        assert_eq!(
            resp.custom.get("tags").cloned(),
            Some(serde_json::json!({"REVIEW_NOTE": "note"}))
        );

        // 追加分は既存値へマージし、null はそのキーだけを削除する。
        db.patch_track_metadata(
            track_id,
            serde_json::json!({
                "bitrate_kbps": 128,
                "sample_rate": null,
            }),
        )
        .expect("merge patch");

        let resp = db
            .get_track_metadata_with_cd_inheritance(track_id)
            .expect("read")
            .expect("metadata");
        assert_eq!(
            resp.custom.get("bitrate_kbps").cloned(),
            Some(serde_json::json!(128))
        );
        assert!(!resp.custom.contains_key("sample_rate"));
        assert_eq!(
            resp.custom.get("channels").cloned(),
            Some(serde_json::json!(2))
        );
    }

    #[test]
    fn custom_metadata_serializes_flat() {
        let db = Db::new(":memory:").expect("database");
        let track_id = book_track(&db);
        db.patch_track_metadata(track_id, serde_json::json!({"duration_seconds": 42.0}))
            .expect("patch");
        let resp = db
            .get_track_metadata_with_cd_inheritance(track_id)
            .expect("read")
            .expect("metadata");
        let json = serde_json::to_value(&resp).expect("serialize");
        // worker と同じく、拡張キーはネストではなくトップレベルに平坦化される。
        assert_eq!(
            json.get("duration_seconds").cloned(),
            Some(serde_json::json!(42.0))
        );
        assert!(json.get("custom").is_none());
    }
}
