use std::{
    collections::BTreeMap,
    net::Ipv4Addr,
    path::{Path, PathBuf},
};

use molecule_api::{
    database::{Cell, DATABASE, Parameter},
    process_lifecycle::Phase,
};
use molecule_api_desktop_tauri::{
    DESKTOP_TOKEN_HEADER, DesktopServer, DesktopServerConfig, TargetOs, TauriCapability,
    TauriConfig, is_loopback_origin, is_tauri_origin, resolve_data_dir_for,
    validate_bundle_identifier,
};
use reqwest::{Client, StatusCode, header};
use serde_json::{Value, json};
use uuid::Uuid;

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("mol-desktop-{prefix}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn extract_cookie_pair(headers: &header::HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find_map(|raw| {
            let pair = raw.split(';').next()?.trim();
            pair.starts_with(&format!("{name}="))
                .then(|| pair.to_owned())
        })
}

#[tokio::test]
async fn loopback_binding_health_probe_and_graceful_shutdown() {
    let temp = TempDir::new("loopback");
    let handle = DesktopServer::start(
        DesktopServerConfig::for_app("Loopback Test", "dev.molecule.loopback-test")
            .with_data_dir(temp.path()),
    )
    .await
    .expect("desktop server starts");

    assert_eq!(handle.addr().ip(), Ipv4Addr::LOCALHOST);
    assert_ne!(handle.port(), 0);
    assert_eq!(handle.url(), format!("http://127.0.0.1:{}", handle.port()));
    assert_eq!(
        handle.api_url(),
        format!("http://127.0.0.1:{}/api", handle.port())
    );
    assert!(handle.is_healthy().await, "health probe succeeds");

    let info = handle.bridge_info();
    assert_eq!(info.port, handle.port());
    assert_eq!(info.base_url, handle.url());
    assert_eq!(info.api_url, handle.api_url());
    assert_eq!(info.health_url, handle.health_url());
    assert_eq!(info.token_header, DESKTOP_TOKEN_HEADER);
    assert_eq!(info.desktop_token, None);

    let client = Client::new();
    for (path, expected_status) in [
        ("/health", "ok"),
        ("/health/live", "live"),
        ("/health/ready", "ready"),
    ] {
        let response = client
            .get(format!("{}{path}", handle.url()))
            .send()
            .await
            .expect("health request");
        assert_eq!(response.status(), StatusCode::OK, "path {path}");
        let body: Value = response.json().await.expect("health json");
        assert_eq!(body["status"], expected_status, "path {path}");
    }

    let addr = handle.addr();
    let report = handle.shutdown().await.expect("graceful shutdown");
    assert_eq!(report.state, Phase::Stopped);
    assert!(report.hooks.iter().all(|hook| hook.ok));
    assert!(
        report
            .hooks
            .iter()
            .any(|hook| hook.name == "sqlite-close" && hook.ok),
        "sqlite shutdown hook ran cleanly"
    );
    assert!(
        tokio::net::TcpStream::connect(addr).await.is_err(),
        "loopback listener closed after shutdown"
    );
}

#[tokio::test]
async fn sqlite_startup_migrations_and_restart_persistence() {
    let temp = TempDir::new("migrations");
    let data_dir = temp.path().join("data");
    let migrations_dir = temp.path().join("migrations");
    std::fs::create_dir_all(&migrations_dir).expect("migrations dir");
    std::fs::write(
        migrations_dir.join("001_desktop_notes.sql"),
        "CREATE TABLE desktop_notes (id TEXT PRIMARY KEY, body TEXT NOT NULL);\n\
         INSERT INTO desktop_notes (id, body) VALUES ('n1', 'hello-desktop');\n",
    )
    .expect("write migration");

    let first = DesktopServer::start(
        DesktopServerConfig::for_app("Notes Desktop", "dev.molecule.notes-desktop")
            .with_data_dir(&data_dir)
            .with_migrations_dir(&migrations_dir),
    )
    .await
    .expect("first boot");

    assert_eq!(
        first.migration_summary().applied,
        vec!["001_desktop_notes.sql".to_owned()]
    );
    let db = first.bonds().require(DATABASE).expect("bonded database");
    let rows = db
        .query(
            "SELECT body FROM desktop_notes WHERE id = $1",
            &[Parameter::Text("n1")],
        )
        .await
        .expect("query migrated table");
    assert_eq!(rows.rows.len(), 1);
    assert_eq!(rows.rows[0]["body"], Cell::Text("hello-desktop".to_owned()));

    let key_path = data_dir.join(".session-key");
    let first_key = std::fs::read_to_string(&key_path).expect("persisted session key");
    assert_eq!(first_key.trim().len(), 64);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir_mode = std::fs::metadata(&data_dir).unwrap().permissions().mode() & 0o777;
        let key_mode = std::fs::metadata(&key_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);
        assert_eq!(key_mode, 0o600);
    }

    first.shutdown().await.expect("first shutdown");

    let second = DesktopServer::start(
        DesktopServerConfig::for_app("Notes Desktop", "dev.molecule.notes-desktop")
            .with_data_dir(&data_dir)
            .with_migrations_dir(&migrations_dir),
    )
    .await
    .expect("second boot");

    assert!(second.migration_summary().applied.is_empty());
    assert_eq!(
        second.migration_summary().skipped,
        vec!["001_desktop_notes.sql".to_owned()]
    );
    let second_key = std::fs::read_to_string(&key_path).expect("reused session key");
    assert_eq!(first_key, second_key);

    second.shutdown().await.expect("second shutdown");
}

#[tokio::test]
async fn auth_signup_login_me_profile_and_logout_round_trip_over_http() {
    let temp = TempDir::new("auth-roundtrip");
    let handle = DesktopServer::start(
        DesktopServerConfig::for_app("Auth Desktop", "dev.molecule.auth-desktop")
            .with_data_dir(temp.path()),
    )
    .await
    .expect("desktop server starts");

    let client = Client::new();
    let api = handle.api_url();
    let origin = handle.url();
    let email = format!("desktop-{}@example.test", Uuid::new_v4());
    let password = format!("pw-{}", Uuid::new_v4());

    // 1. Signup
    let signup = client
        .post(format!("{api}/users"))
        .header(header::ORIGIN, &origin)
        .json(&json!({
            "email": email,
            "password": password,
            "name": "Ada Lovelace",
        }))
        .send()
        .await
        .expect("signup request");
    assert_eq!(signup.status(), StatusCode::CREATED);
    let cookie = extract_cookie_pair(signup.headers(), "token").expect("HttpOnly token cookie");
    let signup_body: Value = signup.json().await.expect("signup json");
    let user_id = signup_body["props"]["id"]
        .as_str()
        .expect("user id")
        .to_owned();
    assert_eq!(signup_body["props"]["name"], "Ada Lovelace");

    // 2. /users/me with cookie only
    let me = client
        .get(format!("{api}/users/me"))
        .header(header::COOKIE, &cookie)
        .send()
        .await
        .expect("me request");
    assert_eq!(me.status(), StatusCode::OK);
    let me_body: Value = me.json().await.expect("me json");
    assert_eq!(me_body["props"]["email"], email);
    assert_eq!(me_body["props"]["name"], "Ada Lovelace");

    // 3. Profile update with cookie + trusted loopback origin
    let patch = client
        .patch(format!("{api}/users/{user_id}"))
        .header(header::ORIGIN, &origin)
        .header(header::COOKIE, &cookie)
        .json(&json!({ "name": "Ada Byron" }))
        .send()
        .await
        .expect("profile patch");
    assert_eq!(patch.status(), StatusCode::OK);
    let updated: Value = patch.json().await.expect("patch json");
    assert_eq!(updated["props"]["name"], "Ada Byron");

    // 4. Logout clears cookie and revokes session
    let logout = client
        .post(format!("{api}/users/logout"))
        .header(header::ORIGIN, &origin)
        .header(header::COOKIE, &cookie)
        .send()
        .await
        .expect("logout request");
    assert_eq!(logout.status(), StatusCode::OK);
    assert!(
        logout
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .any(|raw| raw.starts_with("token=") && raw.contains("Max-Age=0")),
        "logout clears token cookie"
    );

    let revoked_me = client
        .get(format!("{api}/users/me"))
        .header(header::COOKIE, &cookie)
        .send()
        .await
        .expect("revoked me");
    assert_eq!(revoked_me.status(), StatusCode::UNAUTHORIZED);

    // 5. Reject bad password, accept real password
    let bad_login = client
        .post(format!("{api}/users/log-in"))
        .header(header::ORIGIN, &origin)
        .json(&json!({ "email": email, "password": "wrong-password" }))
        .send()
        .await
        .expect("bad login");
    assert_eq!(bad_login.status(), StatusCode::FORBIDDEN);

    let login = client
        .post(format!("{api}/users/log-in"))
        .header(header::ORIGIN, &origin)
        .json(&json!({ "email": email, "password": password }))
        .send()
        .await
        .expect("good login");
    assert_eq!(login.status(), StatusCode::OK);
    let fresh_cookie = extract_cookie_pair(login.headers(), "token").expect("fresh cookie");

    let restored = client
        .get(format!("{api}/users/me"))
        .header(header::COOKIE, &fresh_cookie)
        .send()
        .await
        .expect("restored me");
    assert_eq!(restored.status(), StatusCode::OK);
    let restored_body: Value = restored.json().await.expect("restored json");
    assert_eq!(restored_body["props"]["name"], "Ada Byron");

    handle.shutdown().await.expect("shutdown");
}

#[tokio::test]
async fn cors_loopback_and_tauri_origin_enforcement() {
    let temp = TempDir::new("cors");
    let handle = DesktopServer::start(
        DesktopServerConfig::for_app("CORS Desktop", "dev.molecule.cors-desktop")
            .with_data_dir(temp.path()),
    )
    .await
    .expect("desktop server starts");

    let client = Client::new();
    let api = handle.api_url();

    for allowed in [
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://[::1]:4173",
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    ] {
        let preflight = client
            .request(reqwest::Method::OPTIONS, format!("{api}/users/me"))
            .header(header::ORIGIN, allowed)
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .header(
                header::ACCESS_CONTROL_REQUEST_HEADERS,
                format!("content-type, {DESKTOP_TOKEN_HEADER}"),
            )
            .send()
            .await
            .expect("preflight");
        assert_eq!(
            preflight.status(),
            StatusCode::NO_CONTENT,
            "origin {allowed}"
        );
        assert_eq!(
            preflight
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some(allowed),
            "origin {allowed}"
        );
        assert_eq!(
            preflight
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
                .and_then(|v| v.to_str().ok()),
            Some("true"),
            "origin {allowed}"
        );

        let get = client
            .get(format!("{api}/users/me"))
            .header(header::ORIGIN, allowed)
            .send()
            .await
            .expect("allowed get");
        assert_eq!(get.status(), StatusCode::UNAUTHORIZED, "origin {allowed}");
        assert_eq!(
            get.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some(allowed),
            "origin {allowed}"
        );
    }

    for blocked in [
        "https://evil.example",
        "http://192.168.1.25:3000",
        "http://localhost.evil.example",
        "null",
    ] {
        let preflight = client
            .request(reqwest::Method::OPTIONS, format!("{api}/users/me"))
            .header(header::ORIGIN, blocked)
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .send()
            .await
            .expect("blocked preflight");
        assert_eq!(
            preflight.status(),
            StatusCode::FORBIDDEN,
            "blocked {blocked}"
        );
        assert!(
            preflight
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none(),
            "blocked {blocked}"
        );

        let post = client
            .post(format!("{api}/users"))
            .header(header::ORIGIN, blocked)
            .json(&json!({ "email": "x@example.test", "password": "secret" }))
            .send()
            .await
            .expect("blocked post");
        assert_eq!(post.status(), StatusCode::FORBIDDEN, "blocked {blocked}");
        assert!(
            post.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none(),
            "blocked {blocked}"
        );
        let body: Value = post.json().await.expect("forbidden body");
        assert_eq!(body["errorKey"], "desktop.error.forbiddenOrigin");
    }

    handle.shutdown().await.expect("shutdown");
}

#[tokio::test]
async fn per_launch_desktop_session_token_guards_api_routes() {
    let temp = TempDir::new("token");
    let handle = DesktopServer::start(
        DesktopServerConfig::for_app("Token Desktop", "dev.molecule.token-desktop")
            .with_data_dir(temp.path())
            .with_generated_desktop_token(),
    )
    .await
    .expect("desktop server starts");

    let token = handle
        .desktop_token()
        .expect("generated per-launch token")
        .to_owned();
    assert_eq!(token.len(), 64);
    assert_eq!(
        handle.bridge_info().desktop_token.as_deref(),
        Some(token.as_str())
    );

    let client = Client::new();
    let api = handle.api_url();

    // Health stays open for readiness probes.
    let health = client
        .get(handle.health_url())
        .send()
        .await
        .expect("health");
    assert_eq!(health.status(), StatusCode::OK);

    // CORS preflight from Tauri WebView succeeds without token header.
    let preflight = client
        .request(reqwest::Method::OPTIONS, format!("{api}/users"))
        .header(header::ORIGIN, "tauri://localhost")
        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
        .send()
        .await
        .expect("preflight");
    assert_eq!(preflight.status(), StatusCode::NO_CONTENT);

    // Missing or wrong token is rejected with 401.
    let missing = client
        .get(format!("{api}/users/me"))
        .send()
        .await
        .expect("missing token");
    assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
    let missing_body: Value = missing.json().await.expect("missing body");
    assert_eq!(missing_body["errorKey"], "desktop.error.unauthorizedToken");

    let wrong = client
        .get(format!("{api}/users/me"))
        .header(DESKTOP_TOKEN_HEADER, "deadbeef")
        .send()
        .await
        .expect("wrong token");
    assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

    // Valid token allows signup from Tauri WebView origin.
    let signup = client
        .post(format!("{api}/users"))
        .header(header::ORIGIN, "tauri://localhost")
        .header(DESKTOP_TOKEN_HEADER, &token)
        .json(&json!({
            "email": format!("token-{}@example.test", Uuid::new_v4()),
            "password": format!("pw-{}", Uuid::new_v4()),
            "name": "Grace Hopper",
        }))
        .send()
        .await
        .expect("signup with token");
    assert_eq!(signup.status(), StatusCode::CREATED);

    handle.shutdown().await.expect("shutdown");
}

#[test]
fn platform_data_dirs_origin_predicates_and_tauri_manifests() {
    let linux_xdg = resolve_data_dir_for(
        TargetOs::Linux,
        |key| {
            BTreeMap::from([
                ("XDG_DATA_HOME", "/var/lib/xdg-data"),
                ("HOME", "/home/alice"),
            ])
            .get(key)
            .map(|v| (*v).to_owned())
        },
        "dev.molecule.demo",
    )
    .expect("linux xdg");
    assert_eq!(
        linux_xdg,
        PathBuf::from("/var/lib/xdg-data/dev.molecule.demo")
    );

    let linux_home = resolve_data_dir_for(
        TargetOs::Linux,
        |key| (key == "HOME").then(|| "/home/alice".to_owned()),
        "dev.molecule.demo",
    )
    .expect("linux home");
    assert_eq!(
        linux_home,
        PathBuf::from("/home/alice/.local/share/dev.molecule.demo")
    );

    let macos = resolve_data_dir_for(
        TargetOs::MacOs,
        |key| (key == "HOME").then(|| "/Users/alice".to_owned()),
        "dev.molecule.demo",
    )
    .expect("macos");
    assert_eq!(
        macos,
        PathBuf::from("/Users/alice/Library/Application Support/dev.molecule.demo")
    );

    let windows = resolve_data_dir_for(
        TargetOs::Windows,
        |key| (key == "APPDATA").then(|| r"C:\Users\alice\AppData\Roaming".to_owned()),
        "dev.molecule.demo",
    )
    .expect("windows");
    assert_eq!(
        windows,
        PathBuf::from(r"C:\Users\alice\AppData\Roaming").join("dev.molecule.demo")
    );

    assert!(
        resolve_data_dir_for(TargetOs::Linux, |_| Some("/home/a".into()), "../escape").is_err()
    );
    assert!(resolve_data_dir_for(TargetOs::Linux, |_| Some("/home/a".into()), "a/b").is_err());

    assert!(is_loopback_origin("http://127.0.0.1:4000"));
    assert!(is_loopback_origin("http://localhost:3000"));
    assert!(is_loopback_origin("http://[::1]:5173"));
    assert!(!is_loopback_origin("http://localhost.evil.com"));
    assert!(!is_loopback_origin("http://127.0.0.1@evil.com"));
    assert!(!is_loopback_origin("https://example.com"));
    assert!(is_tauri_origin("tauri://localhost"));
    assert!(is_tauri_origin("http://tauri.localhost"));
    assert!(is_tauri_origin("https://tauri.localhost"));

    assert!(validate_bundle_identifier("dev.molecule.my-desktop").is_ok());
    assert!(validate_bundle_identifier("dev.molecule.bad.app").is_err());
    assert!(validate_bundle_identifier("single").is_err());

    let cfg = TauriConfig::molecule_default("My Desktop", "dev.molecule.my-desktop")
        .expect("valid tauri config");
    let cfg_json = serde_json::to_value(&cfg).expect("serialize tauri config");
    assert_eq!(cfg_json["productName"], "My Desktop");
    assert_eq!(cfg_json["identifier"], "dev.molecule.my-desktop");
    assert_eq!(cfg_json["build"]["frontendDist"], "../app/dist");
    assert_eq!(cfg_json["app"]["windows"][0]["label"], "main");

    let cap = TauriCapability::default();
    let cap_json = serde_json::to_value(&cap).expect("serialize capability");
    assert_eq!(cap_json["identifier"], "default");
    assert_eq!(cap_json["windows"], json!(["main"]));
    assert_eq!(cap_json["permissions"], json!(["core:default"]));
}
