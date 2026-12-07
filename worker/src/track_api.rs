mod metadata_read;
mod metadata_update;

use serde::{Deserialize, Serialize};
use worker::{D1Type, Date, Request, Response, Result, RouteContext};

use crate::error::{bad_request, error_response, parse_id, parse_json};
use crate::multipart_api::AUDIO_OBJECT_KIND;
use crate::wasabi::{WasabiConfig, WasabiStorage};
use dantalian::application::error::AppError;
use dantalian::domain::media::{MAX_TRACK_POSITION, is_valid_track_position};
use dantalian::ports::object_storage::validate_object_key;

#[derive(Debug, Serialize, Deserialize)]
struct TrackRow {
    id: i64,
    book_id: Option<i64>,
    cd_id: Option<i64>,
    disc_number: i64,
    track_number: i64,
    title: String,
    duration: Option<String>,
    file_hash: Option<String>,
    file_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TrackRequest {
    disc_number: Option<i64>,
    track_number: Option<i64>,
    title: Option<String>,
    duration: Option<String>,
    swap_track_id: Option<i64>,
}

fn db_error(error: worker::Error) -> worker::Error {
    error
}

// Match the i32 numeric bindings below instead of silently clamping overflow.
fn track_position(value: Option<i64>, label: &str) -> std::result::Result<Option<i32>, AppError> {
    match value {
        None => Ok(None),
        Some(number) => {
            if !is_valid_track_position(number) {
                return Err(AppError::Validation(format!(
                    "{label} must be an integer between 1 and {MAX_TRACK_POSITION}"
                )));
            }
            Ok(Some(number as i32))
        }
    }
}

fn id_type(id: i64, label: &str) -> std::result::Result<D1Type<'static>, AppError> {
    let value = i32::try_from(id).map_err(|_| AppError::Validation(format!("invalid {label}")))?;
    if value <= 0 {
        return Err(AppError::Validation(format!("invalid {label}")));
    }
    Ok(D1Type::Integer(value))
}

async fn list_for(
    req: &Request,
    ctx: &RouteContext<()>,
    column: &str,
    param: &str,
) -> Result<Response> {
    let raw = match parse_id(ctx, param) {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let id = match id_type(raw, param) {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let sql = format!(
        "SELECT id, book_id, cd_id, disc_number, track_number, title, duration, file_hash, file_name FROM tracks WHERE {column} = ? ORDER BY disc_number, track_number, id"
    );
    let db = ctx.d1("DB")?;
    let db = crate::d1_read::read_db(req, &db)?;
    let rows = db
        .prepare(&sql)
        .bind_refs(&id)
        .map_err(db_error)?
        .all()
        .await
        .map_err(db_error)?
        .results::<TrackRow>()
        .map_err(db_error)?;
    Response::from_json(&rows)
}

pub async fn list_book(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    list_for(&req, &ctx, "book_id", "id").await
}
pub async fn list_cd(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    list_for(&req, &ctx, "cd_id", "id").await
}

pub async fn add_cd(mut req: Request, ctx: RouteContext<()>) -> Result<Response> {
    let raw = match parse_id(&ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let cd_id = match id_type(raw, "cd id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let body = match parse_json::<TrackRequest>(&mut req).await {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let title = body.title.unwrap_or_default().trim().to_string();
    let track_number = body.track_number.unwrap_or_default();
    if title.is_empty() || track_number <= 0 {
        return Ok(bad_request("title and positive track_number are required"));
    }
    let disc_number = body.disc_number.unwrap_or(1).max(1);
    let duration = body.duration.unwrap_or_default();
    let row = ctx.d1("DB")?.prepare("INSERT INTO tracks (cd_id, disc_number, track_number, title, duration) VALUES (?, ?, ?, ?, ?) RETURNING id, book_id, cd_id, disc_number, track_number, title, duration, file_hash, file_name")
        .bind_refs([
            &cd_id,
            &D1Type::Integer(i32::try_from(disc_number).unwrap_or(i32::MAX)),
            &D1Type::Integer(i32::try_from(track_number).unwrap_or(i32::MAX)),
            &D1Type::Text(&title),
            &D1Type::Text(&duration),
        ]).map_err(db_error)?.first::<TrackRow>(None).await.map_err(db_error)?;
    match row {
        Some(row) => Response::from_json(&row).map(|response| response.with_status(201)),
        None => error_response(AppError::Internal("track insert returned no row".into())),
    }
}

async fn update_for(
    mut req: Request,
    ctx: RouteContext<()>,
    parent_column: &str,
) -> Result<Response> {
    let parent_raw = match parse_id(&ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let track_raw = match parse_id(&ctx, "track_id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let parent_id = match id_type(parent_raw, "parent id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let track_id = match id_type(track_raw, "track id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let body = match parse_json::<TrackRequest>(&mut req).await {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let db = ctx.d1("DB")?;
    // The parent column keeps the ownership guard: a track of another book or
    // CD is reported as missing instead of being updated.
    let current = db
        .prepare(&format!(
            "SELECT track_number FROM tracks WHERE id = ? AND {parent_column} = ?"
        ))
        .bind_refs([&track_id, &parent_id])
        .map_err(db_error)?
        .first::<serde_json::Value>(None)
        .await
        .map_err(db_error)?;
    let Some(current) = current else {
        return error_response(AppError::NotFound);
    };
    // The positions are validated before anything is written so an invalid
    // number can never be clamped into a different position.
    let disc_number = match track_position(body.disc_number, "disc_number") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let track_number = match track_position(body.track_number, "track_number") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    if let Some(swap_raw) = body.swap_track_id {
        let swap_id = match id_type(swap_raw, "swap track id") {
            Ok(value) => value,
            Err(error) => return error_response(error),
        };
        let swap = db
            .prepare(&format!(
                "SELECT track_number FROM tracks WHERE id = ? AND {parent_column} = ?"
            ))
            .bind_refs([&swap_id, &parent_id])
            .map_err(db_error)?
            .first::<serde_json::Value>(None)
            .await
            .map_err(db_error)?;
        let Some(swap) = swap else {
            return error_response(AppError::NotFound);
        };
        let first_number = current
            .get("track_number")
            .and_then(|value| value.as_i64())
            .unwrap_or(1);
        let second_number = swap
            .get("track_number")
            .and_then(|value| value.as_i64())
            .unwrap_or(1);
        db.prepare("UPDATE tracks SET track_number = ? WHERE id = ?")
            .bind_refs([
                &D1Type::Integer(i32::try_from(second_number).unwrap_or(i32::MAX)),
                &track_id,
            ])
            .map_err(db_error)?
            .run()
            .await
            .map_err(db_error)?;
        db.prepare("UPDATE tracks SET track_number = ? WHERE id = ?")
            .bind_refs([
                &D1Type::Integer(i32::try_from(first_number).unwrap_or(i32::MAX)),
                &swap_id,
            ])
            .map_err(db_error)?
            .run()
            .await
            .map_err(db_error)?;
        return Ok(Response::empty()?.with_status(204));
    }
    if disc_number.is_none()
        && track_number.is_none()
        && body.title.is_none()
        && body.duration.is_none()
    {
        return Ok(bad_request("no track fields to update"));
    }
    // Only the supplied fields are written. COALESCE keeps the stored value
    // for everything the request left out, so a number-only update cannot
    // overwrite a title or duration that changed in the meantime.
    let values = [
        disc_number.map_or(D1Type::Null, D1Type::Integer),
        track_number.map_or(D1Type::Null, D1Type::Integer),
        body.title.as_deref().map_or(D1Type::Null, D1Type::Text),
        body.duration.as_deref().map_or(D1Type::Null, D1Type::Text),
        track_id,
        parent_id,
    ];
    db.prepare(&format!(
        "UPDATE tracks SET disc_number = COALESCE(?, disc_number),
                           track_number = COALESCE(?, track_number),
                           title = COALESCE(?, title),
                           duration = COALESCE(?, duration)
         WHERE id = ? AND {parent_column} = ?"
    ))
    .bind_refs(values.iter())
    .map_err(db_error)?
    .run()
    .await
    .map_err(db_error)?;
    Ok(Response::empty()?.with_status(204))
}

pub async fn update_book(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    update_for(req, ctx, "book_id").await
}

pub async fn update_cd(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    update_for(req, ctx, "cd_id").await
}

async fn delete_for(ctx: &RouteContext<()>, parent_column: &str) -> Result<Response> {
    let parent_raw = match parse_id(ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let track_raw = match parse_id(ctx, "track_id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let parent_id = match id_type(parent_raw, "parent id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let track_id = match id_type(track_raw, "track id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let result = ctx
        .d1("DB")?
        .prepare(&format!(
            "DELETE FROM tracks WHERE id = ? AND {parent_column} = ?"
        ))
        .bind_refs([&track_id, &parent_id])
        .map_err(db_error)?
        .run()
        .await
        .map_err(db_error)?;
    if result
        .meta()
        .map_err(db_error)?
        .and_then(|meta| meta.changes)
        .unwrap_or_default()
        == 0
    {
        return error_response(AppError::NotFound);
    }
    Ok(Response::empty()?.with_status(204))
}

pub async fn delete_book(_req: Request, ctx: RouteContext<()>) -> Result<Response> {
    delete_for(&ctx, "book_id").await
}

pub async fn delete_cd(_req: Request, ctx: RouteContext<()>) -> Result<Response> {
    delete_for(&ctx, "cd_id").await
}

fn text_value<'a>(body: &'a serde_json::Value, key: &str) -> D1Type<'a> {
    body.get(key)
        .and_then(|value| value.as_str())
        .map(D1Type::Text)
        .unwrap_or(D1Type::Null)
}
fn int_value(body: &serde_json::Value, key: &str) -> D1Type<'static> {
    body.get(key)
        .and_then(|value| value.as_i64())
        .and_then(|value| i32::try_from(value).ok())
        .map(D1Type::Integer)
        .unwrap_or(D1Type::Null)
}
fn real_value(body: &serde_json::Value, key: &str) -> D1Type<'static> {
    body.get(key)
        .and_then(|value| value.as_f64())
        .map(D1Type::Real)
        .unwrap_or(D1Type::Null)
}
const MAX_CUSTOM_METADATA_BYTES: usize = 256 * 1024;

fn custom_metadata_value(body: &serde_json::Value) -> Result<String, AppError> {
    let mut custom = serde_json::Map::new();
    for key in [
        "duration_seconds",
        "sample_rate",
        "channels",
        "bitrate_kbps",
        "tags",
    ] {
        if let Some(value) = body.get(key) {
            custom.insert(key.to_string(), value.clone());
        }
    }
    let serialized = serde_json::to_string(&serde_json::Value::Object(custom))
        .map_err(|error| AppError::Validation(format!("invalid custom metadata: {error}")))?;
    if serialized.len() > MAX_CUSTOM_METADATA_BYTES {
        return Err(AppError::Validation(
            "custom audio metadata is too large".to_string(),
        ));
    }
    Ok(serialized)
}
fn merge_custom_metadata(value: &mut serde_json::Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    let custom_json = object
        .remove("custom_json")
        .and_then(|value| value.as_str().map(str::to_owned));
    let Some(custom_json) = custom_json else {
        return;
    };
    let Ok(serde_json::Value::Object(custom)) =
        serde_json::from_str::<serde_json::Value>(&custom_json)
    else {
        return;
    };
    for (key, value) in custom {
        object.entry(key).or_insert(value);
    }
}

pub async fn get_book_metadata(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    metadata_read::get(&req, &ctx, "book_id").await
}

pub async fn get_cd_track_metadata(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    metadata_read::get(&req, &ctx, "cd_id").await
}

pub async fn put_book_metadata(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    metadata_update::put(req, ctx, "book_id").await
}

pub async fn put_cd_track_metadata(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    metadata_update::put(req, ctx, "cd_id").await
}

pub async fn get_cd_metadata(_req: Request, ctx: RouteContext<()>) -> Result<Response> {
    let raw = match parse_id(&ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let cd_id = match id_type(raw, "cd id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let row = ctx
        .d1("DB")?
        .prepare("SELECT * FROM cd_metadata WHERE cd_id = ?")
        .bind_refs(&cd_id)
        .map_err(db_error)?
        .first::<serde_json::Value>(None)
        .await
        .map_err(db_error)?;
    Response::from_json(&row.unwrap_or_else(|| serde_json::json!({"cd_id": raw})))
}
pub async fn put_cd_metadata(mut req: Request, ctx: RouteContext<()>) -> Result<Response> {
    let raw = match parse_id(&ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let cd_id = match id_type(raw, "cd id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let body = match req.json::<serde_json::Value>().await {
        Ok(value) => value,
        Err(error) => return Ok(bad_request(format!("invalid JSON: {error}"))),
    };
    let db = ctx.d1("DB")?;
    if db
        .prepare("SELECT id FROM cds WHERE id = ?")
        .bind_refs(&cd_id)
        .map_err(db_error)?
        .first::<serde_json::Value>(None)
        .await
        .map_err(db_error)?
        .is_none()
    {
        return error_response(AppError::NotFound);
    }
    let mut assignments = Vec::new();
    let mut values = Vec::with_capacity(5);
    values.push(cd_id);
    for key in ["year", "genre", "composer", "isrc"] {
        let value = body.get(key);
        // ネイティブと同じ replace 意味論: リクエストに無いキーも NULL で上書きする。
        // patch 意味論だと、空欄を送信しないモーダルからは値を消去できない。
        assignments.push(format!("{key} = excluded.{key}"));
        let parsed = match key {
            "year" => value
                .and_then(|value| {
                    if value.is_null() {
                        Some(D1Type::Null)
                    } else {
                        value
                            .as_i64()
                            .and_then(|value| i32::try_from(value).ok())
                            .map(D1Type::Integer)
                    }
                })
                .unwrap_or(D1Type::Null),
            _ => value
                .and_then(|value| {
                    if value.is_null() {
                        Some(D1Type::Null)
                    } else {
                        value.as_str().map(D1Type::Text)
                    }
                })
                .unwrap_or(D1Type::Null),
        };
        values.push(parsed);
    }
    let sql = format!(
        "INSERT INTO cd_metadata (cd_id,year,genre,composer,isrc)
         VALUES (?,?,?,?,?)
         ON CONFLICT(cd_id) DO UPDATE SET {}, updated_at=CURRENT_TIMESTAMP",
        assignments.join(", ")
    );
    db.prepare(&sql)
        .bind_refs(values.iter())
        .map_err(db_error)?
        .run()
        .await
        .map_err(db_error)?;
    Ok(Response::empty()?.with_status(204))
}

pub async fn album_tags(_req: Request, ctx: RouteContext<()>) -> Result<Response> {
    let raw = match parse_id(&ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let cd_id = match id_type(raw, "cd id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let rows = ctx
        .d1("DB")?
        .prepare("SELECT tm.album, tm.album_artist, tm.artist, tm.publisher, tm.label, tm.year, tm.genre, tm.composer, tm.lyrics FROM track_metadata tm JOIN tracks t ON t.id = tm.track_id WHERE t.cd_id = ? ORDER BY t.disc_number, t.track_number")
        .bind_refs([&cd_id])
        .map_err(db_error)?
        .all()
        .await
        .map_err(db_error)?
        .results::<AlbumTagRow>()
        .map_err(db_error)?;
    // ネイティブと同じ規則: フィールドごとに disc/track 順で最初の非空値を採用する。
    let mut consensus = AlbumTagConsensus::default();
    for row in rows {
        let pick = |current: &mut Option<String>, value: Option<String>| {
            if current.is_none() {
                *current = value.filter(|text| !text.trim().is_empty());
            }
        };
        pick(&mut consensus.album, row.album);
        pick(&mut consensus.album_artist, row.album_artist);
        pick(&mut consensus.artist, row.artist);
        pick(&mut consensus.publisher, row.publisher);
        pick(&mut consensus.label, row.label);
        if consensus.year.is_none() {
            consensus.year = row.year;
        }
        pick(&mut consensus.genre, row.genre);
        pick(&mut consensus.composer, row.composer);
        pick(&mut consensus.lyrics, row.lyrics);
    }
    Response::from_json(&consensus)
}

#[derive(Debug, Deserialize)]
struct AlbumTagRow {
    album: Option<String>,
    album_artist: Option<String>,
    artist: Option<String>,
    publisher: Option<String>,
    label: Option<String>,
    year: Option<i64>,
    genre: Option<String>,
    composer: Option<String>,
    lyrics: Option<String>,
}

#[derive(Debug, Default, Serialize)]
struct AlbumTagConsensus {
    album: Option<String>,
    album_artist: Option<String>,
    artist: Option<String>,
    publisher: Option<String>,
    label: Option<String>,
    year: Option<i64>,
    genre: Option<String>,
    composer: Option<String>,
    lyrics: Option<String>,
}

pub async fn search(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    let query = req.url()?.query_pairs().into_owned().collect::<Vec<_>>();
    let find = |key: &str| {
        query
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.clone())
    };
    let artist = find("artist").filter(|value| !value.is_empty());
    let album = find("album").filter(|value| !value.is_empty());
    let year = find("year").and_then(|value| value.parse::<i64>().ok());
    let limit = find("limit")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(100)
        .clamp(1, 1000);

    // ネイティブ (src/db/track_metadata_search.rs) と同じ検索規則。
    // native の cd_metadata.artist カラムは書き込み経路がなく常に NULL のため、
    // D1 スキーマに存在しないそこへの参照は外しても結果は変わらない。
    let mut sql = String::from(
        "SELECT t.id AS track_id, t.cd_id, t.book_id, t.title,
                COALESCE(tm.artist, cds.artist)               AS artist,
                COALESCE(tm.album,  cds.title)                AS album,
                COALESCE(tm.year,   cdm.year)                 AS year,
                COALESCE(tm.track_number, t.track_number)     AS track_number,
                COALESCE(tm.disc_number,  t.disc_number)      AS disc_number
         FROM tracks t
         LEFT JOIN track_metadata tm ON tm.track_id = t.id
         LEFT JOIN cd_metadata cdm    ON cdm.cd_id   = t.cd_id
         LEFT JOIN cds                ON cds.id      = t.cd_id
         WHERE 1=1",
    );
    // LIKE パターンは所有文字列として保持し、D1Type::Text の参照元にする。
    let mut patterns: Vec<String> = Vec::new();
    if let Some(artist) = &artist {
        sql.push_str(" AND (tm.artist LIKE ? OR cds.artist LIKE ?)");
        for _ in 0..2 {
            patterns.push(format!("%{artist}%"));
        }
    }
    if let Some(album) = &album {
        sql.push_str(" AND (tm.album LIKE ? OR cds.title LIKE ?)");
        for _ in 0..2 {
            patterns.push(format!("%{album}%"));
        }
    }
    if year.is_some() {
        sql.push_str(" AND (tm.year = ? OR cdm.year = ?)");
    }
    sql.push_str(" ORDER BY year DESC, t.title LIMIT ?");

    let mut values: Vec<D1Type> = Vec::new();
    for pattern in &patterns {
        values.push(D1Type::Text(pattern.as_str()));
    }
    if let Some(year) = year {
        values.push(D1Type::Integer(year as i32));
        values.push(D1Type::Integer(year as i32));
    }
    values.push(D1Type::Integer(limit as i32));

    let db = ctx.d1("DB")?;
    let db = crate::d1_read::read_db(&req, &db)?;
    let rows = db
        .prepare(&sql)
        .bind_refs(values.iter())
        .map_err(db_error)?
        .all()
        .await
        .map_err(db_error)?
        .results::<MetadataSearchRow>()
        .map_err(db_error)?;
    Response::from_json(&rows)
}

#[derive(Debug, Serialize, Deserialize)]
struct MetadataSearchRow {
    track_id: i64,
    cd_id: Option<i64>,
    book_id: Option<i64>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    year: Option<i64>,
    track_number: Option<i64>,
    disc_number: Option<i64>,
}

/// Request body for the presigned audio finalize step. The browser uploads the
/// object parts straight to Wasabi, then hands the completed multipart session
/// back so the track row and the derived audio jobs can be created.
#[derive(Debug, Deserialize)]
pub struct TrackAudioFinalizeRequest {
    pub session_id: String,
    /// Original client file name, recorded in `object_uploads` for later sync.
    #[serde(default)]
    pub name: Option<String>,
}

/// Object key and session details of a completed presigned multipart upload.
struct CompletedAudioUpload {
    object_key: String,
    file_hash: String,
    extension: String,
    object_kind: String,
    content_type: String,
    expected_size: i64,
    original_name: Option<String>,
}

/// Binds a completed presigned multipart audio object to a track.
///
/// The Worker never sees the audio bytes on this path: it verifies the session
/// metadata and the object size in Wasabi, records the object, updates the
/// track, and queues the data-saver jobs.
pub async fn finalize_cd_audio(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    finalize_track_audio(req, ctx, "cd_id").await
}

pub async fn finalize_book_audio(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    finalize_track_audio(req, ctx, "book_id").await
}

async fn finalize_track_audio(
    mut req: Request,
    ctx: RouteContext<()>,
    parent_column: &str,
) -> Result<Response> {
    let raw_parent = match parse_id(&ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let raw_track = match parse_id(&ctx, "track_id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let parent = match id_type(raw_parent, "parent id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let track = match id_type(raw_track, "track id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let body = match parse_json::<TrackAudioFinalizeRequest>(&mut req).await {
        Ok(body) => body,
        Err(response) => return Ok(response),
    };
    if !valid_session_id(&body.session_id) {
        return Ok(bad_request("invalid multipart session id"));
    }
    let db = ctx.d1("DB")?;
    let sql = format!("SELECT id FROM tracks WHERE id = ? AND {parent_column} = ?");
    if db
        .prepare(&sql)
        .bind_refs([&track, &parent])
        .map_err(db_error)?
        .first::<serde_json::Value>(None)
        .await
        .map_err(db_error)?
        .is_none()
    {
        return error_response(AppError::NotFound);
    }
    let session = match load_completed_audio_session(&ctx, &body.session_id, body.name).await {
        Ok(session) => session,
        Err(error) => return error_response(error),
    };
    let config = match WasabiConfig::from_env(&ctx.env).await {
        Ok(config) => config,
        Err(error) => return error_response(AppError::Storage(error.to_string())),
    };
    let storage = WasabiStorage::new(config);
    let stored = match storage.head_object(&session.object_key).await {
        Ok(metadata) => metadata.content_length,
        Err(error) => return error_response(error),
    };
    if stored != Some(u64::try_from(session.expected_size).unwrap_or(u64::MAX)) {
        return error_response(AppError::Conflict(
            "uploaded audio object size does not match the multipart session".to_string(),
        ));
    }
    let fallback_name;
    let file_name = match session.original_name.as_deref() {
        Some(name) => name,
        None => {
            fallback_name = format!("{}.{}", session.file_hash, session.extension);
            &fallback_name
        }
    };
    let created_at = Date::now().as_millis().to_string();
    // Claim the session before touching the media rows: only the first finalize
    // can move complete -> finalized, so one object cannot be attached twice.
    let claimed = db
        .prepare("UPDATE multipart_uploads SET status = 'finalized' WHERE id = ? AND status = 'complete'")
        .bind_refs(&D1Type::Text(&body.session_id))
        .map_err(db_error)?
        .run()
        .await
        .map_err(db_error)?;
    if claimed
        .meta()
        .map_err(db_error)?
        .and_then(|meta| meta.changes)
        .unwrap_or_default()
        == 0
    {
        return error_response(AppError::Conflict(
            "multipart session has already been attached to a track".to_string(),
        ));
    }
    // `tracks` has no updated_at column; the media tables keep only the values.
    db.prepare("UPDATE tracks SET file_hash = ?, file_name = ? WHERE id = ?")
        .bind_refs([
            &D1Type::Text(&session.file_hash),
            &D1Type::Text(&file_name),
            &track,
        ])
        .map_err(db_error)?
        .run()
        .await
        .map_err(db_error)?;
    db.prepare(
        "INSERT OR REPLACE INTO object_uploads
         (object_key, object_kind, entity_id, content_type, extension, expected_size, original_name, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'complete', ?)",
    )
    .bind_refs([
        &D1Type::Text(&session.object_key),
        &D1Type::Text(AUDIO_OBJECT_KIND),
        &track,
        &D1Type::Text(&session.content_type),
        &D1Type::Text(&session.extension),
        &D1Type::Integer(i32::try_from(session.expected_size).unwrap_or(i32::MAX)),
        &session
            .original_name
            .as_deref()
            .map(D1Type::Text)
            .unwrap_or(D1Type::Null),
        &D1Type::Text(&created_at),
    ])
    .map_err(db_error)?
    .run()
    .await
    .map_err(db_error)?;
    // Data-saver encoding runs in the external processor against the object
    // that now exists in Wasabi, so the request path stays small.
    if let Err(error) = crate::audio_job_api::enqueue_data_saver_job_for_source(
        &ctx.env,
        &session.file_hash,
        &session.extension,
    )
    .await
    {
        worker::console_error!("data saver job scheduling deferred after finalize: {error}");
    }
    Response::from_json(&serde_json::json!({
        "file_hash": session.file_hash,
        "file_name": file_name,
        "object_key": session.object_key,
        "object_kind": session.object_kind,
        "size": session.expected_size,
    }))
}

/// Loads a multipart session that has already been completed against Wasabi and
/// proves it is an audio object of the canonical `audio/<hash>.<extension>`
/// shape, so the track row can be derived from the session alone.
async fn load_completed_audio_session(
    ctx: &RouteContext<()>,
    session_id: &str,
    original_name: Option<String>,
) -> std::result::Result<CompletedAudioUpload, AppError> {
    let db = ctx
        .d1("DB")
        .map_err(|error| AppError::Database(error.to_string()))?;
    let row = db
        .prepare(
            "SELECT object_key, object_kind, expected_size, content_type, status
             FROM multipart_uploads WHERE id = ?",
        )
        .bind_refs(&D1Type::Text(session_id))
        .map_err(|error| AppError::Database(error.to_string()))?
        .first::<serde_json::Value>(None)
        .await
        .map_err(|error| AppError::Database(error.to_string()))?;
    let Some(row) = row else {
        return Err(AppError::NotFound);
    };
    if row.get("status").and_then(|value| value.as_str()) != Some("complete") {
        return Err(AppError::Conflict(
            "multipart session is not complete".to_string(),
        ));
    }
    if row.get("object_kind").and_then(|value| value.as_str()) != Some(AUDIO_OBJECT_KIND) {
        return Err(AppError::Validation(
            "multipart session is not an audio upload".to_string(),
        ));
    }
    let object_key = row
        .get("object_key")
        .and_then(|value| value.as_str())
        .ok_or_else(|| AppError::Database("multipart session has no object key".to_string()))?
        .to_string();
    let content_type = row
        .get("content_type")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::Database("multipart session has no content type".to_string()))?
        .to_string();
    let expected_size = row
        .get("expected_size")
        .and_then(|value| value.as_str())
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| AppError::Database("multipart session has no size".to_string()))?;
    let (file_hash, extension) = audio_key_parts(&object_key)?;
    Ok(CompletedAudioUpload {
        object_key,
        file_hash,
        extension,
        object_kind: AUDIO_OBJECT_KIND.to_string(),
        content_type,
        expected_size,
        original_name: original_name
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty() && name.len() <= 512),
    })
}

/// `audio/<hash>.<extension>` (optionally behind a deployment prefix) is the
/// only key shape a track can reference, so anything else is rejected before it
/// can be written into the media tables.
fn audio_key_parts(object_key: &str) -> std::result::Result<(String, String), AppError> {
    validate_object_key(object_key)?;
    let components = object_key.split('/').collect::<Vec<_>>();
    // `<prefix>/audio/<name>` with an optional deployment prefix; encoded
    // variants live under `audio/encoded/...` and are never track sources.
    if components.len() < 2
        || components[components.len() - 2] != "audio"
        || components.contains(&"encoded")
    {
        return Err(AppError::Validation(
            "audio objects must live under the audio/ prefix".to_string(),
        ));
    }
    let name = components[components.len() - 1];
    let (file_hash, extension) = name
        .rsplit_once('.')
        .ok_or_else(|| AppError::Validation("invalid audio object name".to_string()))?;
    if file_hash.is_empty()
        || !file_hash
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(AppError::Validation(
            "invalid audio object name".to_string(),
        ));
    }
    // Reuses the audio job extension contract so the finalize step and the
    // data-saver enqueue agree on the accepted extensions.
    let extension = crate::audio_job_api::normalize_extension(extension)
        .ok_or_else(|| AppError::Validation("invalid audio extension".to_string()))?;
    Ok((file_hash.to_string(), extension))
}

fn valid_session_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::{audio_key_parts, custom_metadata_value, merge_custom_metadata, valid_session_id};
    use serde_json::json;

    #[test]
    fn audio_key_parts_accepts_only_canonical_audio_objects() {
        assert_eq!(
            audio_key_parts("audio/abc123.flac").expect("canonical key"),
            ("abc123".to_string(), "flac".to_string())
        );
        assert_eq!(
            audio_key_parts("dantalian/production/audio/abc123.MP3").expect("prefixed key"),
            ("abc123".to_string(), "mp3".to_string())
        );
        assert!(audio_key_parts("epubs/abc123.epub").is_err());
        assert!(audio_key_parts("audio/encoded/opus/abc123.opus").is_err());
        assert!(audio_key_parts("audio/abc123").is_err());
        assert!(audio_key_parts("audio/../secret.flac").is_err());
        assert!(audio_key_parts("audio/abc123.toolongextension").is_err());
        assert!(valid_session_id("0123456789abcdef0123456789abcdef"));
        assert!(!valid_session_id("0123"));
        assert!(!valid_session_id("0123456789abcdef0123456789abcdeZ"));
    }

    #[test]
    fn custom_metadata_round_trips_technical_fields() {
        let body = json!({
            "title": "Track",
            "duration_seconds": 856.96,
            "sample_rate": 44_100,
            "channels": 2,
            "bitrate_kbps": 699,
            "tags": {"tracknumber": "02"}
        });
        let custom = custom_metadata_value(&body).expect("custom metadata");
        let mut stored = json!({"custom_json": custom});
        merge_custom_metadata(&mut stored);
        assert_eq!(stored["duration_seconds"], 856.96);
        assert!(stored.get("custom_json").is_none());
        assert_eq!(stored["sample_rate"], 44_100);
        assert_eq!(stored["channels"], 2);
        assert_eq!(stored["bitrate_kbps"], 699);
        assert_eq!(stored["tags"]["tracknumber"], "02");
    }

    #[test]
    fn custom_metadata_rejects_oversized_tags() {
        let body = json!({"tags": {"large": "x".repeat(256 * 1024)}});
        assert!(custom_metadata_value(&body).is_err());
    }
}
