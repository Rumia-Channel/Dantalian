pub mod amazon;
pub mod dlsite;
pub mod narou;
pub mod ndl_authority;
pub mod ndl_rate_limit;
pub mod ndl_search;
pub mod open_library;
pub mod server_config;
#[cfg(feature = "native")]
pub mod server_tasks;

#[cfg(feature = "native")]
pub mod adapters;
#[cfg(feature = "native")]
pub mod api;
pub mod application;
#[cfg(feature = "audio-codec")]
pub mod audio_codec;
#[cfg(feature = "native")]
pub mod audio_encoding;
#[cfg(feature = "audio-preprocessor")]
pub mod audio_preprocessor;
#[cfg(feature = "native")]
pub mod auth;
#[cfg(feature = "native")]
pub mod backup;
#[cfg(feature = "native")]
pub mod db;
#[cfg(feature = "native")]
mod db_models;
pub mod domain;
#[cfg(feature = "native")]
mod external;
#[cfg(feature = "native")]
pub mod http_security;
#[cfg(feature = "native")]
pub mod media_sync;
#[cfg(feature = "native")]
pub mod migration_reverse;
pub mod ports;

#[cfg(feature = "native")]
use reqwest::Client;
#[cfg(feature = "native")]
use std::sync::Arc;
#[cfg(feature = "native")]
use tokio::sync::Notify;

#[cfg(feature = "native")]
#[derive(Clone)]
pub struct AppState {
    pub db: db::Db,
    pub client: Client,
    pub client_ipv4: Client,
    pub images_dir: Arc<String>,
    pub audio_dir: Arc<String>,
    pub audio_encoding_notify: Arc<Notify>,
    pub epubs_dir: Arc<String>,
    pub uploads_dir: Arc<String>,
    pub object_storage: Arc<adapters::media_storage::MediaStorage>,
    pub discogs_token: String,
    pub musicbrainz_contact: String,
    pub auth: auth::AuthConfig,
    pub profile: server_config::RuntimeProfile,
    pub server_options: Option<Arc<server_config::ServerOptions>>,
}

#[cfg(feature = "native")]
impl AppState {
    pub fn is_server(&self) -> bool {
        self.profile.is_server()
    }

    pub fn server_options(&self) -> Option<&server_config::ServerOptions> {
        self.server_options.as_deref()
    }
}
