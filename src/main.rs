#![cfg(feature = "native")]

mod epub;

use axum::{
    Router,
    http::{HeaderValue, header},
    response::{Html, IntoResponse},
    routing::get,
};
use dantalian::adapters::{
    media_storage::MediaStorage, native_object_storage::NativeObjectStorage,
    s3_object_storage::S3ObjectStorage,
};
use dantalian::db::Db;
use dantalian::server_config::{
    RuntimeProfile, S3Config, ServerOptions, StorageBackend, cleanup_cache_dir,
};
use dantalian::{AppState, api, audio_encoding, backup, media_sync, server_tasks};
use reqwest::Client;
use std::net::{IpAddr, Ipv4Addr};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tower_http::services::{ServeDir, ServeFile};
use tracing_subscriber::EnvFilter;

const ASSET_VERSION: &str = env!("ASSET_VERSION");
const GENERATED_LICENSE_HTML: &str = include_str!(concat!(env!("OUT_DIR"), "/licenses.html"));

async fn serve_app_shell() -> impl IntoResponse {
    (
        [
            (header::CACHE_CONTROL.as_str(), "no-cache"),
            ("x-dantalian-asset-version", ASSET_VERSION),
        ],
        Html(include_str!("../static/index.html").replace("ASSET_VERSION", ASSET_VERSION)),
    )
}

async fn serve_licenses() -> Html<String> {
    Html(GENERATED_LICENSE_HTML.to_owned())
}

async fn serve_sw() -> impl IntoResponse {
    let body = include_str!("../static/sw.js").replace("ASSET_VERSION", ASSET_VERSION);
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/javascript; charset=utf-8"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
        ],
        body,
    )
}

fn load_env_files() {
    dotenvy::dotenv().ok();
    if let Ok(path) = std::env::var("DANTALIAN_ENV_FILE") {
        let path = path.trim();
        if !path.is_empty() && Path::new(path).is_file() {
            if let Err(error) = dotenvy::from_path(path) {
                eprintln!("DANTALIAN_ENV_FILE の読み込みに失敗しました: {error}");
            }
        }
    }
}

async fn wait_for_shutdown() {
    #[cfg(unix)]
    {
        let mut terminate =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(signal) => signal,
                Err(error) => {
                    tracing::warn!("SIGTERM handler could not be installed: {error}");
                    let _ = tokio::signal::ctrl_c().await;
                    return;
                }
            };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[tokio::main]
async fn main() {
    load_env_files();

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("dantalian=info")),
        )
        .init();

    let profile = RuntimeProfile::from_env().unwrap_or_else(|error| {
        eprintln!("{error}");
        std::process::exit(1);
    });
    let storage_backend = StorageBackend::from_env(profile).unwrap_or_else(|error| {
        eprintln!("{error}");
        std::process::exit(1);
    });
    if !profile.is_server() && storage_backend.is_s3() {
        eprintln!(
            "DANTALIAN_STORAGE_BACKEND=s3 は DANTALIAN_PROFILE=server でのみ利用できます (Local はローカル保存です)"
        );
        std::process::exit(1);
    }

    let auth_config = dantalian::auth::AuthConfig::from_env().unwrap_or_else(|error| {
        eprintln!("認証設定が不正です: {error}");
        std::process::exit(1);
    });
    if let Err(error) = auth_config.validate_for_profile(profile) {
        eprintln!("認証設定が不正です: {error}");
        std::process::exit(1);
    }

    let bind_addr = std::env::var("BIND_ADDR").unwrap_or_else(|_| "127.0.0.1".to_string());
    let bind_ip: IpAddr = bind_addr.parse().unwrap_or_else(|_| {
        eprintln!("BIND_ADDR が不正です: {bind_addr} (例: 127.0.0.1, 0.0.0.0)");
        std::process::exit(1);
    });
    if auth_config.required() {
        match auth_config.mode() {
            dantalian::auth::AuthMode::ApiToken => {
                tracing::info!("Native API authentication is enabled (DANTALIAN_API_TOKEN)");
            }
            dantalian::auth::AuthMode::CloudflareAccess => {
                tracing::info!(
                    "Native API authentication is enabled (Cloudflare Access JWT; DANTALIAN_API_TOKEN is not used)"
                );
            }
        }
    } else if !bind_ip.is_loopback() {
        eprintln!(
            "BIND_ADDR={bind_ip} はネットワークに公開されます。認証なしでは起動しません。\
             DANTALIAN_API_TOKEN を設定するか、BIND_ADDR=127.0.0.1 で起動してください。"
        );
        std::process::exit(1);
    } else {
        tracing::info!(%bind_ip, "Native API authentication is disabled (loopback bind only)");
    }

    let data_dir = std::env::var("DATA_DIR").unwrap_or_else(|_| {
        dirs::document_dir()
            .or_else(dirs::data_dir)
            .expect("Could not determine data directory")
            .join("Dantalian")
            .to_string_lossy()
            .to_string()
    });
    let db_dir = format!("{}{}db", data_dir, std::path::MAIN_SEPARATOR);
    let images_dir = format!("{}{}images", data_dir, std::path::MAIN_SEPARATOR);
    let audio_dir = format!("{}{}audio", data_dir, std::path::MAIN_SEPARATOR);
    let epubs_dir = format!("{}{}epubs", data_dir, std::path::MAIN_SEPARATOR);
    let uploads_dir = format!("{}{}uploads", data_dir, std::path::MAIN_SEPARATOR);
    std::fs::create_dir_all(&db_dir).expect("Failed to create db directory");
    std::fs::create_dir_all(&images_dir).expect("Failed to create images directory");
    std::fs::create_dir_all(&audio_dir).expect("Failed to create audio directory");
    std::fs::create_dir_all(&epubs_dir).expect("Failed to create epubs directory");
    std::fs::create_dir_all(&uploads_dir).expect("Failed to create upload directory");
    api::cleanup_stale_uploads(&uploads_dir);

    let server_options = if profile.is_server() {
        let options = ServerOptions::from_env(Path::new(&data_dir)).unwrap_or_else(|error| {
            eprintln!("Server profile の設定が不正です: {error}");
            std::process::exit(1);
        });
        if let Err(error) = std::fs::create_dir_all(&options.cache_dir) {
            eprintln!("キャッシュディレクトリを作成できません: {error}");
            std::process::exit(1);
        }
        let _ = cleanup_cache_dir(&options.cache_dir, options.cache_max_bytes());
        Some(Arc::new(options))
    } else {
        None
    };

    let object_storage = match storage_backend {
        StorageBackend::Local => {
            Arc::new(MediaStorage::Local(NativeObjectStorage::new(&data_dir, "")))
        }
        StorageBackend::S3 => {
            let config = S3Config::from_env()
                .unwrap_or_else(|error| {
                    eprintln!("S3 設定が不正です: {error}");
                    std::process::exit(1);
                })
                .unwrap_or_else(|| {
                    eprintln!("S3 ストレージ設定が見つかりません");
                    std::process::exit(1);
                });
            let storage = S3ObjectStorage::new(&config).await.unwrap_or_else(|error| {
                eprintln!("S3 ストレージを初期化できません: {error}");
                std::process::exit(1);
            });
            Arc::new(MediaStorage::S3(storage))
        }
    };

    let db_path = format!("{}{}dantalian.db", db_dir, std::path::MAIN_SEPARATOR);
    tracing::info!(
        %data_dir,
        %db_path,
        profile = profile.as_str(),
        storage = storage_backend.as_str(),
        "Runtime configuration loaded"
    );
    if profile.is_server() {
        if let Some(options) = server_options.as_deref() {
            tracing::info!(
                cache_dir = %options.cache_dir.display(),
                cache_max_mb = options.cache_max_mb,
                multipart_session_ttl_seconds = options.multipart_session_ttl_seconds,
                "Server maintenance configuration loaded"
            );
        }
    }
    if !profile.is_server() {
        // Legacy Native cleanup only touches the local retired narou EPUB cache.
        dantalian::db::narou_retirement::remove_retired_narou_epubs(&db_path, &epubs_dir)
            .expect("Failed to remove retired narou EPUB cache");
    }

    let db = Db::new(&db_path).expect("Failed to initialize database");

    let backup_config = backup::BackupConfig::load(&db);
    if backup_config.enabled {
        tracing::info!(
            "Backup enabled (retention: {} files)",
            backup_config.retention
        );
        backup::start_scheduled_backup(db.clone());
    }

    if !profile.is_server() {
        let media_sync_config = media_sync::MediaSyncConfig::load(
            &db,
            images_dir.clone(),
            audio_dir.clone(),
            epubs_dir.clone(),
        );
        if media_sync_config.enabled {
            tracing::info!(
                "Media sync enabled (types: {})",
                media_sync_config
                    .types
                    .iter()
                    .map(|t| t.as_str())
                    .collect::<Vec<_>>()
                    .join(",")
            );
        }
        // Local upload-only S3 sync is not used by Server (Wasabi is primary).
        media_sync::start_scheduled_media_sync(
            db.clone(),
            images_dir.clone(),
            audio_dir.clone(),
            epubs_dir.clone(),
        );
    } else {
        tracing::info!(
            "Local media sync is disabled in Server profile (Wasabi is primary storage)"
        );
    }

    let client = Client::builder()
        .cookie_store(true)
        .connect_timeout(Duration::from_secs(15))
        .build()
        .expect("Failed to build HTTP client");

    let client_ipv4 = Client::builder()
        .cookie_store(true)
        .connect_timeout(Duration::from_secs(15))
        .local_address(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
        .build()
        .expect("Failed to build IPv4 HTTP client");

    let discogs_token = db
        .get_setting("discogs_token")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| std::env::var("DISCOGS_TOKEN").unwrap_or_default());

    let musicbrainz_contact = db
        .get_setting("musicbrainz_contact")
        .filter(|s| !s.trim().is_empty() && !s.contains("example.com"))
        .or_else(|| std::env::var("MUSICBRAINZ_CONTACT").ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.contains("example.com"))
        .unwrap_or_else(|| "+https://github.com/Rumia-Channel/dantalian".to_string());

    let images_dir_arc = Arc::new(images_dir);
    let audio_dir_arc = Arc::new(audio_dir);
    let audio_encoding_notify = Arc::new(tokio::sync::Notify::new());
    let epubs_dir_arc = Arc::new(epubs_dir);
    let uploads_dir_arc = Arc::new(uploads_dir);

    let state = AppState {
        db,
        client,
        client_ipv4,
        object_storage,
        images_dir: images_dir_arc.clone(),
        audio_dir: audio_dir_arc.clone(),
        audio_encoding_notify: audio_encoding_notify.clone(),
        epubs_dir: epubs_dir_arc.clone(),
        uploads_dir: uploads_dir_arc.clone(),
        discogs_token,
        musicbrainz_contact,
        auth: auth_config.clone(),
        profile,
        server_options: server_options.clone(),
    };

    if profile.is_server() {
        let options = server_options
            .clone()
            .expect("Server profile always initializes ServerOptions");
        let _maintenance_tasks = server_tasks::spawn_server_maintenance(state.clone(), options);
        if let Err(error) = api::multipart::cleanup_expired_sessions(&state).await {
            tracing::warn!("startup expired multipart cleanup failed: {error}");
        }
        let scan_state = state.clone();
        tokio::spawn(async move {
            if let Err(error) = api::audio_jobs::enqueue_all_data_saver_jobs(&scan_state).await {
                tracing::warn!("startup audio data saver scan failed: {error}");
            }
        });
    } else {
        let _audio_encoder_worker = audio_encoding::start_background_worker(
            state.db.clone(),
            state.audio_dir.as_ref().clone(),
            state.audio_encoding_notify.clone(),
        );
    }
    let _upload_cleanup = server_tasks::spawn_stale_upload_cleanup(uploads_dir_arc.clone());

    let shutdown_db = state.db.clone();

    let mut app = Router::new()
        .route("/", get(serve_app_shell))
        .route("/books", get(serve_app_shell))
        .route("/books/", get(serve_app_shell))
        .route("/reader", get(serve_app_shell))
        .route("/reader/", get(serve_app_shell))
        .route("/register", get(serve_app_shell))
        .route("/register/", get(serve_app_shell))
        .route("/manage", get(serve_app_shell))
        .route("/manage/", get(serve_app_shell))
        .route("/edit", get(serve_app_shell))
        .route("/edit/", get(serve_app_shell))
        .route("/authors", get(serve_app_shell))
        .route("/authors/", get(serve_app_shell))
        .route("/music", get(serve_app_shell))
        .route("/music/", get(serve_app_shell))
        .route("/licenses", get(serve_licenses))
        .route("/licenses/", get(serve_licenses))
        .route("/sw.js", get(serve_sw))
        .route("/healthz", get(api::system::healthz))
        .route("/readyz", get(api::system::readyz))
        .route("/version", get(api::system::version))
        .route_service("/LICENSE", ServeFile::new("LICENSE"))
        .route_service("/NOTICE", ServeFile::new("NOTICE"))
        .route("/api", get(|| async { axum::http::StatusCode::NOT_FOUND }))
        .nest("/api", api::routes());

    if profile.is_server() {
        app = app
            .route(
                "/images/{file_hash}",
                get(api::media::image).head(api::media::image),
            )
            .route(
                "/epubs/{file_hash}",
                get(api::media::epub).head(api::media::epub),
            )
            .route(
                "/audio/{file_hash}",
                get(api::audio::stream).head(api::audio::stream),
            );
    } else {
        app = app
            .nest_service("/images", ServeDir::new(images_dir_arc.as_ref()))
            .nest_service("/audio", ServeDir::new(audio_dir_arc.as_ref()))
            .nest("/epubs", epub::routes(epubs_dir_arc).with_state(()));
    }

    let app = app
        .fallback_service(ServeDir::new("static").append_index_html_on_directories(true))
        .layer(axum::middleware::from_fn_with_state(
            auth_config.clone(),
            dantalian::auth::require_auth,
        ))
        .layer(axum::middleware::from_fn(
            dantalian::http_security::security_headers,
        ))
        .with_state(state);

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(3000);
    let listener = tokio::net::TcpListener::bind((bind_ip, port))
        .await
        .unwrap_or_else(|error| {
            eprintln!("Failed to bind http://{bind_ip}:{port}: {error}");
            std::process::exit(1);
        });
    eprintln!(
        "Server running on http://{}:{} (profile={}, storage={})",
        bind_ip,
        port,
        profile.as_str(),
        storage_backend.as_str()
    );
    tracing::info!("Server running on http://{}:{}", bind_ip, port);
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            wait_for_shutdown().await;
            tracing::info!("Shutting down...");
            let config = backup::BackupConfig::load(&shutdown_db);
            if config.enabled {
                backup::perform_backup(&shutdown_db, &config).await;
            }
            tracing::info!("Goodbye.");
        })
        .await
        .unwrap_or_else(|error| {
            eprintln!("Server error: {error}");
            std::process::exit(1);
        });
}
