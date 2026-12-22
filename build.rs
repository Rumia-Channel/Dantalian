use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    let html_files = ["static/index.html", "static/licenses/index.html"];

    let css_files = [
        "static/css/base.css",
        "static/css/auth.css",
        "static/css/form.css",
        "static/css/book-card.css",
        "static/css/series.css",
        "static/css/detail.css",
        "static/css/settings.css",
        "static/css/responsive.css",
        "static/css/player.css",
        "static/css/player-queue.css",
        "static/css/music.css",
        "static/css/playlist.css",
        "static/css/licenses.css",
        "static/css/reader-embed.css",
        "static/css/reader-player.css",
        "static/css/app-shell.css",
    ];

    let js_files = [
        "static/js/header.js",
        "static/js/auth.js",
        "static/js/utils.js",
        "static/js/searchable-select.js",
        "static/js/settings.js",
        "static/js/upload-target.js",
        "static/js/upload.js",
        "static/js/audio-preprocessor.js",
        "static/js/offline-availability.js",
        "static/js/register/tabs.js",
        "static/js/register/isbn.js",
        "static/js/register/isdn.js",
        "static/js/register/dlsite.js",
        "static/js/register/cd-candidates.js",
        "static/js/register/cd.js",
        "static/js/register/audiobook.js",
        "static/js/register/manual.js",
        "static/js/series.js",
        "static/js/storage-locations.js",
        "static/js/labels.js",
        "static/js/book-grid.js",
        "static/js/detail.js",
        "static/js/book-links.js",
        "static/js/reader-launch.js",
        "static/js/reader/adapter.js",
        "static/js/reader/standalone-adapter.js",
        "static/js/reader/managed-embedded-adapter.js",
        "static/js/reader/controller.js",
        "static/js/reader-preferences.js",
        "static/js/reader-preferences-bibi.js",
        "static/js/epub-cache.js",
        "static/js/epub-cache-reader.js",
        "static/js/epub-cache-bibi.js",
        "static/js/epub-cache-manage.js",
        "static/js/edit/copies.js",
        "static/js/edit/track-duration.js",
        "static/js/edit/tracks.js",
        "static/js/edit/book-files.js",
        "static/js/edit/main.js",
        "static/js/borrowers.js",
        "static/js/settings-manage.js",
        "static/js/narou-manage.js",
        "static/js/narou-client.js",
        "static/js/narou-catalogue.js",
        "static/js/narou-epub-conversion.js",
        "static/js/narou-epub-conversion-worker.js",
        "static/js/vendor/narou-epub-wasm.js",
        "static/js/player/diagnostics.js",
        "static/js/player/audio-source.js",
        "static/js/player/audio-cache.js",
        "static/js/player/prefetch.js",
        "static/js/player/media-session.js",
        "static/js/player/audiobook-progress.js",
        "static/js/player/engine.js",
        "static/js/player/runtime.js",
        "static/js/player/ui.js",
        "static/js/player/queue-snapshot.js",
        "static/js/reader-player.js",
        "static/js/music/playlists.js",
        "static/js/music/playlist-editor.js",
        "static/js/licenses.js",
        "static/js/core/lifecycle.js",
        "static/js/core/assets.js",
        "static/js/core/device.js",
        "static/js/core/store.js",
        "static/js/core/router.js",
        "static/js/core/bootstrap.js",
        "static/js/pages/catalogue.js",
        "static/js/pages/music.js",
        "static/js/pages/authors.js",
        "static/js/pages/register.js",
        "static/js/pages/edit.js",
        "static/js/pages/manage.js",
        "static/js/pages/licenses.js",
        "static/js/pages/reader.js",
        "static/js/theme.js",
        "static/js/pwa.js",
        "static/sw.js",
    ];

    let wasm_files = [
        "static/wasm/audio_preprocessor.js",
        "static/wasm/audio_preprocessor_bg.wasm",
    ];

    let font_files = [
        "static/fonts/MaterialIcons-Regular.ttf",
        "static/fonts/MaterialIconsOutlined-Regular.otf",
    ];

    let image_files = [
        "static/favicon.svg",
        "static/manifest.webmanifest",
        "static/icons/icon-192.png",
        "static/icons/icon-512.png",
        "static/icons/icon-maskable-512.png",
        "static/icons/apple-touch-icon.png",
    ];

    println!("cargo:rerun-if-changed=about.toml");
    println!("cargo:rerun-if-changed=about.hbs");
    println!("cargo:rerun-if-changed=Cargo.toml");
    println!("cargo:rerun-if-changed=Cargo.lock");
    println!("cargo:rerun-if-changed=LICENSE");
    println!("cargo:rerun-if-changed=NOTICE");
    println!("cargo:rerun-if-changed=MODULE_LICENSE_FRAUNHOFER");
    println!("cargo:rerun-if-changed=bibi.lock.json");
    println!("cargo:rerun-if-changed=scripts/bibi/dantalian.js");
    println!("cargo:rerun-if-changed=static/vendor/bibi");
    println!("cargo:rerun-if-env-changed=DANTALIAN_GENERATE_LICENSES");

    for file in html_files
        .iter()
        .chain(css_files.iter())
        .chain(js_files.iter())
        .chain(wasm_files.iter())
        .chain(font_files.iter())
        .chain(image_files.iter())
    {
        println!("cargo:rerun-if-changed={}", file);
    }

    let mut hasher = DefaultHasher::new();
    for file in [
        "static/vendor/bibi/build-manifest.json",
        "static/vendor/bibi/import-manifest.json",
        "static/vendor/bibi/dantalian.html",
        "static/vendor/bibi/presets/dantalian.js",
        "static/vendor/bibi/LICENSE",
    ] {
        println!("cargo:rerun-if-changed={file}");
        if let Ok(bytes) = std::fs::read(file) {
            bytes.hash(&mut hasher);
        }
    }

    for file in html_files
        .iter()
        .chain(css_files.iter())
        .chain(js_files.iter())
        .chain(wasm_files.iter())
        .chain(font_files.iter())
        .chain(image_files.iter())
    {
        let path = Path::new(file);
        if path.exists() {
            let meta = std::fs::metadata(path).unwrap();
            meta.modified().unwrap().hash(&mut hasher);
        }
    }
    let hash = hasher.finish();

    let version = format!("{hash:x}");
    if std::env::var_os("CARGO_FEATURE_NATIVE").is_some() {
        if std::env::var_os("DANTALIAN_GENERATE_LICENSES").is_some() {
            generate_license_page(&version);
        } else {
            generate_basic_license_page(&version);
        }
    }
    println!("cargo:rustc-env=ASSET_VERSION={version}");
}

fn generate_license_page(version: &str) {
    let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR is set by Cargo"));
    let output = out_dir.join("licenses.html");
    let cargo = std::env::var_os("CARGO_ABOUT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("cargo"));
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));

    let status = Command::new(&cargo)
        .current_dir(manifest_dir)
        .args([
            "about",
            "generate",
            "--locked",
            "--offline",
            "--all-features",
            "--output-file",
        ])
        .arg(&output)
        .arg("about.hbs")
        .status()
        .unwrap_or_else(|error| {
            panic!(
                "failed to run cargo-about; install cargo-about 0.8.4 or set CARGO_ABOUT: {error}"
            )
        });

    if !status.success() {
        panic!("cargo-about failed with status {status}");
    }

    let html = std::fs::read_to_string(&output)
        .unwrap_or_else(|error| panic!("failed to read generated license page: {error}"));
    let license = std::fs::read_to_string("LICENSE")
        .unwrap_or_else(|error| panic!("failed to read project license: {error}"));
    let html = html
        .replace("ASSET_VERSION", version)
        .replace("__DANTALIAN_LICENSE__", &license);
    std::fs::write(&output, html)
        .unwrap_or_else(|error| panic!("failed to write generated license page: {error}"));
}
fn generate_basic_license_page(version: &str) {
    let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR is set by Cargo"));
    let output = out_dir.join("licenses.html");
    let license = std::fs::read_to_string("LICENSE")
        .unwrap_or_else(|error| panic!("failed to read project license: {error}"));
    let notice = std::fs::read_to_string("NOTICE").unwrap_or_default();
    let escape = |value: &str| {
        value
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let html = format!(
        r##"<!DOCTYPE html>
<html lang="ja">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Dantalian - ライセンス</title>
    <link rel="icon" type="image/svg+xml" href="/favicon.svg?v={version}">
    <meta name="theme-color" content="#05070f">
    <script src="/js/theme.js?v={version}"></script>
    <link rel="stylesheet" href="/css/base.css?v={version}">
    <link rel="stylesheet" href="/css/auth.css?v={version}">
    <link rel="stylesheet" href="/css/settings.css?v={version}">
    <link rel="stylesheet" href="/css/licenses.css?v={version}">
    <link rel="stylesheet" href="/css/responsive.css?v={version}">
</head>
<body data-active-nav="licenses">
    <div id="app">
        <main class="licenses-page">
            <header class="licenses-intro">
                <p class="licenses-eyebrow">Dantalian</p>
                <h2>ライセンス</h2>
                <p>
                    Dantalian 本体のライセンス全文は
                    <a href="/LICENSE" target="_blank" rel="noreferrer">LICENSE</a>、
                    FDK AAC の告知とライセンス全文は
                    <a href="/NOTICE" target="_blank" rel="noreferrer">NOTICE</a> を参照してください。
                </p>
            </header>

            <section class="license-summary project-license" aria-labelledby="project-license-heading">
                <h3 id="project-license-heading">Dantalian 本体</h3>
                <p>Dantalian は BSD 2-Clause License で公開されています。</p>
                <pre class="license-text">{}</pre>
            </section>

            <section class="license-summary" aria-labelledby="notice-heading">
                <h3 id="notice-heading">Third-party notices</h3>
                <pre class="license-text">{}</pre>
            </section>
        </main>
    </div>
    <script src="/js/header.js?v={version}"></script>
    <script src="/js/settings.js?v={version}"></script>
</body>
</html>"##,
        escape(&license),
        escape(&notice),
    );
    std::fs::write(output, html).unwrap_or_else(|error| {
        panic!("failed to write basic license page: {error}");
    });
}
