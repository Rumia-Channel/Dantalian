#![cfg(feature = "native")]

use serde_json::{Value, json};
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const BINARY: &str = env!("CARGO_BIN_EXE_dantalian");
const PROCESSOR_TOKEN: &str = "startup-test-processor-token";
const TEAM_DOMAIN: &str = "dantalian-startup-test.cloudflareaccess.com";
const AUDIENCE: &str = "startup-test-application-audience";

const CLEARED_ENV: &[&str] = &[
    "DANTALIAN_PROFILE",
    "DANTALIAN_STORAGE_BACKEND",
    "STORAGE_BACKEND",
    "DANTALIAN_AUTH_MODE",
    "DANTALIAN_CF_ACCESS_TEAM_DOMAIN",
    "DANTALIAN_CF_ACCESS_AUD",
    "DANTALIAN_API_TOKEN",
    "DANTALIAN_API_TOKEN_FILE",
    "DANTALIAN_PROCESSOR_TOKEN",
    "DANTALIAN_PROCESSOR_TOKEN_FILE",
    "DANTALIAN_PUBLIC_ORIGIN",
    "DANTALIAN_TRUST_PROXY",
    "DANTALIAN_ENV_FILE",
    "DANTALIAN_CACHE_DIR",
    "DANTALIAN_CACHE_MAX_MB",
    "BIND_ADDR",
    "PORT",
    "DATA_DIR",
    "RUST_LOG",
    "WASABI_ENDPOINT",
    "S3_ENDPOINT",
    "DANTALIAN_S3_ENDPOINT",
    "WASABI_REGION",
    "WASABI_BUCKET",
    "WASABI_PREFIX",
    "WASABI_ACCESS_KEY_ID",
    "WASABI_SECRET_ACCESS_KEY",
    "WASABI_ACCESS_KEY_ID_FILE",
    "WASABI_SECRET_ACCESS_KEY_FILE",
];

struct TestDirectory {
    path: PathBuf,
}

impl TestDirectory {
    fn new(label: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock must be after epoch")
            .as_nanos();
        let path =
            std::env::temp_dir().join(format!("dantalian-{label}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&path).expect("test directory must be created");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn base_command(directory: &Path) -> Command {
    let mut command = Command::new(BINARY);
    command.current_dir(directory);
    for key in CLEARED_ENV {
        command.env_remove(key);
    }
    command
}

fn configure_server(command: &mut Command, directory: &Path, port: u16) {
    command
        .env("DANTALIAN_PROFILE", "server")
        .env("DANTALIAN_STORAGE_BACKEND", "s3")
        .env("WASABI_ENDPOINT", "http://127.0.0.1:9")
        .env("WASABI_REGION", "us-east-1")
        .env("WASABI_BUCKET", "startup-test-bucket")
        .env("WASABI_ACCESS_KEY_ID", "startup-test-access-key")
        .env("WASABI_SECRET_ACCESS_KEY", "startup-test-secret-key")
        .env("DATA_DIR", directory)
        .env("DANTALIAN_CACHE_DIR", directory.join("cache"))
        .env("BIND_ADDR", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("RUST_LOG", "dantalian=error");
}

fn configure_access(command: &mut Command) {
    command
        .env("DANTALIAN_AUTH_MODE", "cloudflare-access")
        .env("DANTALIAN_CF_ACCESS_TEAM_DOMAIN", TEAM_DOMAIN)
        .env("DANTALIAN_CF_ACCESS_AUD", AUDIENCE)
        .env("DANTALIAN_PROCESSOR_TOKEN", PROCESSOR_TOKEN);
}

fn run_rejected(label: &str, configure: impl FnOnce(&mut Command, &Path)) -> String {
    let directory = TestDirectory::new(label);
    let mut command = base_command(directory.path());
    configure(&mut command, directory.path());
    let output = command.output().expect("server binary must launch");
    assert!(
        !output.status.success(),
        "server must refuse to start; status={:?}, stdout={}, stderr={}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn startup_rejects_missing_or_invalid_cloudflare_access_settings() {
    let stderr = run_rejected("missing-team", |command, directory| {
        configure_server(command, directory, 0);
        command
            .env("DANTALIAN_AUTH_MODE", "cloudflare-access")
            .env("DANTALIAN_PROCESSOR_TOKEN", PROCESSOR_TOKEN);
    });
    assert!(
        stderr.contains("DANTALIAN_CF_ACCESS_TEAM_DOMAIN"),
        "missing team domain must be reported: {stderr}"
    );

    let stderr = run_rejected("missing-aud", |command, directory| {
        configure_server(command, directory, 0);
        command
            .env("DANTALIAN_AUTH_MODE", "cloudflare-access")
            .env("DANTALIAN_CF_ACCESS_TEAM_DOMAIN", TEAM_DOMAIN)
            .env("DANTALIAN_PROCESSOR_TOKEN", PROCESSOR_TOKEN);
    });
    assert!(
        stderr.contains("DANTALIAN_CF_ACCESS_AUD"),
        "missing audience must be reported: {stderr}"
    );

    let stderr = run_rejected("missing-processor", |command, directory| {
        configure_server(command, directory, 0);
        command
            .env("DANTALIAN_AUTH_MODE", "cloudflare-access")
            .env("DANTALIAN_CF_ACCESS_TEAM_DOMAIN", TEAM_DOMAIN)
            .env("DANTALIAN_CF_ACCESS_AUD", AUDIENCE);
    });
    assert!(
        stderr.contains("DANTALIAN_PROCESSOR_TOKEN"),
        "missing processor token must be reported in Access mode: {stderr}"
    );

    let stderr = run_rejected("invalid-mode", |command, directory| {
        configure_server(command, directory, 0);
        command
            .env("DANTALIAN_AUTH_MODE", "not-a-mode")
            .env("DANTALIAN_API_TOKEN", "startup-test-api-token")
            .env("DANTALIAN_PROCESSOR_TOKEN", PROCESSOR_TOKEN);
    });
    assert!(
        stderr.contains("DANTALIAN_AUTH_MODE"),
        "invalid mode must be reported: {stderr}"
    );

    let stderr = run_rejected("local-access", |command, directory| {
        command
            .current_dir(directory)
            .env("DANTALIAN_PROFILE", "local")
            .env("DATA_DIR", directory)
            .env("RUST_LOG", "dantalian=error");
        configure_access(command);
    });
    assert!(
        stderr.contains("DANTALIAN_PROFILE=server"),
        "Access mode on Local must be rejected: {stderr}"
    );

    let stderr = run_rejected("legacy-missing-api-token", |command, directory| {
        configure_server(command, directory, 0);
        command.env("DANTALIAN_PROCESSOR_TOKEN", PROCESSOR_TOKEN);
    });
    assert!(
        stderr.contains("DANTALIAN_API_TOKEN"),
        "legacy api-token mode must keep requiring the API token: {stderr}"
    );
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn reserve_ephemeral_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral port must bind");
    listener.local_addr().expect("ephemeral address").port()
}

#[tokio::test]
async fn binary_starts_in_access_mode_without_browser_api_token_and_keeps_processor_scope() {
    let directory = TestDirectory::new("access-health");
    let port = reserve_ephemeral_port();
    let mut command = base_command(directory.path());
    configure_server(&mut command, directory.path(), port);
    configure_access(&mut command);
    command.stdout(Stdio::null()).stderr(Stdio::null());
    let child = command.spawn().expect("server binary must spawn");
    let mut server = ChildGuard(child);

    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(500))
        .build()
        .expect("test HTTP client");
    let base = format!("http://127.0.0.1:{port}");
    let deadline = Instant::now() + Duration::from_secs(20);
    let health = loop {
        if let Some(status) = server.0.try_wait().expect("child status") {
            panic!("server exited before becoming healthy: {status}");
        }
        if let Ok(response) = client.get(format!("{base}/api/health")).send().await
            && response.status().is_success()
        {
            break response.json::<Value>().await.expect("health JSON");
        }
        if Instant::now() >= deadline {
            panic!("server did not become healthy within timeout");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };

    assert_eq!(health["ok"], json!(true));
    assert_eq!(health["runtime"], json!("native"));
    assert_eq!(health["profile"], json!("server"));
    assert_eq!(
        health["authentication_required"],
        json!(false),
        "Access mode must not request a Dantalian API token from the browser"
    );
    assert_eq!(health["authentication_mode"], json!("cloudflare-access"));
    assert_eq!(health["authentication_enforced"], json!(true));
    let raw_health = health.to_string();
    assert!(!raw_health.contains(PROCESSOR_TOKEN));
    assert!(!raw_health.contains(AUDIENCE));

    let authorized = client
        .get(format!("{base}/api/system/status"))
        .bearer_auth(PROCESSOR_TOKEN)
        .send()
        .await
        .expect("status request must complete");
    assert_ne!(
        authorized.status().as_u16(),
        200,
        "the processor token must never authorize the general API"
    );
    assert_eq!(authorized.status().as_u16(), 403);
    let body: Value = authorized.json().await.expect("status error JSON");
    assert_eq!(body["code"], json!("processor_token_scope_violation"));

    let unauthenticated = client
        .get(format!("{base}/api/system/status"))
        .send()
        .await
        .expect("unauthenticated request must complete");
    assert_eq!(unauthenticated.status().as_u16(), 401);
    let body: Value = unauthenticated.json().await.expect("auth error JSON");
    assert_eq!(body["code"], json!("authentication_required"));

    let email_only = client
        .get(format!("{base}/api/books"))
        .header("Cf-Access-Authenticated-User-Email", "reader@example.test")
        .send()
        .await
        .expect("email-only request must complete");
    assert_eq!(email_only.status().as_u16(), 401);

    let missing_jwt = client
        .get(format!("{base}/api/books"))
        .send()
        .await
        .expect("missing JWT request must complete");
    assert_eq!(missing_jwt.status().as_u16(), 401);

    let forged_assertion = client
        .get(format!("{base}/api/books"))
        .header("Cf-Access-Jwt-Assertion", "not.a.valid-jwt")
        .send()
        .await
        .expect("forged JWT request must complete");
    assert_eq!(forged_assertion.status().as_u16(), 401);

    let internal_without_processor = client
        .post(format!("{base}/api/internal/audio/jobs/claim"))
        .header("Cf-Access-Authenticated-User-Email", "reader@example.test")
        .json(&json!({"processor_id": "startup-test", "lease_seconds": 60}))
        .send()
        .await
        .expect("internal request must complete");
    assert_eq!(internal_without_processor.status().as_u16(), 401);
    let body: Value = internal_without_processor
        .json()
        .await
        .expect("processor auth error JSON");
    assert_eq!(body["code"], json!("processor_authentication_required"));

    let internal_with_processor = client
        .post(format!("{base}/api/internal/audio/jobs/claim"))
        .bearer_auth(PROCESSOR_TOKEN)
        .json(&json!({"processor_id": "startup-test", "lease_seconds": 60}))
        .send()
        .await
        .expect("processor request must complete");
    assert_eq!(
        internal_with_processor.status().as_u16(),
        204,
        "the processor token must keep working for internal audio jobs"
    );
}
