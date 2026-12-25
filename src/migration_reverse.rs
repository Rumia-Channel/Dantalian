//! Reverse migration: Cloudflare D1 export to a Native SQLite database.
//!
//! The export file produced by wrangler d1 export is loaded into an isolated
//! in-memory SQLite database, validated, and copied into a fresh database
//! created through crate::db::Db::new so the result uses the canonical
//! Native schema, foreign keys, and triggers. Media objects are never
//! touched: relational rows keep their existing Wasabi object keys verbatim
//! and the report records media_transfer as none. Setting values, secrets,
//! lease tokens, and statement text from the export are never included in
//! reports, warnings, or error messages.

use rusqlite::{Connection, OptionalExtension, Transaction, params_from_iter, types::Value};
use serde::{Deserialize, Serialize};
use sha3::{Digest, Sha3_256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// The 21 permanent tables shared by the Worker (D1) and Native (SQLite)
/// schemas, in foreign-key-safe copy order. grand_series_items book/cd rows
/// are deferred until after cds during apply because the Native trigger
/// validates polymorphic items eagerly; see build_staging.
pub const PERMANENT_TABLES: &[&str] = &[
    "series",
    "grand_series",
    "grand_series_items",
    "authors",
    "storage_locations",
    "labels",
    "books",
    "book_files",
    "book_authors",
    "copies",
    "borrowers",
    "lending_history",
    "settings",
    "cds",
    "tracks",
    "playlists",
    "playlist_tracks",
    "cd_authors",
    "track_metadata",
    "cd_metadata",
    "track_authors",
];

/// Schema version created by crate::db::Db::new at the time of writing. The
/// effective target version is read back from a Db::new(":memory:") snapshot
/// so this stays correct if the canonical schema advances.
pub const TARGET_SCHEMA_VERSION: u32 = 20;

pub const DEFAULT_REPORT_PATH: &str = "dantalian-reverse-migration-report.json";

const AUDIO_JOBS_TABLE: &str = "audio_jobs";
const MULTIPART_TABLE: &str = "multipart_uploads";
const ROLLBACK_INSTRUCTIONS: &str = "Stop the Native server, remove or rename the target SQLite file created by this migration (and its sidecar state file if present), and resume Worker traffic against D1/Wasabi. The D1 export file and Wasabi objects were not modified by this migration, so no production rollback on the Worker side is required.";

/// Options for one reverse migration run.
#[derive(Debug, Clone)]
pub struct ReverseOptions {
    pub d1_export: PathBuf,
    pub target_sqlite: PathBuf,
    pub apply: bool,
    pub report_path: Option<PathBuf>,
    pub state_path: Option<PathBuf>,
}

impl ReverseOptions {
    /// Dry runs write a report only when one was requested explicitly.
    /// Apply runs always write a report, defaulting to DEFAULT_REPORT_PATH.
    pub fn effective_report_path(&self) -> Option<PathBuf> {
        if self.apply {
            Some(
                self.report_path
                    .clone()
                    .unwrap_or_else(|| PathBuf::from(DEFAULT_REPORT_PATH)),
            )
        } else {
            self.report_path.clone()
        }
    }

    /// Sidecar state path. Defaults to the target path with the suffix
    /// .reverse-migration.json appended.
    pub fn effective_state_path(&self) -> PathBuf {
        if let Some(state) = &self.state_path {
            return state.clone();
        }
        let mut text = self.target_sqlite.as_os_str().to_os_string();
        text.push(".reverse-migration.json");
        PathBuf::from(text)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TableReport {
    pub table: String,
    pub source_rows: usize,
    pub migrated_rows: usize,
    pub excluded_rows: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExcludedTableReport {
    pub table: String,
    pub source_rows: usize,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct IntegrityReport {
    pub source_integrity: String,
    pub source_foreign_key_violations: usize,
    pub target_integrity: String,
    pub target_foreign_key_violations: usize,
    pub missing_references: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct AudioJobsReport {
    pub total: usize,
    pub requeued_active: usize,
    pub completed: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct MultipartReport {
    pub migrated: usize,
    pub dropped_inflight: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReverseReport {
    pub mode: String,
    pub source_export: String,
    pub source_fingerprint: String,
    pub target_sqlite: String,
    pub target_existing_status: String,
    pub schema_version: u32,
    pub tables: Vec<TableReport>,
    pub excluded_tables: Vec<ExcludedTableReport>,
    pub integrity: IntegrityReport,
    pub audio_jobs: AudioJobsReport,
    pub multipart: MultipartReport,
    pub media_transfer: String,
    pub content_verification: BTreeMap<String, String>,
    pub already_applied: bool,
    pub rollback: String,
    pub rollback_instructions: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReverseSidecar {
    pub source_fingerprint: String,
    pub target_sqlite: String,
    pub schema_version: u32,
    pub timestamp: String,
    pub counts: BTreeMap<String, usize>,
    #[serde(default)]
    pub content_verification: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
struct RowData {
    columns: Vec<String>,
    values: Vec<Value>,
}

impl RowData {
    fn get(&self, column: &str) -> Option<&Value> {
        self.columns
            .iter()
            .position(|name| name == column)
            .map(|index| &self.values[index])
    }

    fn set(&mut self, column: &str, value: Value) {
        if let Some(index) = self.columns.iter().position(|name| name == column) {
            self.values[index] = value;
        }
    }

    fn text(&self, column: &str) -> Option<String> {
        match self.get(column) {
            Some(Value::Text(text)) => Some(text.clone()),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
struct ColumnInfo {
    name: String,
    not_null: bool,
    has_default: bool,
    pk: i64,
}

#[derive(Debug, Clone)]
struct Plan {
    fingerprint: String,
    target_schema_version: u32,
    permanent_columns: BTreeMap<String, Vec<String>>,
    permanent_rows: BTreeMap<String, Vec<RowData>>,
    insert_columns: BTreeMap<String, Vec<String>>,
    audio_present: bool,
    audio_columns: Vec<String>,
    audio_rows: Vec<RowData>,
    audio_insert_columns: Vec<String>,
    multipart_present: bool,
    multipart_columns: Vec<String>,
    multipart_rows: Vec<RowData>,
    multipart_insert_columns: Vec<String>,
    audio_stats: AudioJobsReport,
    multipart_stats: MultipartReport,
    excluded_tables: Vec<ExcludedTableReport>,
    warnings: Vec<String>,
    hashes: BTreeMap<String, String>,
    audio_hash: String,
    multipart_hash: String,
    source_integrity: String,
    foreign_key_details: Vec<String>,
    missing_references: Vec<String>,
}

fn now_millis_string() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

fn now_timestamp() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn sha3_hex(data: &[u8]) -> String {
    let mut hasher = Sha3_256::new();
    hasher.update(data);
    hex(&hasher.finalize())
}

/// SHA3-256 fingerprint of an export file, used by the sidecar state file to
/// recognise an already-applied target.
pub fn source_fingerprint(path: &Path) -> Result<String, String> {
    let bytes =
        fs::read(path).map_err(|_| format!("could not read D1 export {}", path.display()))?;
    Ok(sha3_hex(&bytes))
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|_| format!("could not create directory for {}", path.display()))?;
        }
    }
    let unique = format!(
        "{}.tmp-{}-{}",
        path.display(),
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0)
    );
    let temporary = PathBuf::from(unique);
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|_| "could not encode migration JSON".to_string())?;
    let result = (|| -> Result<(), String> {
        fs::write(&temporary, &bytes)
            .map_err(|_| format!("could not write {}", temporary.display()))?;
        fs::rename(&temporary, path).map_err(|_| format!("could not commit {}", path.display()))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn split_sql_statements(sql: &str) -> Vec<String> {
    #[derive(PartialEq, Clone, Copy)]
    enum State {
        Normal,
        Single,
        Double,
        Backtick,
        Bracket,
        LineComment,
        BlockComment,
    }
    let bytes = sql.as_bytes();
    let mut state = State::Normal;
    let mut start = 0usize;
    let mut statements = Vec::new();
    let mut index = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        match state {
            State::Normal => {
                if byte == b'\'' {
                    state = State::Single;
                } else if byte == b'"' {
                    state = State::Double;
                } else if byte == 0x60 {
                    state = State::Backtick;
                } else if byte == b'[' {
                    state = State::Bracket;
                } else if byte == b'-' && index + 1 < bytes.len() && bytes[index + 1] == b'-' {
                    state = State::LineComment;
                    index += 1;
                } else if byte == b'/' && index + 1 < bytes.len() && bytes[index + 1] == b'*' {
                    state = State::BlockComment;
                    index += 1;
                } else if byte == b';' {
                    let segment = &sql[start..=index];
                    if !is_incomplete_trigger(segment) {
                        statements.push(segment.to_string());
                        start = index + 1;
                    }
                }
            }
            State::Single => {
                if byte == b'\'' {
                    if index + 1 < bytes.len() && bytes[index + 1] == b'\'' {
                        index += 1;
                    } else {
                        state = State::Normal;
                    }
                }
            }
            State::Double => {
                if byte == b'"' {
                    if index + 1 < bytes.len() && bytes[index + 1] == b'"' {
                        index += 1;
                    } else {
                        state = State::Normal;
                    }
                }
            }
            State::Backtick => {
                if byte == 0x60 {
                    if index + 1 < bytes.len() && bytes[index + 1] == 0x60 {
                        index += 1;
                    } else {
                        state = State::Normal;
                    }
                }
            }
            State::Bracket => {
                if byte == b']' {
                    state = State::Normal;
                }
            }
            State::LineComment => {
                if byte == b'\n' {
                    state = State::Normal;
                }
            }
            State::BlockComment => {
                if byte == b'*' && index + 1 < bytes.len() && bytes[index + 1] == b'/' {
                    state = State::Normal;
                    index += 1;
                }
            }
        }
        index += 1;
    }
    if start < sql.len() {
        statements.push(sql[start..].to_string());
    }
    statements
}

fn is_incomplete_trigger(segment: &str) -> bool {
    let tokens = sql_word_tokens(segment);
    let Some(first) = tokens.first() else {
        return false;
    };
    if first != "CREATE" {
        return false;
    }
    if !tokens.iter().any(|token| token == "TRIGGER") {
        return false;
    }
    let begins = tokens
        .iter()
        .filter(|token| token.as_str() == "BEGIN")
        .count();
    let ends = tokens
        .iter()
        .filter(|token| token.as_str() == "END")
        .count();
    begins > ends
}

/// Uppercase word tokens outside string literals, quoted identifiers, and
/// comments. Numbers and punctuation are skipped.
fn sql_word_tokens(sql: &str) -> Vec<String> {
    #[derive(PartialEq, Clone, Copy)]
    enum State {
        Normal,
        Single,
        Double,
        Backtick,
        Bracket,
        LineComment,
        BlockComment,
    }
    let bytes = sql.as_bytes();
    let mut state = State::Normal;
    let mut tokens = Vec::new();
    let mut index = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        match state {
            State::Normal => {
                if byte == b'\'' {
                    state = State::Single;
                } else if byte == b'"' {
                    state = State::Double;
                } else if byte == 0x60 {
                    state = State::Backtick;
                } else if byte == b'[' {
                    state = State::Bracket;
                } else if byte == b'-' && index + 1 < bytes.len() && bytes[index + 1] == b'-' {
                    state = State::LineComment;
                    index += 1;
                } else if byte == b'/' && index + 1 < bytes.len() && bytes[index + 1] == b'*' {
                    state = State::BlockComment;
                    index += 1;
                } else if byte.is_ascii_alphabetic() || byte == b'_' {
                    let start = index;
                    while index < bytes.len()
                        && (bytes[index].is_ascii_alphanumeric() || bytes[index] == b'_')
                    {
                        index += 1;
                    }
                    tokens.push(sql[start..index].to_ascii_uppercase());
                    continue;
                }
            }
            State::Single => {
                if byte == b'\'' {
                    if index + 1 < bytes.len() && bytes[index + 1] == b'\'' {
                        index += 1;
                    } else {
                        state = State::Normal;
                    }
                }
            }
            State::Double => {
                if byte == b'"' {
                    if index + 1 < bytes.len() && bytes[index + 1] == b'"' {
                        index += 1;
                    } else {
                        state = State::Normal;
                    }
                }
            }
            State::Backtick => {
                if byte == 0x60 {
                    if index + 1 < bytes.len() && bytes[index + 1] == 0x60 {
                        index += 1;
                    } else {
                        state = State::Normal;
                    }
                }
            }
            State::Bracket => {
                if byte == b']' {
                    state = State::Normal;
                }
            }
            State::LineComment => {
                if byte == b'\n' {
                    state = State::Normal;
                }
            }
            State::BlockComment => {
                if byte == b'*' && index + 1 < bytes.len() && bytes[index + 1] == b'/' {
                    state = State::Normal;
                    index += 1;
                }
            }
        }
        index += 1;
    }
    tokens
}

fn validate_statement(statement: &str, position: usize) -> Result<(), String> {
    let tokens = sql_word_tokens(statement);
    let Some(first) = tokens.first() else {
        return Ok(());
    };
    for forbidden in ["ATTACH", "DETACH", "VACUUM", "LOAD_EXTENSION"] {
        if tokens.iter().any(|token| token == forbidden) {
            return Err(format!(
                "rejected D1 export statement {position}: forbidden keyword {forbidden}"
            ));
        }
    }
    let allowed = match first.as_str() {
        "BEGIN" | "COMMIT" | "ROLLBACK" | "INSERT" | "REPLACE" | "DELETE" => true,
        "PRAGMA" => matches!(
            tokens.get(1).map(String::as_str),
            Some("FOREIGN_KEYS") | Some("DEFER_FOREIGN_KEYS")
        ),
        "CREATE" => {
            matches!(
                tokens.get(1).map(String::as_str),
                Some("TABLE") | Some("INDEX") | Some("TRIGGER")
            ) || (tokens.get(1).map(String::as_str) == Some("UNIQUE")
                && tokens.get(2).map(String::as_str) == Some("INDEX"))
        }
        _ => false,
    };
    if allowed {
        Ok(())
    } else if first == "PRAGMA" {
        Err(format!(
            "rejected D1 export statement {position}: only PRAGMA foreign_keys and PRAGMA defer_foreign_keys are allowed"
        ))
    } else {
        Err(format!(
            "rejected D1 export statement {position}: unexpected statement keyword {first}"
        ))
    }
}

/// Load a D1 SQL export into an isolated in-memory SQLite database.
/// Foreign keys stay disabled while loading so that row order in the export
/// does not matter; callers run foreign_key_check afterwards. Only the
/// statement forms documented for operator exports are accepted.
pub fn load_d1_export(path: &Path) -> Result<Connection, String> {
    let bytes =
        fs::read(path).map_err(|_| format!("could not read D1 export {}", path.display()))?;
    let text = String::from_utf8(bytes)
        .map_err(|_| format!("D1 export {} is not valid UTF-8", path.display()))?;
    let statements = split_sql_statements(&text);
    for (offset, statement) in statements.iter().enumerate() {
        validate_statement(statement, offset + 1)?;
    }
    let connection = Connection::open_in_memory()
        .map_err(|_| "could not create in-memory source database".to_string())?;
    connection
        .execute_batch("PRAGMA foreign_keys = OFF")
        .map_err(|_| "could not initialise in-memory source database".to_string())?;
    for (offset, statement) in statements.iter().enumerate() {
        let tokens = sql_word_tokens(statement);
        if tokens.is_empty() {
            continue;
        }
        // Source triggers are application invariants, not data. Executing them
        // while loading an export whose INSERT order is arbitrary can reject
        // rows that are valid in the final state (for example grand_series_items
        // before books/cds). They are validated above and the target schema
        // recreates them; only tables/indexes/data are loaded into the staging
        // source used for extraction and integrity checks.
        if tokens.first().map(String::as_str) == Some("CREATE")
            && tokens.get(1).map(String::as_str) == Some("TRIGGER")
        {
            continue;
        }
        connection.execute_batch(statement).map_err(|error| {
            format!(
                "could not execute D1 export statement {}: {error}",
                offset + 1
            )
        })?;
    }
    Ok(connection)
}

fn integrity_check(connection: &Connection) -> Result<String, String> {
    let mut statement = connection
        .prepare("PRAGMA integrity_check")
        .map_err(|_| "could not run integrity_check".to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| "could not run integrity_check".to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "could not run integrity_check".to_string())?;
    if rows.len() == 1 && rows[0] == "ok" {
        Ok("ok".to_string())
    } else {
        Ok(rows.join("; "))
    }
}

fn foreign_key_violation_details(connection: &Connection) -> Result<Vec<String>, String> {
    let mut statement = connection
        .prepare("PRAGMA foreign_key_check")
        .map_err(|_| "could not run foreign_key_check".to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(|_| "could not run foreign_key_check".to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "could not run foreign_key_check".to_string())?;
    Ok(rows
        .iter()
        .map(|(table, rowid, parent, fk)| {
            format!(
                "foreign_key_check: {table} rowid {} references missing {parent} row (fk {fk})",
                rowid
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "?".to_string())
            )
        })
        .collect())
}

fn source_table_names(connection: &Connection) -> Result<BTreeSet<String>, String> {
    let mut statement = connection
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map_err(|_| "could not list source tables".to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| "could not list source tables".to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "could not list source tables".to_string())?;
    Ok(rows.into_iter().collect())
}

fn table_column_info(connection: &Connection, table: &str) -> Result<Vec<ColumnInfo>, String> {
    let sql = format!("PRAGMA table_info(\"{table}\")");
    let mut statement = connection
        .prepare(&sql)
        .map_err(|_| format!("could not inspect columns of {table}"))?;
    let rows = statement
        .query_map([], |row| {
            Ok(ColumnInfo {
                name: row.get(1)?,
                not_null: row.get::<_, i64>(3)? != 0,
                has_default: row.get::<_, Option<String>>(4)?.is_some(),
                pk: row.get(5)?,
            })
        })
        .map_err(|_| format!("could not inspect columns of {table}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| format!("could not inspect columns of {table}"))?;
    Ok(rows)
}

fn read_rows(connection: &Connection, table: &str) -> Result<(Vec<String>, Vec<RowData>), String> {
    let sql = format!("SELECT * FROM \"{table}\"");
    let mut statement = connection
        .prepare(&sql)
        .map_err(|_| format!("could not read source table {table}"))?;
    let columns: Vec<String> = statement
        .column_names()
        .into_iter()
        .map(str::to_string)
        .collect();
    let rows = statement
        .query_map([], |row| {
            let values = (0..columns.len())
                .map(|index| row.get::<_, Value>(index))
                .collect::<Result<Vec<_>, _>>()?;
            Ok(RowData {
                columns: columns.clone(),
                values,
            })
        })
        .map_err(|_| format!("could not read source table {table}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| format!("could not read source table {table}"))?;
    Ok((columns, rows))
}

fn encode_value(value: &Value) -> String {
    match value {
        Value::Null => "N;".to_string(),
        Value::Integer(value) => format!("I{value};"),
        Value::Real(value) => format!("R{:016x};", value.to_bits()),
        Value::Text(value) => format!("T{}:{value};", value.len()),
        Value::Blob(value) => format!("B{}:{};", value.len(), hex(value)),
    }
}

fn hash_rows(columns: &[String], rows: &[RowData]) -> String {
    let mut encoded: Vec<String> = rows
        .iter()
        .map(|row| {
            let mut line = String::new();
            for column in columns {
                let value = row.get(column).cloned().unwrap_or(Value::Null);
                line.push_str(&encode_value(&value));
            }
            line
        })
        .collect();
    encoded.sort();
    let mut hasher = Sha3_256::new();
    hasher.update(columns.join(",").as_bytes());
    hasher.update(b"\n");
    for line in &encoded {
        hasher.update(line.as_bytes());
        hasher.update(b"\n");
    }
    hex(&hasher.finalize())
}

/// Hashes rows while ignoring migration-generated timestamp columns that may
/// legitimately differ between the planning pass and a later rerun (for
/// example `audio_jobs.updated_at` stamped when an active job is requeued).
fn hash_rows_excluding(columns: &[String], rows: &[RowData], excluded: &[&str]) -> String {
    let kept: Vec<String> = columns
        .iter()
        .filter(|column| !excluded.contains(&column.as_str()))
        .cloned()
        .collect();
    let projected: Vec<RowData> = rows
        .iter()
        .map(|row| RowData {
            columns: kept.clone(),
            values: kept
                .iter()
                .map(|column| row.get(column).cloned().unwrap_or(Value::Null))
                .collect(),
        })
        .collect();
    hash_rows(&kept, &projected)
}

fn value_key(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Integer(value) => format!("i{value}"),
        Value::Real(value) => format!("r{:016x}", value.to_bits()),
        Value::Text(value) => format!("t{value}"),
        Value::Blob(value) => format!("b{}", hex(value)),
    }
}

fn target_schema_snapshot() -> Result<(u32, BTreeMap<String, Vec<ColumnInfo>>), String> {
    let db = crate::db::Db::new(":memory:")
        .map_err(|_| "could not initialise canonical target schema".to_string())?;
    let connection = db.0.lock();
    let version: u32 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|_| "could not read target schema version".to_string())?;
    let mut tables = BTreeMap::new();
    for table in PERMANENT_TABLES
        .iter()
        .copied()
        .chain([AUDIO_JOBS_TABLE, MULTIPART_TABLE])
    {
        tables.insert(
            table.to_string(),
            table_column_info(&connection, table)
                .map_err(|_| format!("could not inspect target table {table}"))?,
        );
    }
    Ok((version, tables))
}

fn validate_table_columns(
    table: &str,
    source_columns: &[String],
    target_columns: &[ColumnInfo],
) -> Result<Vec<String>, String> {
    let target_names: BTreeSet<&str> = target_columns.iter().map(|c| c.name.as_str()).collect();
    let extra: Vec<&str> = source_columns
        .iter()
        .map(String::as_str)
        .filter(|name| !target_names.contains(name))
        .collect();
    if !extra.is_empty() {
        return Err(format!(
            "table {table} column mismatch: source columns not present in target schema: {}",
            extra.join(", ")
        ));
    }
    let source_names: BTreeSet<&str> = source_columns.iter().map(String::as_str).collect();
    let missing_required: Vec<&str> = target_columns
        .iter()
        .filter(|column| {
            ((column.not_null && !column.has_default) || column.pk > 0)
                && !source_names.contains(column.name.as_str())
        })
        .map(|column| column.name.as_str())
        .collect();
    if !missing_required.is_empty() {
        return Err(format!(
            "table {table} column mismatch: required target columns missing from source: {}",
            missing_required.join(", ")
        ));
    }
    Ok(source_columns
        .iter()
        .filter(|name| target_names.contains(name.as_str()))
        .cloned()
        .collect())
}

fn is_internal_d1_table(name: &str) -> bool {
    name == "d1_migrations" || name.starts_with("_cf_")
}

fn build_plan(export_path: &Path) -> Result<Plan, String> {
    let bytes = fs::read(export_path)
        .map_err(|_| format!("could not read D1 export {}", export_path.display()))?;
    let fingerprint = sha3_hex(&bytes);
    drop(bytes);
    let connection = load_d1_export(export_path)?;
    let source_integrity = integrity_check(&connection)?;
    let foreign_key_details = foreign_key_violation_details(&connection)?;
    let tables = source_table_names(&connection)?;

    let missing_permanent: Vec<&str> = PERMANENT_TABLES
        .iter()
        .copied()
        .filter(|table| !tables.contains(*table))
        .collect();
    if !missing_permanent.is_empty() {
        return Err(format!(
            "D1 export is missing required permanent tables: {}",
            missing_permanent.join(", ")
        ));
    }
    let known_optional: BTreeSet<&str> = [
        AUDIO_JOBS_TABLE,
        MULTIPART_TABLE,
        "cover_objects",
        "object_uploads",
        "processor_heartbeats",
    ]
    .into_iter()
    .collect();
    let permanent_set: BTreeSet<&str> = PERMANENT_TABLES.iter().copied().collect();
    let unexpected: Vec<&String> = tables
        .iter()
        .filter(|name| {
            !permanent_set.contains(name.as_str())
                && !known_optional.contains(name.as_str())
                && !is_internal_d1_table(name)
                && !name.starts_with("sqlite_")
        })
        .collect();
    if !unexpected.is_empty() {
        let names: Vec<&str> = unexpected.iter().map(|name| name.as_str()).collect();
        return Err(format!(
            "D1 export contains unexpected tables that cannot be migrated safely: {}",
            names.join(", ")
        ));
    }

    let (target_schema_version, target_columns) = target_schema_snapshot()?;

    let mut permanent_columns: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut permanent_rows: BTreeMap<String, Vec<RowData>> = BTreeMap::new();
    let mut insert_columns: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut hashes: BTreeMap<String, String> = BTreeMap::new();
    for table in PERMANENT_TABLES {
        let (columns, rows) = read_rows(&connection, table)?;
        let targets = target_columns
            .get(*table)
            .ok_or_else(|| format!("target schema is missing table {table}"))?;
        if targets.is_empty() {
            return Err(format!("target schema is missing table {table}"));
        }
        let insert = validate_table_columns(table, &columns, targets)?;
        hashes.insert((*table).to_string(), hash_rows(&columns, &rows));
        insert_columns.insert((*table).to_string(), insert);
        permanent_columns.insert((*table).to_string(), columns);
        permanent_rows.insert((*table).to_string(), rows);
    }

    let now = now_millis_string();
    let audio_present = tables.contains(AUDIO_JOBS_TABLE);
    let (audio_columns, audio_rows, audio_insert_columns, audio_stats) = if audio_present {
        let (columns, rows) = read_rows(&connection, AUDIO_JOBS_TABLE)?;
        let targets = target_columns
            .get(AUDIO_JOBS_TABLE)
            .ok_or_else(|| "target schema is missing table audio_jobs".to_string())?;
        let insert = validate_table_columns(AUDIO_JOBS_TABLE, &columns, targets)?;
        let mut stats = AudioJobsReport::default();
        let mut transformed = Vec::with_capacity(rows.len());
        for mut row in rows {
            stats.total += 1;
            let status = row
                .text("status")
                .ok_or_else(|| "audio_jobs row is missing its status value".to_string())?;
            match status.as_str() {
                "running" | "queued" => {
                    stats.requeued_active += 1;
                    row.set("status", Value::Text("queued".to_string()));
                    row.set("attempt_count", Value::Integer(0));
                    row.set("lease_until", Value::Null);
                    row.set("lease_token", Value::Null);
                    row.set("processor_id", Value::Null);
                    row.set("provider_job_id", Value::Null);
                    row.set("started_at", Value::Null);
                    row.set("finished_at", Value::Null);
                    row.set("next_attempt_at", Value::Null);
                    row.set("error_summary", Value::Null);
                    row.set("updated_at", Value::Text(now.clone()));
                }
                "completed" => stats.completed += 1,
                "failed" => stats.failed += 1,
                other => return Err(format!("audio_jobs row has unexpected status {other}")),
            }
            transformed.push(row);
        }
        (columns, transformed, insert, stats)
    } else {
        let targets = target_columns
            .get(AUDIO_JOBS_TABLE)
            .cloned()
            .unwrap_or_default();
        (
            targets.iter().map(|c| c.name.clone()).collect(),
            Vec::new(),
            target_columns
                .get(AUDIO_JOBS_TABLE)
                .map(|infos| infos.iter().map(|c| c.name.clone()).collect())
                .unwrap_or_default(),
            AudioJobsReport::default(),
        )
    };
    let audio_hash = hash_rows_excluding(&audio_columns, &audio_rows, &["updated_at"]);

    let multipart_present = tables.contains(MULTIPART_TABLE);
    let (multipart_columns, multipart_migrated, multipart_insert_columns, multipart_stats) =
        if multipart_present {
            let (columns, rows) = read_rows(&connection, MULTIPART_TABLE)?;
            let targets = target_columns
                .get(MULTIPART_TABLE)
                .ok_or_else(|| "target schema is missing table multipart_uploads".to_string())?;
            let insert = validate_table_columns(MULTIPART_TABLE, &columns, targets)?;
            let mut stats = MultipartReport::default();
            let mut migrated = Vec::new();
            for row in rows {
                let status = row.text("status").ok_or_else(|| {
                    "multipart_uploads row is missing its status value".to_string()
                })?;
                match status.as_str() {
                    "finalized" | "complete" | "aborted" | "failed" => {
                        stats.migrated += 1;
                        migrated.push(row);
                    }
                    "pending" | "uploading" => {
                        stats.dropped_inflight += 1;
                    }
                    other => {
                        return Err(format!(
                            "multipart_uploads row has unexpected status {other}"
                        ));
                    }
                }
            }
            (columns, migrated, insert, stats)
        } else {
            let targets = target_columns
                .get(MULTIPART_TABLE)
                .cloned()
                .unwrap_or_default();
            (
                targets.iter().map(|c| c.name.clone()).collect(),
                Vec::new(),
                target_columns
                    .get(MULTIPART_TABLE)
                    .map(|infos| infos.iter().map(|c| c.name.clone()).collect())
                    .unwrap_or_default(),
                MultipartReport::default(),
            )
        };
    let multipart_hash = hash_rows(&multipart_columns, &multipart_migrated);

    let mut excluded_tables: Vec<ExcludedTableReport> = Vec::new();
    for name in &tables {
        let reason = if name == "cover_objects" || name == "object_uploads" {
            Some(
                "transient Worker bookkeeping omitted; re-derivable from cover_url/book_files/tracks"
                    .to_string(),
            )
        } else if name == "processor_heartbeats" {
            Some("ephemeral processor runtime state not migrated".to_string())
        } else if is_internal_d1_table(name) {
            Some("internal Cloudflare D1 table ignored".to_string())
        } else {
            None
        };
        if let Some(reason) = reason {
            let count = connection
                .query_row(&format!("SELECT COUNT(*) FROM \"{name}\""), [], |row| {
                    row.get::<_, i64>(0)
                })
                .map_err(|_| format!("could not count source table {name}"))?;
            excluded_tables.push(ExcludedTableReport {
                table: name.clone(),
                source_rows: count.max(0) as usize,
                reason,
            });
        }
    }

    let mut missing_references: Vec<String> = Vec::new();
    let id_sets: BTreeMap<&str, BTreeSet<String>> =
        [("series", "series"), ("book", "books"), ("cd", "cds")]
            .iter()
            .map(|(item_type, table)| {
                let ids: BTreeSet<String> = permanent_rows
                    .get(*table)
                    .map(|rows| {
                        rows.iter()
                            .filter_map(|row| row.get("id").map(value_key))
                            .collect()
                    })
                    .unwrap_or_default();
                (*item_type, ids)
            })
            .collect();
    if let Some(grand_rows) = permanent_rows.get("grand_series_items") {
        for row in grand_rows {
            let item_type = row.text("item_type").unwrap_or_default();
            let Some(expected_ids) = id_sets.get(item_type.as_str()) else {
                missing_references.push(format!(
                    "grand_series_items has unknown item_type {item_type}"
                ));
                continue;
            };
            if let Some(item_id) = row.get("item_id") {
                if !expected_ids.contains(&value_key(item_id)) {
                    missing_references.push(format!(
                        "grand_series_items item_type={item_type} item_id={} has no matching row",
                        value_key(item_id)
                    ));
                }
            }
        }
    }
    missing_references.extend(foreign_key_details.iter().cloned());

    let mut warnings: Vec<String> = Vec::new();
    let settings_rows = permanent_rows
        .get("settings")
        .map(|rows| rows.len())
        .unwrap_or(0);
    if settings_rows > 0 {
        warnings.push(
            "settings were copied verbatim, including narou.* keys and any secrets present; review and rotate secrets before sharing or deploying the target database"
                .to_string(),
        );
    }
    if audio_stats.requeued_active > 0 {
        warnings.push(
            "active audio jobs were requeued with attempt_count reset and leases cleared; previous processor leases are invalidated and must not be trusted"
                .to_string(),
        );
    }
    if multipart_stats.dropped_inflight > 0 {
        warnings.push(
            "in-flight multipart uploads (pending/uploading) were omitted; affected clients must re-upload those objects"
                .to_string(),
        );
    }
    if tables.contains("cover_objects") || tables.contains("object_uploads") {
        warnings.push(
            "cover_objects and object_uploads were omitted as transient Worker bookkeeping; they are re-derivable from cover_url/book_files/tracks"
                .to_string(),
        );
    }
    if excluded_tables
        .iter()
        .any(|entry| is_internal_d1_table(&entry.table))
    {
        warnings
            .push("internal Cloudflare D1 tables present in the export were ignored".to_string());
    }
    if !audio_present {
        warnings
            .push("audio_jobs table is absent from the export; treating it as empty".to_string());
    }
    if !multipart_present {
        warnings.push(
            "multipart_uploads table is absent from the export; treating it as empty".to_string(),
        );
    }
    warnings.push(
        "media objects keep their existing Wasabi object keys verbatim; no media was listed, downloaded, uploaded, or deleted"
            .to_string(),
    );

    Ok(Plan {
        fingerprint,
        target_schema_version,
        permanent_columns,
        permanent_rows,
        insert_columns,
        audio_present,
        audio_columns,
        audio_insert_columns,
        audio_rows,
        multipart_present,
        multipart_columns,
        multipart_insert_columns,
        multipart_rows: multipart_migrated,
        audio_stats,
        multipart_stats,
        excluded_tables,
        warnings,
        hashes,
        audio_hash,
        multipart_hash,
        source_integrity,
        foreign_key_details,
        missing_references,
    })
}

fn report_from_plan(options: &ReverseOptions, plan: &Plan) -> ReverseReport {
    let mut tables: Vec<TableReport> = Vec::new();
    for table in PERMANENT_TABLES {
        let count = plan
            .permanent_rows
            .get(*table)
            .map(|rows| rows.len())
            .unwrap_or(0);
        tables.push(TableReport {
            table: (*table).to_string(),
            source_rows: count,
            migrated_rows: count,
            excluded_rows: 0,
            reason: None,
        });
    }
    tables.push(TableReport {
        table: AUDIO_JOBS_TABLE.to_string(),
        source_rows: plan.audio_stats.total,
        migrated_rows: plan.audio_rows.len(),
        excluded_rows: 0,
        reason: if plan.audio_stats.requeued_active > 0 {
            Some(
                "active jobs requeued with attempt_count reset and leases cleared; old leases invalidated"
                    .to_string(),
            )
        } else if !plan.audio_present {
            Some("audio_jobs absent from export; treated as empty".to_string())
        } else {
            None
        },
    });
    let multipart_source = plan.multipart_stats.migrated + plan.multipart_stats.dropped_inflight;
    tables.push(TableReport {
        table: MULTIPART_TABLE.to_string(),
        source_rows: multipart_source,
        migrated_rows: plan.multipart_stats.migrated,
        excluded_rows: plan.multipart_stats.dropped_inflight,
        reason: if plan.multipart_stats.dropped_inflight > 0 {
            Some("pending/uploading rows omitted; clients must re-upload those objects".to_string())
        } else if !plan.multipart_present {
            Some("multipart_uploads absent from export; treated as empty".to_string())
        } else {
            None
        },
    });

    let mut content_verification: BTreeMap<String, String> = plan.hashes.clone();
    content_verification.insert(AUDIO_JOBS_TABLE.to_string(), plan.audio_hash.clone());
    content_verification.insert(MULTIPART_TABLE.to_string(), plan.multipart_hash.clone());

    ReverseReport {
        mode: if options.apply {
            "apply".to_string()
        } else {
            "dry-run".to_string()
        },
        source_export: options.d1_export.display().to_string(),
        source_fingerprint: plan.fingerprint.clone(),
        target_sqlite: options.target_sqlite.display().to_string(),
        target_existing_status: if options.target_sqlite.exists() {
            "exists".to_string()
        } else {
            "absent".to_string()
        },
        schema_version: plan.target_schema_version,
        tables,
        excluded_tables: plan.excluded_tables.clone(),
        integrity: IntegrityReport {
            source_integrity: plan.source_integrity.clone(),
            source_foreign_key_violations: plan.foreign_key_details.len(),
            target_integrity: if options.apply {
                "not_checked".to_string()
            } else {
                "not_applicable_dry_run".to_string()
            },
            target_foreign_key_violations: 0,
            missing_references: plan.missing_references.clone(),
        },
        audio_jobs: plan.audio_stats.clone(),
        multipart: plan.multipart_stats.clone(),
        media_transfer: "none".to_string(),
        content_verification,
        already_applied: false,
        rollback: ROLLBACK_INSTRUCTIONS.to_string(),
        rollback_instructions: ROLLBACK_INSTRUCTIONS.to_string(),
        warnings: plan.warnings.clone(),
    }
}

fn count_table(connection: &Connection, table: &str) -> Result<i64, String> {
    connection
        .query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |row| {
            row.get(0)
        })
        .map_err(|_| format!("could not count table {table}"))
}

fn projected_rows(
    connection: &Connection,
    table: &str,
    desired_columns: &[String],
) -> Result<Vec<RowData>, String> {
    let (_columns, rows) = read_rows(connection, table)
        .map_err(|_| format!("could not read table {table} for verification"))?;
    let mut projected = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut values = Vec::with_capacity(desired_columns.len());
        for column in desired_columns {
            match row.get(column) {
                Some(value) => values.push(value.clone()),
                None => {
                    return Err(format!(
                        "table {table} is missing expected column {column} during verification"
                    ));
                }
            }
        }
        projected.push(RowData {
            columns: desired_columns.to_vec(),
            values,
        });
    }
    Ok(projected)
}

fn verify_database_file(path: &Path, plan: &Plan) -> Result<u32, String> {
    let connection = Connection::open(path)
        .map_err(|_| format!("could not open database {}", path.display()))?;
    let version: u32 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|_| "could not read schema version during verification".to_string())?;
    if version != plan.target_schema_version {
        return Err(format!(
            "schema version mismatch: expected {}, found {version}",
            plan.target_schema_version
        ));
    }
    let integrity = integrity_check(&connection)?;
    if integrity != "ok" {
        return Err(format!("integrity_check failed: {integrity}"));
    }
    let fk_details = foreign_key_violation_details(&connection)?;
    if !fk_details.is_empty() {
        return Err(format!(
            "foreign_key_check found {} violations",
            fk_details.len()
        ));
    }
    for table in PERMANENT_TABLES {
        let expected = plan
            .permanent_rows
            .get(*table)
            .map(|rows| rows.len() as i64)
            .unwrap_or(0);
        let actual = count_table(&connection, table)?;
        if actual != expected {
            return Err(format!(
                "row count mismatch for {table}: expected {expected}, found {actual}"
            ));
        }
        let desired = &plan.permanent_columns[*table];
        let projected = projected_rows(&connection, table, desired)?;
        let actual_hash = hash_rows(desired, &projected);
        if actual_hash != plan.hashes[*table] {
            return Err(format!("content hash mismatch for table {table}"));
        }
    }
    let audio_actual = count_table(&connection, AUDIO_JOBS_TABLE)?;
    if audio_actual != plan.audio_rows.len() as i64 {
        return Err(format!(
            "row count mismatch for audio_jobs: expected {}, found {audio_actual}",
            plan.audio_rows.len()
        ));
    }
    let audio_projected = projected_rows(&connection, AUDIO_JOBS_TABLE, &plan.audio_columns)?;
    if hash_rows_excluding(&plan.audio_columns, &audio_projected, &["updated_at"])
        != plan.audio_hash
    {
        return Err("content hash mismatch for table audio_jobs".to_string());
    }
    let multipart_actual = count_table(&connection, MULTIPART_TABLE)?;
    if multipart_actual != plan.multipart_rows.len() as i64 {
        return Err(format!(
            "row count mismatch for multipart_uploads: expected {}, found {multipart_actual}",
            plan.multipart_rows.len()
        ));
    }
    let multipart_projected =
        projected_rows(&connection, MULTIPART_TABLE, &plan.multipart_columns)?;
    if hash_rows(&plan.multipart_columns, &multipart_projected) != plan.multipart_hash {
        return Err("content hash mismatch for table multipart_uploads".to_string());
    }

    let has_sequence: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence')",
            [],
            |row| row.get(0),
        )
        .map_err(|_| "could not inspect sqlite_sequence during verification".to_string())?;
    if has_sequence {
        let mut statement = connection
            .prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%AUTOINCREMENT%'",
            )
            .map_err(|_| "could not inspect AUTOINCREMENT tables during verification".to_string())?;
        let names = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|_| "could not inspect AUTOINCREMENT tables during verification".to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| {
                "could not inspect AUTOINCREMENT tables during verification".to_string()
            })?;
        drop(statement);
        for name in names {
            let infos = table_column_info(&connection, &name)?;
            if !infos.iter().any(|column| column.name == "id") {
                continue;
            }
            let max_id: Option<i64> = connection
                .query_row(&format!("SELECT MAX(id) FROM \"{name}\""), [], |row| {
                    row.get(0)
                })
                .map_err(|_| format!("could not compute max id for {name}"))?;
            if let Some(max_id) = max_id {
                let seq: Option<i64> = connection
                    .query_row(
                        "SELECT seq FROM sqlite_sequence WHERE name = ?1",
                        [name.as_str()],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|_| {
                        "could not read sqlite_sequence during verification".to_string()
                    })?;
                match seq {
                    Some(seq) if seq >= max_id => {}
                    _ => {
                        return Err(format!(
                            "sqlite_sequence for {name} is behind max(id) during verification"
                        ));
                    }
                }
            }
        }
    }
    Ok(version)
}

fn insert_rows(
    transaction: &Transaction,
    table: &str,
    columns: &[String],
    rows: &[RowData],
) -> Result<(), String> {
    if rows.is_empty() {
        return Ok(());
    }
    if columns.is_empty() {
        return Err(format!("table {table} has no migratable columns"));
    }
    let column_sql = columns
        .iter()
        .map(|column| format!("\"{column}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = (1..=columns.len())
        .map(|index| format!("?{index}"))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!("INSERT INTO \"{table}\" ({column_sql}) VALUES ({placeholders})");
    let mut statement = transaction
        .prepare(&sql)
        .map_err(|error| format!("could not prepare insert for {table}: {error}"))?;
    for row in rows {
        let values: Vec<Value> = columns
            .iter()
            .map(|column| row.get(column).cloned().unwrap_or(Value::Null))
            .collect();
        statement
            .execute(params_from_iter(values.iter()))
            .map_err(|error| format!("could not copy row into {table}: {error}"))?;
    }
    Ok(())
}

fn build_staging(staging_path: &Path, plan: &Plan) -> Result<u32, String> {
    let staging_text = staging_path.to_string_lossy().to_string();
    {
        let db = crate::db::Db::new(&staging_text)
            .map_err(|error| format!("could not initialise staging database: {error}"))?;
        let mut connection = db.0.lock();
        let transaction = connection
            .transaction()
            .map_err(|error| format!("could not start target transaction: {error}"))?;
        for table in PERMANENT_TABLES {
            let rows = plan.permanent_rows.get(*table).cloned().unwrap_or_default();
            let columns = &plan.insert_columns[*table];
            if *table == "grand_series_items" {
                let series_rows: Vec<RowData> = rows
                    .iter()
                    .filter(|row| row.text("item_type").as_deref() == Some("series"))
                    .cloned()
                    .collect();
                insert_rows(&transaction, table, columns, &series_rows)?;
                continue;
            }
            if *table == "storage_locations" {
                let mut sorted = rows.clone();
                sorted.sort_by_key(|row| match row.get("id") {
                    Some(Value::Integer(value)) => *value,
                    _ => 0,
                });
                insert_rows(&transaction, table, columns, &sorted)?;
            } else {
                insert_rows(&transaction, table, columns, &rows)?;
            }
            if *table == "cds" {
                if let Some(grand_rows) = plan.permanent_rows.get("grand_series_items") {
                    let deferred: Vec<RowData> = grand_rows
                        .iter()
                        .filter(|row| row.text("item_type").as_deref() != Some("series"))
                        .cloned()
                        .collect();
                    insert_rows(
                        &transaction,
                        "grand_series_items",
                        &plan.insert_columns["grand_series_items"],
                        &deferred,
                    )?;
                }
            }
        }
        insert_rows(
            &transaction,
            AUDIO_JOBS_TABLE,
            &plan.audio_insert_columns,
            &plan.audio_rows,
        )?;
        insert_rows(
            &transaction,
            MULTIPART_TABLE,
            &plan.multipart_insert_columns,
            &plan.multipart_rows,
        )?;
        transaction
            .commit()
            .map_err(|error| format!("could not commit target transaction: {error}"))?;
        let _ = connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    verify_database_file(staging_path, plan)
}

fn unique_staging_path(target: &Path) -> PathBuf {
    for attempt in 0..100_u32 {
        let candidate = PathBuf::from(format!(
            "{}.reverse-staging-{}-{}-{}.tmp",
            target.display(),
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0),
            attempt
        ));
        if !candidate.exists() {
            return candidate;
        }
    }
    PathBuf::from(format!(
        "{}.reverse-staging-{}.tmp",
        target.display(),
        std::process::id()
    ))
}

fn cleanup_staging(staging_path: &Path) {
    let _ = fs::remove_file(staging_path);
    let _ = fs::remove_file(format!("{}-wal", staging_path.display()));
    let _ = fs::remove_file(format!("{}-shm", staging_path.display()));
    let _ = fs::remove_file(format!("{}-journal", staging_path.display()));
}

fn sidecar_counts(plan: &Plan) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for table in PERMANENT_TABLES {
        counts.insert(
            (*table).to_string(),
            plan.permanent_rows
                .get(*table)
                .map(|rows| rows.len())
                .unwrap_or(0),
        );
    }
    counts.insert(AUDIO_JOBS_TABLE.to_string(), plan.audio_rows.len());
    counts.insert(MULTIPART_TABLE.to_string(), plan.multipart_rows.len());
    counts
}

/// Run a reverse migration. Dry runs only read the export and never create
/// or modify the target or a sidecar state file; a report is written only
/// when one was requested explicitly. Apply runs build a verified staging
/// database next to the target and rename it into place atomically.
pub fn run_reverse(options: &ReverseOptions) -> Result<ReverseReport, String> {
    if options.d1_export == options.target_sqlite {
        return Err(
            "target SQLite path must differ from the D1 export path; refusing to overwrite the export"
                .to_string(),
        );
    }
    let state_path = options.effective_state_path();
    if state_path == options.target_sqlite || state_path == options.d1_export {
        return Err("state path must differ from the target and export paths".to_string());
    }
    if let Some(report_path) = &options.report_path {
        if *report_path == options.target_sqlite || *report_path == options.d1_export {
            return Err("report path must differ from the target and export paths".to_string());
        }
    }

    let plan = build_plan(&options.d1_export)?;
    let mut report = report_from_plan(options, &plan);

    if plan.source_integrity != "ok" || !plan.missing_references.is_empty() {
        let message = if plan.source_integrity != "ok" {
            format!(
                "source integrity_check failed: {}; refusing to migrate",
                plan.source_integrity
            )
        } else if !plan.foreign_key_details.is_empty() {
            format!(
                "source foreign key violations detected ({}): {}; refusing to migrate",
                plan.foreign_key_details.len(),
                plan.foreign_key_details.join("; ")
            )
        } else {
            format!(
                "missing references detected: {}; refusing to migrate",
                plan.missing_references.join("; ")
            )
        };
        if let Some(report_path) = options.effective_report_path() {
            let _ = write_json_atomic(&report_path, &report);
        }
        return Err(message);
    }

    if !options.apply {
        if let Some(report_path) = &options.report_path {
            write_json_atomic(report_path, &report)?;
        }
        return Ok(report);
    }

    if options.target_sqlite.exists() {
        let sidecar = if state_path.exists() {
            let bytes = fs::read(&state_path)
                .map_err(|_| format!("could not read state file {}", state_path.display()))?;
            let parsed: ReverseSidecar = serde_json::from_slice(&bytes).map_err(|_| {
                format!(
                    "target already exists and the state file {} is not a valid reverse-migration sidecar; refusing to overwrite",
                    state_path.display()
                )
            })?;
            Some(parsed)
        } else {
            None
        };
        match sidecar {
            Some(sidecar) if sidecar.source_fingerprint == plan.fingerprint => {
                match verify_database_file(&options.target_sqlite, &plan) {
                    Ok(version) => {
                        report.already_applied = true;
                        report.target_existing_status = "already_applied".to_string();
                        report.schema_version = version;
                        report.integrity.target_integrity = "ok".to_string();
                        if let Some(report_path) = options.effective_report_path() {
                            write_json_atomic(&report_path, &report)?;
                        }
                        return Ok(report);
                    }
                    Err(reason) => {
                        return Err(format!(
                            "target already exists for this export fingerprint but failed verification ({reason}); refusing to overwrite"
                        ));
                    }
                }
            }
            _ => {
                return Err(
                    "target already exists and does not match this export; refusing to overwrite. \
                     Point --sqlite at a new path or remove the existing target deliberately."
                        .to_string(),
                );
            }
        }
    }

    if let Some(parent) = options.target_sqlite.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|_| format!("could not create target directory {}", parent.display()))?;
        }
    }
    let staging_path = unique_staging_path(&options.target_sqlite);
    let version = match build_staging(&staging_path, &plan) {
        Ok(version) => version,
        Err(error) => {
            cleanup_staging(&staging_path);
            return Err(error);
        }
    };
    if let Err(error) = fs::rename(&staging_path, &options.target_sqlite) {
        cleanup_staging(&staging_path);
        return Err(format!(
            "could not rename staging database into place: {error}"
        ));
    }

    let mut content_verification = plan.hashes.clone();
    content_verification.insert(AUDIO_JOBS_TABLE.to_string(), plan.audio_hash.clone());
    content_verification.insert(MULTIPART_TABLE.to_string(), plan.multipart_hash.clone());
    let sidecar = ReverseSidecar {
        source_fingerprint: plan.fingerprint.clone(),
        target_sqlite: options.target_sqlite.display().to_string(),
        schema_version: version,
        timestamp: now_timestamp(),
        counts: sidecar_counts(&plan),
        content_verification,
    };
    if let Err(error) = write_json_atomic(&state_path, &sidecar) {
        let _ = fs::remove_file(&options.target_sqlite);
        return Err(format!(
            "target database was built but the sidecar state file could not be written ({error}); the unverified target was removed"
        ));
    }

    report.schema_version = version;
    report.integrity.target_integrity = "ok".to_string();
    if let Some(report_path) = options.effective_report_path() {
        write_json_atomic(&report_path, &report)?;
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    const FAKE_SECRET: &str = "FAKE_SECRET_VALUE_12345";

    fn temp_root(label: &str) -> PathBuf {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "dantalian-reverse-{label}-{}-{suffix}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("fixture directory");
        root
    }

    fn sql_literal(value: &Value) -> String {
        match value {
            Value::Null => "NULL".to_string(),
            Value::Integer(value) => value.to_string(),
            Value::Real(value) => format!("{value:?}"),
            Value::Text(value) => format!("'{}'", value.replace('\'', "''")),
            Value::Blob(value) => format!("X'{}'", hex(value)),
        }
    }

    #[derive(Default)]
    struct FixtureOpts {
        invalid_fk: bool,
        omit_table: Option<String>,
        omit_transient: bool,
    }

    fn build_fixture(root: &Path, opts: &FixtureOpts) -> PathBuf {
        let canonical = root.join("canonical.db");
        {
            let db = crate::db::Db::new(canonical.to_str().unwrap()).expect("canonical db");
            let conn = db.0.lock();
            conn.execute_batch(
                r#"
                INSERT INTO series (id, name) VALUES (1, 'Series One');
                INSERT INTO authors (id, name) VALUES (1, 'Author One'), (2, 'Author Two');
                INSERT INTO storage_locations (id, name, parent_id) VALUES (1, 'Shelf A', NULL), (2, 'Shelf B', 1);
                INSERT INTO labels (id, name) VALUES (1, 'Label A');
                INSERT INTO books (id, title, cover_url, series_id, series_number, storage_location_id, label_id)
                    VALUES (10, 'Fixture Book', 'cover.jpg', 1, 9007199254740993, 1, 1);
                INSERT INTO cds (id, title, cover_url, parent_book_id, series_id)
                    VALUES (20, 'Fixture CD', 'cd.jpg', 10, 1);
                INSERT INTO grand_series (id, name) VALUES (1, 'Group');
                INSERT INTO grand_series_items (grand_series_id, item_type, item_id)
                    VALUES (1, 'series', 1), (1, 'book', 10), (1, 'cd', 20);
                INSERT INTO book_files (id, book_id, file_hash, file_name, created_at)
                    VALUES (1, 10, 'abc123.epub', 'book.epub', '2024-01-01');
                INSERT INTO book_authors (book_id, author_id, sort_order) VALUES (10, 1, 0);
                INSERT INTO copies (id, book_id, copy_type, location, notes)
                    VALUES (1, 10, 'physical', NULL, NULL);
                INSERT INTO borrowers (id, name, notes) VALUES (1, 'Borrower One', NULL);
                INSERT INTO lending_history (id, copy_id, borrower_id, lent_date, due_date, returned_date, notes)
                    VALUES (1, 1, 1, '2024-01-01', NULL, NULL, NULL);
                INSERT INTO settings (key, value) VALUES
                    ('narou.token', 'FAKE_SECRET_VALUE_12345'),
                    ('site.title', 'Fixture');
                INSERT INTO tracks (id, book_id, cd_id, disc_number, track_number, title, duration, file_hash, file_name)
                    VALUES (30, 10, 20, 1, 1, 'Track One', NULL, 'trackhash.mp3', 'track.mp3');
                INSERT INTO playlists (id, name, description, cover_cd_id, created_at, updated_at)
                    VALUES (1, 'Playlist One', NULL, 20, '2024-01-01', '2024-01-01');
                INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (1, 30, 1);
                INSERT INTO cd_authors (cd_id, author_id, sort_order) VALUES (20, 2, 0);
                INSERT INTO track_metadata (track_id, title, cover_data, replay_gain_track_gain_db, raw_size_bytes, custom_json)
                    VALUES (30, 'Track One', X'deadbeef', -1.5, 9007199254740993, '{}');
                INSERT INTO cd_metadata (cd_id, cover_data, replay_gain_album_gain_db)
                    VALUES (20, X'00ff', 2.5);
                INSERT INTO track_authors (track_id, author_id, sort_order) VALUES (30, 1, 0), (30, 2, 1);
                INSERT INTO audio_jobs
                    (id, status, input_object_key, output_object_key, codec, bitrate_kbps, error_summary, owner,
                     created_at, updated_at, idempotency_key, attempt_count, lease_until, started_at, finished_at,
                     next_attempt_at, processor_id, lease_token, provider_job_id, output_size_bytes)
                VALUES
                    ('job-running', 'running', 'audio/in.mp3', 'audio/out-running.opus', 'opus', 192, 'old failure', 'api-token',
                     '1000', '1000', 'idem-running', 3, '9999999999999', '1000', NULL, NULL, 'proc-old', 'LEASESECRET', 'prov-old', NULL),
                    ('job-queued', 'queued', 'audio/in2.mp3', 'audio/out-queued.opus', 'opus', 128, NULL, 'api-token',
                     '1000', '1000', NULL, 2, '1', '900', NULL, '9999999999999', 'proc-old', 'LEASESECRET2', 'prov-old', NULL),
                    ('job-completed', 'completed', 'audio/in3.mp3', 'audio/out-done.opus', 'aac', 192, NULL, 'api-token',
                     '1000', '2000', 'idem-done', 1, NULL, '1000', '2000', NULL, 'proc-old', 'LEASESECRET3', 'prov-3', 456),
                    ('job-failed', 'failed', 'audio/in4.mp3', 'audio/out-failed.opus', 'opus', 96, 'boom', 'api-token',
                     '1000', '3000', NULL, 3, NULL, '1000', '3000', NULL, 'proc-old', NULL, 'prov-4', NULL);
                INSERT INTO multipart_uploads
                    (id, provider_upload_id, object_key, object_kind, expected_size, content_type, status, owner, created_at)
                VALUES
                    ('mp-pending', 'prov-pending', 'epubs/pending.epub', 'epub', '111', 'application/epub+zip', 'pending', 'api-token', '1000'),
                    ('mp-uploading', 'prov-uploading', 'epubs/uploading.epub', 'epub', '222', 'application/epub+zip', 'uploading', 'api-token', '1000'),
                    ('mp-finalized', 'prov-final', 'epubs/final.epub', 'epub', '333', 'application/epub+zip', 'finalized', 'api-token', '1000'),
                    ('mp-aborted', 'prov-aborted', 'epubs/aborted.epub', 'audio', '444', 'audio/mpeg', 'aborted', 'api-token', '1000');
                INSERT INTO processor_heartbeats (processor_id, last_seen_at, last_claim_at, last_error_at, last_job_id, version)
                    VALUES ('proc-old', '1000', '1000', NULL, 'job-running', '1');
                "#,
            )
            .expect("canonical fixture rows");
            if opts.invalid_fk {
                conn.execute_batch(
                    "PRAGMA foreign_keys = OFF; UPDATE books SET series_id = 999 WHERE id = 10;",
                )
                .expect("break fixture fk");
            }
        }

        let conn = Connection::open(&canonical).expect("reopen canonical");
        let mut out = String::from("PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n");
        let schema_rows: Vec<(String, String, String)> = {
            let mut statement = conn
                .prepare(
                    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name",
                )
                .expect("schema query");
            let rows = statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .expect("schema rows")
                .collect::<Result<Vec<_>, _>>()
                .expect("schema collect");
            rows
        };
        for (_kind, name, sql) in &schema_rows {
            if opts.omit_table.as_deref() == Some(name.as_str()) {
                continue;
            }
            if let Some(omit) = &opts.omit_table {
                if sql.to_ascii_lowercase().contains(&format!("on {omit}"))
                    || sql.to_ascii_lowercase().contains(&format!("index {omit}"))
                {
                    continue;
                }
            }
            out.push_str(sql);
            out.push_str(";\n");
        }
        let mut dump_tables: Vec<String> = PERMANENT_TABLES
            .iter()
            .rev()
            .map(|t| (*t).to_string())
            .collect();
        dump_tables.push("processor_heartbeats".to_string());
        dump_tables.push(MULTIPART_TABLE.to_string());
        dump_tables.push(AUDIO_JOBS_TABLE.to_string());
        for table in &dump_tables {
            if opts.omit_table.as_deref() == Some(table.as_str()) {
                continue;
            }
            let (columns, rows) = read_rows(&conn, table).expect("dump rows");
            for row in &rows {
                let values: Vec<String> = columns
                    .iter()
                    .map(|column| sql_literal(row.get(column).expect("column value")))
                    .collect();
                out.push_str(&format!(
                    "INSERT INTO \"{table}\" ({}) VALUES ({});\n",
                    columns
                        .iter()
                        .map(|column| format!("\"{column}\""))
                        .collect::<Vec<_>>()
                        .join(", "),
                    values.join(", ")
                ));
            }
        }
        drop(conn);
        if !opts.omit_transient {
            out.push_str(
                r#"
                CREATE TABLE cover_objects (
                    object_key TEXT PRIMARY KEY,
                    book_id INTEGER REFERENCES books(id) ON DELETE SET NULL,
                    content_type TEXT NOT NULL,
                    extension TEXT NOT NULL,
                    expected_size INTEGER NOT NULL,
                    content_sha3_256 TEXT,
                    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'complete')),
                    created_at TEXT NOT NULL
                );
                INSERT INTO cover_objects VALUES ('images/cover.jpg', 10, 'image/jpeg', 'jpg', 123, 'abc', 'complete', '1000');
                CREATE TABLE object_uploads (
                    object_key TEXT PRIMARY KEY,
                    object_kind TEXT NOT NULL CHECK(object_kind IN ('cover', 'epub', 'audio')),
                    entity_id INTEGER NOT NULL,
                    content_type TEXT NOT NULL,
                    extension TEXT NOT NULL,
                    expected_size INTEGER NOT NULL,
                    original_name TEXT,
                    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'complete')),
                    created_at TEXT NOT NULL
                );
                INSERT INTO object_uploads VALUES ('images/cover.jpg', 'cover', 10, 'image/jpeg', 'jpg', 123, 'cover.jpg', 'complete', '1000');
                CREATE TABLE "_cf_KV" (key TEXT PRIMARY KEY, value BLOB);
                INSERT INTO "_cf_KV" VALUES ('fixture-k', X'0102');
                CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT);
                INSERT INTO d1_migrations VALUES (1, '0024_restore_audio_file_names.sql', '1000');
                "#,
            );
        }
        out.push_str("COMMIT;\n");
        let export = root.join("d1-export.sql");
        fs::write(&export, out).expect("write fixture export");
        export
    }

    fn fixture_options(root: &Path, apply: bool) -> ReverseOptions {
        ReverseOptions {
            d1_export: root.join("d1-export.sql"),
            target_sqlite: root.join("target.db"),
            apply,
            report_path: Some(root.join("report.json")),
            state_path: Some(root.join("state.json")),
        }
    }

    #[test]
    fn dry_run_reports_without_creating_target_or_state() {
        let root = temp_root("dry-run");
        let export = build_fixture(&root, &FixtureOpts::default());
        let opts = fixture_options(&root, false);
        assert_eq!(opts.d1_export, export);
        let report = run_reverse(&opts).expect("dry run");
        assert!(!opts.target_sqlite.exists(), "dry run created the target");
        assert!(!opts.effective_state_path().exists(), "dry run wrote state");
        assert!(
            opts.report_path.as_ref().unwrap().exists(),
            "requested report missing"
        );
        assert_eq!(report.mode, "dry-run");
        assert_eq!(report.media_transfer, "none");
        assert_eq!(report.target_existing_status, "absent");
        assert_eq!(report.schema_version, 20);
        assert_eq!(report.source_fingerprint.len(), 64);
        assert_eq!(report.audio_jobs.total, 4);
        assert_eq!(report.audio_jobs.requeued_active, 2);
        assert_eq!(report.audio_jobs.completed, 1);
        assert_eq!(report.audio_jobs.failed, 1);
        assert_eq!(report.multipart.migrated, 2);
        assert_eq!(report.multipart.dropped_inflight, 2);
        let settings = report
            .tables
            .iter()
            .find(|t| t.table == "settings")
            .unwrap();
        assert_eq!(settings.source_rows, 2);
        assert_eq!(settings.migrated_rows, 2);
        let excluded_names: Vec<&str> = report
            .excluded_tables
            .iter()
            .map(|entry| entry.table.as_str())
            .collect();
        for expected in [
            "cover_objects",
            "object_uploads",
            "processor_heartbeats",
            "_cf_KV",
            "d1_migrations",
        ] {
            assert!(
                excluded_names.contains(&expected),
                "missing excluded {expected}"
            );
        }
        assert_eq!(report.content_verification.len(), 23);
        let serialized = serde_json::to_string(&report).expect("report json");
        assert!(
            !serialized.contains(FAKE_SECRET),
            "report leaked a setting value"
        );
        assert!(
            !serialized.contains("LEASESECRET"),
            "report leaked a lease token"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn apply_copies_rows_blobs_and_requeues_active_jobs() {
        let root = temp_root("apply");
        build_fixture(&root, &FixtureOpts::default());
        let opts = fixture_options(&root, true);
        let report = run_reverse(&opts).expect("apply");
        assert!(!report.already_applied);
        assert!(opts.target_sqlite.exists());
        assert!(opts.effective_state_path().exists());
        assert!(opts.report_path.as_ref().unwrap().exists());

        let conn = Connection::open(&opts.target_sqlite).expect("open target");
        assert_eq!(
            conn.query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))
                .unwrap(),
            20
        );
        assert_eq!(integrity_check(&conn).unwrap(), "ok");
        assert!(foreign_key_violation_details(&conn).unwrap().is_empty());
        let series_number: i64 = conn
            .query_row("SELECT series_number FROM books WHERE id = 10", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(series_number, 9007199254740993_i64);
        let cover_data: Vec<u8> = conn
            .query_row(
                "SELECT cover_data FROM track_metadata WHERE track_id = 30",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cover_data, vec![0xde_u8, 0xad, 0xbe, 0xef]);
        let replay: f64 = conn
            .query_row(
                "SELECT replay_gain_track_gain_db FROM track_metadata WHERE track_id = 30",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(replay, -1.5);
        let secret: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'narou.token'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(secret, FAKE_SECRET);
        let seq: i64 = conn
            .query_row(
                "SELECT seq FROM sqlite_sequence WHERE name = 'books'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(seq >= 10);
        assert_eq!(count_table(&conn, "processor_heartbeats").unwrap(), 0);
        let transient_tables: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('cover_objects', 'object_uploads')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(transient_tables, 0);

        for job_id in ["job-running", "job-queued"] {
            let row = conn
                .query_row(
                    "SELECT status, attempt_count, lease_until, lease_token, processor_id, provider_job_id, started_at, finished_at, next_attempt_at, error_summary, updated_at FROM audio_jobs WHERE id = ?1",
                    params![job_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, Option<String>>(2)?,
                            row.get::<_, Option<String>>(3)?,
                            row.get::<_, Option<String>>(4)?,
                            row.get::<_, Option<String>>(5)?,
                            row.get::<_, Option<String>>(6)?,
                            row.get::<_, Option<String>>(7)?,
                            row.get::<_, Option<String>>(8)?,
                            row.get::<_, Option<String>>(9)?,
                            row.get::<_, String>(10)?,
                        ))
                    },
                )
                .unwrap();
            assert_eq!(row.0, "queued", "{job_id}");
            assert_eq!(row.1, 0, "{job_id}");
            assert!(
                row.2.is_none() && row.3.is_none() && row.4.is_none() && row.5.is_none(),
                "{job_id}"
            );
            assert!(
                row.6.is_none() && row.7.is_none() && row.8.is_none() && row.9.is_none(),
                "{job_id}"
            );
            assert_ne!(row.10, "1000", "{job_id}");
        }
        let claimable: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM audio_jobs WHERE status = 'queued' AND attempt_count < ?1 AND (next_attempt_at IS NULL OR CAST(next_attempt_at AS INTEGER) <= CAST(strftime('%s','now') AS INTEGER) * 1000)",
                params![i64::MAX],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(claimable, 2);
        let completed: (String, i64, Option<String>) = conn
            .query_row(
                "SELECT status, attempt_count, finished_at FROM audio_jobs WHERE id = 'job-completed'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(completed.0, "completed");
        assert_eq!(completed.1, 1);
        assert_eq!(completed.2.as_deref(), Some("2000"));

        for (id, expected) in [
            ("mp-finalized", true),
            ("mp-aborted", true),
            ("mp-pending", false),
            ("mp-uploading", false),
        ] {
            let present: i64 = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM multipart_uploads WHERE id = ?1)",
                    params![id],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(present == 1, expected, "{id}");
        }
        drop(conn);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rerun_is_already_applied_and_modified_export_is_rejected() {
        let root = temp_root("rerun");
        build_fixture(&root, &FixtureOpts::default());
        let opts = fixture_options(&root, true);
        run_reverse(&opts).expect("first apply");
        let before = fs::read(&opts.target_sqlite).expect("target bytes");
        let second = run_reverse(&opts).expect("second apply");
        assert!(second.already_applied);
        assert_eq!(second.target_existing_status, "already_applied");
        assert_eq!(
            fs::read(&opts.target_sqlite).expect("target bytes 2"),
            before
        );

        let modified = root.join("modified.sql");
        let text = fs::read_to_string(&opts.d1_export).expect("export text");
        fs::write(&modified, text.replace("Fixture Book", "Modified Book"))
            .expect("modified export");
        let mut modified_opts = opts.clone();
        modified_opts.d1_export = modified;
        let error = run_reverse(&modified_opts).expect_err("modified export must be rejected");
        assert!(error.contains("refusing to overwrite"), "{error}");
        assert_eq!(
            fs::read(&opts.target_sqlite).expect("target bytes 3"),
            before
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unrelated_existing_target_is_rejected_without_modification() {
        let root = temp_root("unrelated");
        build_fixture(&root, &FixtureOpts::default());
        let opts = fixture_options(&root, true);
        fs::write(&opts.target_sqlite, b"not a database").expect("unrelated target");
        let error = run_reverse(&opts).expect_err("unrelated target must be rejected");
        assert!(error.contains("refusing to overwrite"), "{error}");
        assert_eq!(
            fs::read(&opts.target_sqlite).expect("target bytes"),
            b"not a database".to_vec()
        );
        assert!(!opts.effective_state_path().exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn invalid_foreign_key_is_detected_and_rejected_in_dry_run() {
        let root = temp_root("invalid-fk");
        build_fixture(
            &root,
            &FixtureOpts {
                invalid_fk: true,
                ..FixtureOpts::default()
            },
        );
        let opts = fixture_options(&root, false);
        let error = run_reverse(&opts).expect_err("invalid fk must be rejected");
        assert!(error.contains("foreign key"), "{error}");
        assert!(!opts.target_sqlite.exists());
        let report_path = opts.report_path.clone().unwrap();
        assert!(
            report_path.exists(),
            "failure report should be written when requested"
        );
        let value: serde_json::Value =
            serde_json::from_slice(&fs::read(&report_path).expect("report bytes"))
                .expect("report json");
        assert!(
            value["integrity"]["source_foreign_key_violations"]
                .as_u64()
                .unwrap_or(0)
                >= 1
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_permanent_table_is_an_error() {
        let root = temp_root("missing-table");
        build_fixture(
            &root,
            &FixtureOpts {
                omit_table: Some("settings".to_string()),
                ..FixtureOpts::default()
            },
        );
        let opts = fixture_options(&root, false);
        let error = run_reverse(&opts).expect_err("missing settings must fail");
        assert!(error.contains("settings"), "{error}");
        assert!(error.contains("missing"), "{error}");
        assert!(!opts.target_sqlite.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn optional_transient_tables_may_be_absent() {
        let root = temp_root("optional-transient");
        build_fixture(
            &root,
            &FixtureOpts {
                omit_transient: true,
                ..FixtureOpts::default()
            },
        );
        let opts = fixture_options(&root, true);
        let report = run_reverse(&opts).expect("apply without transient tables");
        assert!(opts.target_sqlite.exists());
        assert!(
            report
                .excluded_tables
                .iter()
                .all(|entry| entry.table != "cover_objects"),
            "absent transient table must not be reported as excluded"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn dangerous_export_statements_are_rejected() {
        let root = temp_root("rejected-statements");
        let cases: Vec<(&str, &str)> = vec![
            ("ATTACH DATABASE 'x.db' AS x;", "forbidden"),
            ("PRAGMA writable_schema = ON;", "only PRAGMA"),
            ("VACUUM;", "forbidden"),
            ("DROP TABLE books;", "unexpected"),
            ("UPDATE books SET title = 'x';", "unexpected"),
            ("SELECT load_extension('evil');", "LOAD_EXTENSION"),
        ];
        for (index, (sql, needle)) in cases.iter().enumerate() {
            let path = root.join(format!("bad-{index}.sql"));
            fs::write(&path, sql).expect("bad export");
            let error = load_d1_export(&path).expect_err("dangerous statement must be rejected");
            assert!(error.contains(needle), "{sql} -> {error}");
        }
        let ok_path = root.join("ok.sql");
        fs::write(
            &ok_path,
            "PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\nCREATE TABLE t (id INTEGER);\nINSERT INTO t VALUES (1);\nCOMMIT;\n",
        )
        .expect("ok export");
        let conn = load_d1_export(&ok_path).expect("allowed statements load");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM t", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn splitter_handles_strings_and_trigger_bodies() {
        let sql = "INSERT INTO t VALUES ('a;b');\nCREATE TRIGGER tr AFTER INSERT ON t BEGIN\nSELECT 1;\nSELECT 2;\nEND;\nINSERT INTO t VALUES ('c');";
        let statements = split_sql_statements(sql);
        let non_empty: Vec<&String> = statements.iter().filter(|s| !s.trim().is_empty()).collect();
        assert_eq!(non_empty.len(), 3);
        assert!(non_empty[2].contains("'c'"));
    }
}
