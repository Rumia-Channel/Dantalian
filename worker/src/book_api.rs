mod update;
pub use update::{set_series, update};

use serde::{Deserialize, Serialize};
use worker::{D1Type, Request, Response, Result, RouteContext};

use crate::{
    amazon_api,
    d1_read::{self, ReadDb},
    error::{bad_request, error_response, parse_id, parse_json},
    external_api,
};
use dantalian::application::error::AppError;

const BOOK_COLUMNS: &str = "id,isbn,isdn,jan,dlsite_id,title,publisher,publish_date,cover_url,description,series_id,series_number,media_type,title_transcription,series_title,series_title_transcription,alternative,alternative_transcription,volume,volume_transcription,price,extent,jpno,ndl_url,isdn_region,isdn_class,isdn_type,isdn_rating_gender,isdn_rating_age,isdn_genre_code,isdn_genre_name,isdn_genre_user,isdn_c_code,isdn_author,isdn_shape,isdn_contents,isdn_barcode2,isdn_sample_image_url,isdn_useroption,isdn_external_links,catalog_number,artist,label,disc_count,reading_status,storage_location_id,label_id,created_at,updated_at";

#[derive(Debug, Serialize, Deserialize)]
struct BookRow {
    id: i64,
    isbn: Option<String>,
    isdn: Option<String>,
    dlsite_id: Option<String>,
    jan: Option<String>,
    title: String,
    publisher: Option<String>,
    publish_date: Option<String>,
    cover_url: Option<String>,
    description: Option<String>,
    series_id: Option<i64>,
    series_number: Option<i64>,
    media_type: Option<String>,
    title_transcription: Option<String>,
    series_title: Option<String>,
    series_title_transcription: Option<String>,
    alternative: Option<String>,
    alternative_transcription: Option<String>,
    volume: Option<String>,
    volume_transcription: Option<String>,
    price: Option<String>,
    extent: Option<String>,
    jpno: Option<String>,
    ndl_url: Option<String>,
    isdn_region: Option<String>,
    isdn_class: Option<String>,
    isdn_type: Option<String>,
    isdn_rating_gender: Option<String>,
    isdn_rating_age: Option<String>,
    isdn_genre_code: Option<String>,
    isdn_genre_name: Option<String>,
    isdn_genre_user: Option<String>,
    isdn_c_code: Option<String>,
    isdn_author: Option<String>,
    isdn_shape: Option<String>,
    isdn_contents: Option<String>,
    isdn_barcode2: Option<String>,
    isdn_sample_image_url: Option<String>,
    isdn_useroption: Option<String>,
    isdn_external_links: Option<String>,
    catalog_number: Option<String>,
    artist: Option<String>,
    label: Option<String>,
    disc_count: Option<i64>,
    reading_status: Option<String>,
    storage_location_id: Option<i64>,
    label_id: Option<i64>,
    created_at: Option<String>,
    updated_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AuthorOrder {
    sort_order: Option<i64>,
}
#[derive(Debug, Serialize, Deserialize)]
struct BookSummaryRow {
    id: i64,
    isbn: Option<String>,
    isdn: Option<String>,
    dlsite_id: Option<String>,
    jan: Option<String>,
    title: String,
    publisher: Option<String>,
    publish_date: Option<String>,
    cover_url: Option<String>,
    description: Option<String>,
    series_id: Option<i64>,
    series_number: Option<i64>,
    media_type: Option<String>,
    copies_count: i64,
    lent_count: i64,
    #[serde(skip_deserializing)]
    primary_author_name: Option<String>,
    #[serde(default, skip_serializing)]
    authors_json: Option<String>,
    #[serde(default, skip_serializing)]
    files_json: Option<String>,
}

#[derive(Debug, Serialize)]
struct BooksPage {
    items: Vec<serde_json::Value>,
    next_cursor: Option<String>,
}

const BOOK_CURSOR_MASK: i64 = 0x5A17_C0DE;

fn db_error(error: worker::Error) -> worker::Error {
    error
}
fn id_type(id: i64, label: &str) -> std::result::Result<D1Type<'static>, AppError> {
    let value = i32::try_from(id).map_err(|_| AppError::Validation(format!("invalid {label}")))?;
    if value <= 0 {
        return Err(AppError::Validation(format!("invalid {label}")));
    }
    Ok(D1Type::Integer(value))
}

async fn load(db: &ReadDb<'_>, raw: i64) -> Result<Option<BookRow>> {
    let id = id_type(raw, "book id").map_err(|error| worker::Error::from(error.to_string()))?;
    db.prepare(format!("SELECT {BOOK_COLUMNS} FROM books WHERE id = ?"))
        .bind_refs(&id)
        .map_err(db_error)?
        .first::<BookRow>(None)
        .await
        .map_err(db_error)
}
async fn output(db: &ReadDb<'_>, book: BookRow) -> Result<serde_json::Value> {
    let id = id_type(book.id, "book id").map_err(|error| worker::Error::from(error.to_string()))?;
    // Authors and copy counts are independent aggregates: fetch both in one
    // round trip instead of three sequential D1 queries.
    let row = db
        .prepare(
            "SELECT
                (SELECT json_group_array(json_object(
                            'id', id, 'book_id', book_id, 'file_hash', file_hash,
                            'file_name', file_name, 'created_at', created_at))
                 FROM (SELECT * FROM book_files WHERE book_id = ?1 ORDER BY id)) AS files_json,
                (SELECT json_group_array(json_object(
                            'id', a.id, 'ndl_id', a.ndl_id, 'name', a.name,
                            'transcription', a.transcription,
                            'sort_order', a.sort_order))
                 FROM (SELECT a.id,a.ndl_id,a.name,a.transcription,ba.sort_order
                       FROM authors a JOIN book_authors ba ON ba.author_id=a.id
                       WHERE ba.book_id=?1 ORDER BY ba.sort_order,ba.author_id) a) AS authors_json,
                (SELECT COUNT(*) FROM copies c WHERE c.book_id = ?1) AS copies_count,
                (SELECT COUNT(*)
                 FROM copies c
                 JOIN lending_history lh
                   ON lh.copy_id = c.id AND lh.returned_date IS NULL
                 WHERE c.book_id = ?1) AS lent_count",
        )
        .bind_refs(&id)
        .map_err(db_error)?
        .first::<serde_json::Value>(None)
        .await
        .map_err(db_error)?
        .unwrap_or_default();
    let authors: Vec<serde_json::Value> = row
        .get("authors_json")
        .and_then(|value| value.as_str())
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default();
    let files: Vec<serde_json::Value> = row
        .get("files_json")
        .and_then(|value| value.as_str())
        .map(serde_json::from_str)
        .transpose()
        .map_err(|error| worker::Error::from(error.to_string()))?
        .unwrap_or_default();
    let mut value =
        serde_json::to_value(book).map_err(|error| worker::Error::from(error.to_string()))?;
    if let Some(object) = value.as_object_mut() {
        object.insert("files".into(), serde_json::Value::Array(files));
        object.insert("authors".into(), serde_json::Value::Array(authors));
        object.insert(
            "copies_count".into(),
            row.get("copies_count")
                .cloned()
                .unwrap_or_else(|| serde_json::Value::from(0)),
        );
        object.insert(
            "lent_count".into(),
            row.get("lent_count")
                .cloned()
                .unwrap_or_else(|| serde_json::Value::from(0)),
        );
    }
    Ok(value)
}

pub async fn list(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    let (limit, cursor) = match list_query(&req) {
        Ok(query) => query,
        Err(response) => return Ok(response),
    };
    let db = ctx.d1("DB")?;
    let db = d1_read::read_db(&req, &db)?;
    const SUMMARY_SELECT: &str = "SELECT b.id,b.isbn,b.isdn,b.jan,b.dlsite_id,b.title,b.publisher,b.publish_date,b.cover_url,b.description,b.series_id,b.series_number,b.media_type,
        COUNT(DISTINCT c.id) AS copies_count,
        COUNT(DISTINCT CASE WHEN lh.id IS NOT NULL THEN c.id END) AS lent_count,
        (SELECT json_group_array(json_object('id', a.id, 'ndl_id', a.ndl_id, 'name', a.name, 'transcription', a.transcription, 'sort_order', a.sort_order))
         FROM (SELECT a.id,a.ndl_id,a.name,a.transcription,ba.sort_order
               FROM authors a JOIN book_authors ba ON ba.author_id=a.id
               WHERE ba.book_id=b.id ORDER BY ba.sort_order,ba.author_id) a) AS authors_json,
        (SELECT json_group_array(json_object('id', f.id, 'book_id', f.book_id, 'file_hash', f.file_hash, 'file_name', f.file_name, 'created_at', f.created_at))
         FROM (SELECT * FROM book_files WHERE book_id = b.id ORDER BY id) f) AS files_json
        FROM books b
        LEFT JOIN copies c ON c.book_id = b.id
        LEFT JOIN lending_history lh ON lh.copy_id = c.id AND lh.returned_date IS NULL";
    let rows = if let Some(cursor) = cursor {
        db.prepare(&format!(
            "{SUMMARY_SELECT} WHERE b.id < ? GROUP BY b.id ORDER BY b.id DESC LIMIT ?"
        ))
        .bind_refs([
            &D1Type::Integer(cursor),
            &D1Type::Integer(i32::try_from(limit + 1).unwrap_or(101)),
        ])
        .map_err(db_error)?
        .all()
        .await
        .map_err(db_error)?
        .results::<BookSummaryRow>()
        .map_err(db_error)?
    } else {
        db.prepare(&format!(
            "{SUMMARY_SELECT} GROUP BY b.id ORDER BY b.id DESC LIMIT ?"
        ))
        .bind_refs(&D1Type::Integer(i32::try_from(limit + 1).unwrap_or(101)))
        .map_err(db_error)?
        .all()
        .await
        .map_err(db_error)?
        .results::<BookSummaryRow>()
        .map_err(db_error)?
    };
    let has_more = rows.len() > limit;
    let mut rows = rows;
    if has_more {
        rows.truncate(limit);
    }
    let next_cursor = rows
        .last()
        .map(|row| encode_cursor(row.id))
        .filter(|_| has_more);
    let items = rows
        .into_iter()
        .map(|mut row| {
            // The summary row carries linked authors as a JSON array string so
            // the grid can group books by author ID exactly like CDs. A book
            // without links yields an empty array, never null.
            let authors: Vec<serde_json::Value> = row
                .authors_json
                .as_deref()
                .and_then(|raw| serde_json::from_str(raw).ok())
                .unwrap_or_default();
            let files: Vec<serde_json::Value> = row
                .files_json
                .as_deref()
                .and_then(|raw| serde_json::from_str(raw).ok())
                .unwrap_or_default();
            row.primary_author_name = authors
                .first()
                .and_then(|author| author.get("name"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned);
            let mut value = serde_json::to_value(row)
                .map_err(|error| worker::Error::from(error.to_string()))?;
            if let Some(object) = value.as_object_mut() {
                object.insert("authors".into(), serde_json::Value::Array(authors));
                object.insert("files".into(), serde_json::Value::Array(files));
                if object
                    .get("media_type")
                    .is_some_and(serde_json::Value::is_null)
                {
                    object.insert(
                        "media_type".into(),
                        serde_json::Value::String("book".into()),
                    );
                }
            }
            Ok(value)
        })
        .collect::<Result<Vec<_>>>()?;
    Response::from_json(&BooksPage { items, next_cursor })
}

fn list_query(req: &Request) -> std::result::Result<(usize, Option<i32>), Response> {
    let query = req.url().map_err(|_| bad_request("invalid request URL"))?;
    let params = query.query_pairs().into_owned().collect::<Vec<_>>();
    let limit = match params.iter().find(|(key, _)| key == "limit") {
        Some((_, value)) => value
            .parse::<usize>()
            .ok()
            .filter(|value| (1..=100).contains(value))
            .ok_or_else(|| bad_request("limit must be between 1 and 100"))?,
        None => 50,
    };
    let cursor = match params.iter().find(|(key, _)| key == "cursor") {
        Some((_, value)) => Some(decode_cursor(value)?),
        None => None,
    };
    Ok((limit, cursor))
}

fn encode_cursor(id: i64) -> String {
    format!("c{:x}", id ^ BOOK_CURSOR_MASK)
}

fn decode_cursor(value: &str) -> std::result::Result<i32, Response> {
    let encoded = value
        .strip_prefix('c')
        .filter(|value| !value.is_empty() && value.len() <= 16)
        .ok_or_else(|| bad_request("invalid cursor"))?;
    let encoded = i64::from_str_radix(encoded, 16).map_err(|_| bad_request("invalid cursor"))?;
    let id = encoded ^ BOOK_CURSOR_MASK;
    let id = i32::try_from(id).map_err(|_| bad_request("invalid cursor"))?;
    if id <= 0 {
        return Err(bad_request("invalid cursor"));
    }
    Ok(id)
}

fn has_cover_url(body: &serde_json::Value) -> bool {
    body.get("cover_url")
        .and_then(|value| value.as_str())
        .is_some_and(|value| !value.trim().is_empty())
}

fn set_cover_url(body: &mut serde_json::Value, file_name: String) {
    if let Some(object) = body.as_object_mut() {
        object.insert(
            "cover_url".to_string(),
            serde_json::Value::String(file_name),
        );
    }
}

fn set_amazon_metadata(
    body: &mut serde_json::Value,
    info: &dantalian::amazon::AmazonInfo,
    metadata_verified: bool,
) {
    if !metadata_verified {
        return;
    }
    let Some(object) = body.as_object_mut() else {
        return;
    };
    if let Some(description) = info
        .description
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        object.insert(
            "description".to_string(),
            serde_json::Value::String(description.to_string()),
        );
    }
    if let Some(publish_date) = info
        .publish_date
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        object.insert(
            "publish_date".to_string(),
            serde_json::Value::String(publish_date.to_string()),
        );
    }
}

pub async fn get(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    let raw = match parse_id(&ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let db = ctx.d1("DB")?;
    let read = d1_read::read_db(&req, &db)?;
    match load(&read, raw).await? {
        Some(book) => Response::from_json(&output(&read, book).await?),
        None => error_response(AppError::NotFound),
    }
}

async fn register(
    mut req: Request,
    ctx: RouteContext<()>,
    isdn: bool,
    manual: bool,
) -> Result<Response> {
    let body = match req.json::<serde_json::Value>().await {
        Ok(value) => value,
        Err(error) => return Ok(bad_request(format!("invalid JSON: {error}"))),
    };
    register_body(body, ctx, isdn, manual, false).await
}

async fn register_body(
    body: serde_json::Value,
    ctx: RouteContext<()>,
    isdn: bool,
    manual: bool,
    dlsite: bool,
) -> Result<Response> {
    let manual = manual
        || body
            .get("title")
            .and_then(|value| value.as_str())
            .is_some_and(|value| !value.trim().is_empty());
    let has_isbn = body
        .get("isbn")
        .and_then(|value| value.as_str())
        .is_some_and(|value| !value.trim().is_empty());
    let dlsite_id = match dantalian::dlsite::normalize_product_id(
        body.get("dlsite_id").and_then(|value| value.as_str()),
    ) {
        Ok(id) => id,
        Err(message) => return Ok(bad_request(message)),
    };
    if !manual && dlsite_id.is_some() && !dlsite {
        return Ok(bad_request("Use /api/dlsite with media_type and dlsite_id"));
    }
    let has_isdn = body
        .get("isdn")
        .and_then(|value| value.as_str())
        .is_some_and(|value| !value.trim().is_empty());
    let identifier_key = if isdn || (!has_isbn && has_isdn) {
        "isdn"
    } else if !has_isbn && dlsite_id.is_some() {
        "dlsite_id"
    } else {
        "isbn"
    };
    let identifier = if identifier_key == "dlsite_id" {
        dlsite_id.clone()
    } else {
        body.get(identifier_key)
            .and_then(|value| value.as_str())
            .map(normalize_identifier)
            .map(|value| {
                if isdn {
                    value.chars().filter(char::is_ascii_digit).collect()
                } else {
                    value
                }
            })
            .filter(|value| !value.is_empty())
    };
    if identifier.is_none() {
        return Ok(bad_request(if manual {
            "ISBN, ISDN or DLsite ID is required"
        } else if isdn {
            "ISDN is required"
        } else {
            "ISBN is required"
        }));
    }
    if isdn && identifier.as_ref().is_some_and(|value| value.len() != 13) {
        return Ok(bad_request("ISDN must be 13 digits"));
    }
    if !isdn
        && !manual
        && identifier_key != "dlsite_id"
        && identifier
            .as_ref()
            .is_some_and(|value| value.len() != 10 && value.len() != 13)
    {
        return Ok(bad_request("ISBN must be 10 or 13 digits"));
    }
    if manual
        && !body
            .get("title")
            .and_then(|value| value.as_str())
            .is_some_and(|value| !value.trim().is_empty())
    {
        return Ok(bad_request("Title is required"));
    }
    let db = ctx.d1("DB")?;
    if let Some(identifier) = &identifier {
        let sql = format!("SELECT {BOOK_COLUMNS} FROM books WHERE {identifier_key} = ?");
        let existing = db
            .prepare(&sql)
            .bind_refs(&D1Type::Text(identifier))
            .map_err(db_error)?
            .first::<BookRow>(None)
            .await
            .map_err(db_error)?;
        if let Some(book) = existing {
            return Response::from_json(&serde_json::json!({
                "book": output(&ReadDb::Primary(&db), book).await?,
                "source": "cache"
            }));
        }
    }
    let request_cover_supplied = has_cover_url(&body);
    let mut body = body;
    let mut source = if manual {
        "manual"
    } else if isdn {
        "isdn"
    } else {
        "ndl"
    };
    if !manual && identifier_key == "dlsite_id" {
        match crate::dlsite_api::lookup(&ctx, identifier.as_deref().unwrap_or_default()).await {
            Ok(Some(metadata)) => {
                body = metadata;
                source = "dlsite";
            }
            Ok(None) => return error_response(AppError::NotFound),
            Err(error) => {
                return Response::from_json(&serde_json::json!({"error": error.to_string()}))
                    .map(|response| response.with_status(502));
            }
        }
    } else if !manual {
        let lookup: std::result::Result<
            Option<(external_api::NdlBook, &'static str)>,
            external_api::lookup_error::LookupError,
        > = if isdn {
            external_api::lookup_isdn(identifier.as_deref().unwrap_or_default())
                .await
                .map(|book| book.map(|book| (book, "isdn")))
                .map_err(|error| external_api::lookup_error::LookupError::Generic {
                    message: error.to_string(),
                })
        } else {
            external_api::lookup_isbn(&ctx.env, identifier.as_deref().unwrap_or_default()).await
        };
        match lookup {
            Ok(Some((book, metadata_source))) => {
                source = metadata_source;
                merge_ndl_book(&mut body, &book);
                if !isdn && !request_cover_supplied {
                    let amazon_search_terms = ["title", "alternative"]
                        .into_iter()
                        .filter_map(|field| body.get(field).and_then(|value| value.as_str()))
                        .collect::<Vec<_>>();
                    match amazon_api::lookup_amazon_metadata(
                        identifier.as_deref().unwrap_or_default(),
                        &amazon_search_terms,
                    )
                    .await
                    {
                        Ok(Some(metadata)) => {
                            let amazon_api::AmazonMetadata {
                                info,
                                metadata_verified,
                                cover,
                            } = metadata;
                            set_amazon_metadata(&mut body, &info, metadata_verified);
                            if let Some(cover) = cover {
                                match amazon_api::persist_cover(&ctx, &cover).await {
                                    Ok(file_name) => {
                                        set_cover_url(&mut body, file_name);
                                        if source != "open_library" {
                                            source = "amazon";
                                        }
                                    }
                                    Err(error) => {
                                        worker::console_error!(
                                            "Amazon cover storage failed; keeping book metadata: {error}"
                                        );
                                    }
                                }
                            }
                        }
                        Ok(None) => {}
                        Err(error) => {
                            worker::console_error!(
                                "Amazon metadata lookup failed; keeping book metadata: {error}"
                            );
                        }
                    }
                }
            }
            Ok(None) => {
                return error_response(AppError::NotFound);
            }
            Err(error) => {
                let status = error.http_status();
                let retry_after_seconds = error.retry_after_seconds();
                let mut response = Response::from_json(&serde_json::json!({
                    "error": error.to_string()
                }))?
                .with_status(status);
                if let Some(retry_after_seconds) = retry_after_seconds {
                    response
                        .headers_mut()
                        .set("Retry-After", &retry_after_seconds.to_string())?;
                }
                return Ok(response);
            }
        }
    }
    let isbn = normalized_identifier(body.get("isbn"));
    let isdn_value = normalized_identifier(body.get("isdn"));
    let title = body
        .get("title")
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            format!(
                "{} {}",
                if isdn { "ISDN" } else { "ISBN" },
                identifier.clone().unwrap_or_default()
            )
        });
    let row = db
        .prepare(
            "INSERT INTO books (isbn,isdn,title,media_type,dlsite_id,created_at,updated_at)
             VALUES (?,?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) RETURNING id",
        )
        .bind_refs([
            &isbn.as_deref().map(D1Type::Text).unwrap_or(D1Type::Null),
            &isdn_value
                .as_deref()
                .map(D1Type::Text)
                .unwrap_or(D1Type::Null),
            &D1Type::Text(&title),
            &D1Type::Text(
                body.get("media_type")
                    .and_then(|value| value.as_str())
                    .unwrap_or("book"),
            ),
            &dlsite_id
                .as_deref()
                .map(D1Type::Text)
                .unwrap_or(D1Type::Null),
        ])
        .map_err(db_error)?
        .first::<serde_json::Value>(None)
        .await
        .map_err(db_error)?;
    let Some(id) = row.and_then(|value| value.get("id").and_then(|value| value.as_i64())) else {
        return error_response(AppError::Internal("book insert returned no row".into()));
    };
    let book_id = id_type(id, "book id").map_err(|error| worker::Error::from(error.to_string()))?;
    db.prepare("UPDATE books SET isbn = ?, isdn = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind_refs([
            &isbn.as_deref().map(D1Type::Text).unwrap_or(D1Type::Null),
            &isdn_value
                .as_deref()
                .map(D1Type::Text)
                .unwrap_or(D1Type::Null),
            &book_id,
        ])
        .map_err(db_error)?
        .run()
        .await
        .map_err(db_error)?;
    if body.get("dlsite_id").is_some() {
        body["dlsite_id"] = dlsite_id
            .map(serde_json::Value::String)
            .unwrap_or(serde_json::Value::Null);
    }
    if let Some(statement) = update::fields_statement(&db, &book_id, &body)? {
        statement.run().await.map_err(db_error)?;
    }
    insert_ndl_authors(&db, &book_id, &body).await?;
    if let Some(author_ids) = body.get("author_ids").and_then(|value| value.as_array()) {
        for author_id in author_ids.iter().filter_map(|value| value.as_i64()) {
            let author_id = id_type(author_id, "author id")
                .map_err(|error| worker::Error::from(error.to_string()))?;
            db.prepare("INSERT OR IGNORE INTO book_authors (book_id, author_id) VALUES (?, ?)")
                .bind_refs([&book_id, &author_id])
                .map_err(db_error)?
                .run()
                .await
                .map_err(db_error)?;
        }
    }
    if let Some(grand_series_id) = body
        .get("grand_series_id")
        .and_then(|value| value.as_i64())
        .filter(|value| *value > 0)
    {
        let grand_series_id = id_type(grand_series_id, "grand_series id")
            .map_err(|error| worker::Error::from(error.to_string()))?;
        db.prepare(
            "INSERT OR IGNORE INTO grand_series_items (grand_series_id, item_type, item_id)
             VALUES (?, 'book', ?)",
        )
        .bind_refs([&grand_series_id, &book_id])
        .map_err(db_error)?
        .run()
        .await
        .map_err(db_error)?;
    }
    let book = load(&ReadDb::Primary(&db), id)
        .await?
        .ok_or_else(|| worker::Error::from("book insert returned no row"))?;
    Response::from_json(&serde_json::json!({
        "book": output(&ReadDb::Primary(&db), book).await?,
        "source": source
    }))
    .map(|response| response.with_status(201))
}

pub async fn register_book(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    register(req, ctx, false, false).await
}
pub async fn register_isdn(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    register(req, ctx, true, false).await
}
pub async fn register_manual(req: Request, ctx: RouteContext<()>) -> Result<Response> {
    register(req, ctx, false, true).await
}

pub(crate) async fn register_dlsite(id: String, ctx: RouteContext<()>) -> Result<Response> {
    register_body(
        serde_json::json!({"dlsite_id": id}),
        ctx,
        false,
        false,
        true,
    )
    .await
}

fn merge_ndl_book(body: &mut serde_json::Value, book: &external_api::NdlBook) {
    let Some(object) = body.as_object_mut() else {
        return;
    };
    macro_rules! set_text {
        ($field:literal, $value:expr) => {
            if !object.get($field).is_some_and(|value| !value.is_null()) {
                if let Some(value) = $value.as_deref().filter(|value| !value.is_empty()) {
                    object.insert(
                        $field.to_string(),
                        serde_json::Value::String(value.to_string()),
                    );
                }
            }
        };
    }
    if !object.get("title").is_some_and(|value| !value.is_null()) && !book.title.is_empty() {
        object.insert(
            "title".to_string(),
            serde_json::Value::String(book.title.clone()),
        );
    }
    set_text!("publisher", book.publisher);
    set_text!("publish_date", book.publish_date);
    set_text!("description", book.description);
    set_text!("title_transcription", book.title_transcription);
    set_text!("series_title", book.series_title);
    set_text!(
        "series_title_transcription",
        book.series_title_transcription
    );
    set_text!("alternative", book.alternative);
    set_text!("alternative_transcription", book.alternative_transcription);
    set_text!("volume", book.volume);
    set_text!("volume_transcription", book.volume_transcription);
    set_text!("price", book.price);
    set_text!("extent", book.extent);
    set_text!("jpno", book.jpno);
    set_text!("cover_url", book.cover_url);
    set_text!("isdn_region", book.isdn_region);
    set_text!("isdn_class", book.isdn_class);
    set_text!("isdn_type", book.isdn_type);
    set_text!("isdn_rating_gender", book.isdn_rating_gender);
    set_text!("isdn_rating_age", book.isdn_rating_age);
    set_text!("isdn_genre_code", book.isdn_genre_code);
    set_text!("isdn_genre_name", book.isdn_genre_name);
    set_text!("isdn_genre_user", book.isdn_genre_user);
    set_text!("isdn_c_code", book.isdn_c_code);
    set_text!("isdn_author", book.isdn_author);
    set_text!("isdn_shape", book.isdn_shape);
    set_text!("isdn_contents", book.isdn_contents);
    set_text!("isdn_barcode2", book.isdn_barcode2);
    set_text!("isdn_sample_image_url", book.isdn_sample_image_url);
    set_text!("isdn_useroption", book.isdn_useroption);
    set_text!("isdn_external_links", book.isdn_external_links);
    set_text!("ndl_url", book.ndl_url);
    if !book.authors.is_empty() && !object.contains_key("_ndl_authors") {
        object.insert(
            "_ndl_authors".to_string(),
            serde_json::Value::Array(
                book.authors
                    .iter()
                    .map(|author| {
                        serde_json::json!({
                            "ndl_id": author.ndl_id,
                            "name": author.name,
                            "transcription": author.transcription,
                        })
                    })
                    .collect(),
            ),
        );
    }
}

async fn insert_ndl_authors(
    db: &worker::D1Database,
    book_id: &D1Type<'_>,
    body: &serde_json::Value,
) -> Result<()> {
    let Some(authors) = body.get("_ndl_authors").and_then(|value| value.as_array()) else {
        return Ok(());
    };
    let mut lookup = crate::author_repository::NormalizedAuthorLookup::load(
        db,
        authors
            .iter()
            .filter(|author| {
                author
                    .get("ndl_id")
                    .and_then(|value| value.as_str())
                    .is_none()
            })
            .filter_map(|author| author.get("name").and_then(|value| value.as_str())),
    )
    .await
    .map_err(db_error)?;
    for author in authors {
        let Some(name) = author
            .get("name")
            .and_then(|value| value.as_str())
            .filter(|value| !value.trim().is_empty())
        else {
            continue;
        };
        let ndl_id = author.get("ndl_id").and_then(|value| value.as_str());
        let transcription = author.get("transcription").and_then(|value| value.as_str());
        let author_id = if let Some(ndl_id) = ndl_id {
            db.prepare(
                "INSERT OR IGNORE INTO authors (ndl_id, name, transcription) VALUES (?, ?, ?)",
            )
            .bind_refs([
                &D1Type::Text(ndl_id),
                &D1Type::Text(name),
                &transcription.map(D1Type::Text).unwrap_or(D1Type::Null),
            ])
            .map_err(db_error)?
            .run()
            .await
            .map_err(db_error)?;
            let author = db
                .prepare("SELECT id, ndl_id, name, transcription FROM authors WHERE ndl_id = ?")
                .bind_refs(&D1Type::Text(ndl_id))
                .map_err(db_error)?
                .first::<dantalian::domain::author::Author>(None)
                .await
                .map_err(db_error)?;
            let id = author.as_ref().map(|author| author.id);
            if let Some(author) = author {
                lookup.remember(author);
            }
            id
        } else if let Some(existing) = lookup.get(name) {
            // Same person under another source's spelling: reuse the row and
            // backfill the transcription when the row lacks one.
            if existing.transcription.is_none() && transcription.is_some() {
                db.prepare("UPDATE authors SET transcription = ? WHERE id = ?")
                    .bind_refs([
                        &transcription.map(D1Type::Text).unwrap_or(D1Type::Null),
                        &D1Type::Integer(existing.id as i32),
                    ])
                    .map_err(db_error)?
                    .run()
                    .await
                    .map_err(db_error)?;
                existing.transcription = transcription.map(str::to_owned);
            }
            Some(existing.id)
        } else {
            let author = db.prepare("INSERT INTO authors (name, transcription) VALUES (?, ?) RETURNING id, ndl_id, name, transcription")
                .bind_refs([
                    &D1Type::Text(name),
                    &transcription.map(D1Type::Text).unwrap_or(D1Type::Null),
                ])
                .map_err(db_error)?
                .first::<dantalian::domain::author::Author>(None)
                .await
                .map_err(db_error)?;
            let id = author.as_ref().map(|author| author.id);
            if let Some(author) = author {
                lookup.remember(author);
            }
            id
        };
        let Some(author_id) = author_id else {
            continue;
        };
        let author_id = id_type(author_id, "author id")
            .map_err(|error| worker::Error::from(error.to_string()))?;
        db.prepare("INSERT OR IGNORE INTO book_authors (book_id, author_id) VALUES (?, ?)")
            .bind_refs([book_id, &author_id])
            .map_err(db_error)?
            .run()
            .await
            .map_err(db_error)?;
    }
    Ok(())
}

fn normalize_identifier(value: &str) -> String {
    value.replace(['-', ' ', '　'], "")
}

fn normalized_identifier(value: Option<&serde_json::Value>) -> Option<String> {
    value
        .and_then(|value| value.as_str())
        .map(normalize_identifier)
        .filter(|value| !value.is_empty())
}

fn value_for<'a>(value: Option<&'a serde_json::Value>) -> D1Type<'a> {
    match value {
        Some(value) if value.is_null() => D1Type::Null,
        Some(value) => value
            .as_str()
            .map(D1Type::Text)
            .or_else(|| {
                value
                    .as_i64()
                    .and_then(|value| i32::try_from(value).ok())
                    .map(D1Type::Integer)
            })
            .unwrap_or(D1Type::Null),
        None => D1Type::Null,
    }
}

pub async fn delete(_req: Request, ctx: RouteContext<()>) -> Result<Response> {
    let raw = match parse_id(&ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let id = match id_type(raw, "book id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let db = ctx.d1("DB")?;
    let files = db
        .prepare("SELECT file_hash FROM book_files WHERE book_id = ?")
        .bind_refs(&id)?
        .all()
        .await?
        .results::<serde_json::Value>()?;
    let result = db
        .prepare("DELETE FROM books WHERE id = ?")
        .bind_refs(&id)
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
    for file in files {
        if let Some(hash) = file.get("file_hash").and_then(serde_json::Value::as_str) {
            crate::object_api::cleanup_book_file(&ctx, hash).await?;
        }
    }
    Ok(Response::empty()?.with_status(204))
}

pub async fn author_add(_req: Request, ctx: RouteContext<()>) -> Result<Response> {
    author_mutation(
        &ctx,
        "INSERT OR IGNORE INTO book_authors (book_id,author_id) VALUES (?,?)",
    )
    .await
}
pub async fn author_remove(_req: Request, ctx: RouteContext<()>) -> Result<Response> {
    author_mutation(
        &ctx,
        "DELETE FROM book_authors WHERE book_id=? AND author_id=?",
    )
    .await
}
async fn author_mutation(ctx: &RouteContext<()>, sql: &str) -> Result<Response> {
    let book = match parse_id(ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let author = match parse_id(ctx, "author_id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let book = match id_type(book, "book id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let author = match id_type(author, "author id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    ctx.d1("DB")?
        .prepare(sql)
        .bind_refs([&book, &author])
        .map_err(db_error)?
        .run()
        .await
        .map_err(db_error)?;
    Ok(Response::empty()?.with_status(204))
}
pub async fn author_order(mut req: Request, ctx: RouteContext<()>) -> Result<Response> {
    let book = match parse_id(&ctx, "id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let author = match parse_id(&ctx, "author_id") {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let body = match parse_json::<AuthorOrder>(&mut req).await {
        Ok(value) => value,
        Err(response) => return Ok(response),
    };
    let book = match id_type(book, "book id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let author = match id_type(author, "author id") {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    ctx.d1("DB")?
        .prepare("UPDATE book_authors SET sort_order=? WHERE book_id=? AND author_id=?")
        .bind_refs([
            &D1Type::Integer(i32::try_from(body.sort_order.unwrap_or(0)).unwrap_or(i32::MAX)),
            &book,
            &author,
        ])
        .map_err(db_error)?
        .run()
        .await
        .map_err(db_error)?;
    Ok(Response::empty()?.with_status(204))
}

#[cfg(test)]
mod tests {
    use super::set_amazon_metadata;
    use dantalian::amazon::AmazonInfo;
    use serde_json::json;

    #[test]
    fn verified_amazon_dates_take_priority_over_catalog_dates() {
        let info = AmazonInfo {
            description: Some("Amazon description".to_string()),
            publish_date: Some("2021-02-03".to_string()),
            ..AmazonInfo::default()
        };
        for date in ["2020-01-01", "2020-03-NN", "2020-NN-NN"] {
            let mut body = json!({
                "description": "Catalog description",
                "publish_date": date
            });
            set_amazon_metadata(&mut body, &info, true);
            assert_eq!(body["publish_date"], "2021-02-03");
            assert_eq!(body["description"], "Amazon description");
        }
    }

    #[test]
    fn missing_amazon_dates_preserve_catalog_date_precision() {
        for amazon_date in [None, Some(String::new())] {
            let info = AmazonInfo {
                publish_date: amazon_date,
                ..AmazonInfo::default()
            };
            for date in ["2020-01-01", "2020-03-NN", "2020-NN-NN"] {
                let mut body = json!({"publish_date": date});
                set_amazon_metadata(&mut body, &info, true);
                assert_eq!(body["publish_date"], date);
            }
        }
    }

    #[test]
    fn amazon_date_fills_missing_catalog_dates() {
        let info = AmazonInfo {
            publish_date: Some("2021-02-03".to_string()),
            ..AmazonInfo::default()
        };
        for mut body in [
            json!({}),
            json!({"publish_date": null}),
            json!({"publish_date": ""}),
            json!({"publish_date": "  "}),
        ] {
            set_amazon_metadata(&mut body, &info, true);
            assert_eq!(body["publish_date"], "2021-02-03");
        }
    }

    #[test]
    fn unverified_amazon_metadata_cannot_fill_dates_or_replace_descriptions() {
        let info = AmazonInfo {
            description: Some("Different book description".to_string()),
            publish_date: Some("2021-02-03".to_string()),
            ..AmazonInfo::default()
        };
        let mut body = json!({"description": "Catalog description"});
        set_amazon_metadata(&mut body, &info, false);
        assert_eq!(body, json!({"description": "Catalog description"}));
    }
}
