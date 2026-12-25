pub mod audio_jobs;
pub mod authors;
mod book_files;
pub mod books;
pub mod borrowers;
pub mod cd_metadata;
pub mod cds;
pub mod copies;
pub mod labels;
pub mod multipart_uploads;
pub mod narou_retirement;
pub mod playlists;
pub mod reader_navigation;
pub mod schema;
pub mod series;
pub mod settings;
pub mod storage_locations;
pub mod track_authors;
pub mod track_metadata;
pub mod track_metadata_search;
mod track_metadata_update;
pub mod tracks;

pub use crate::db_models::*;
use parking_lot::Mutex;
use rusqlite::Connection;
use std::sync::Arc;

#[derive(Clone)]
pub struct Db(pub Arc<Mutex<Connection>>);
