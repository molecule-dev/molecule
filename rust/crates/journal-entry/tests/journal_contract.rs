use std::{process::Command, sync::Arc};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request, StatusCode, header};
use chrono::{Days, Utc};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
    encryption::{ENCRYPTION, EncryptionProvider},
    secrets::SecretValue,
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_journal_entry::{JournalEntries, JournalStore, Mood, preview_text};
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_encryption_aes::{Aes, Config};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    content: Value,
) -> (StatusCode, HeaderMap, String) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let body = if content.is_null() {
        Body::empty()
    } else {
        Body::from(content.to_string())
    };
    let response = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, 1_000_000).await.unwrap();
    (
        parts.status,
        parts.headers,
        String::from_utf8(bytes.to_vec()).unwrap(),
    )
}

fn as_json(result: (StatusCode, HeaderMap, String)) -> (StatusCode, Value) {
    (
        result.0,
        if result.2.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&result.2).unwrap()
        },
    )
}

async fn sign_up(app: &Router) -> (Uuid, String) {
    let name = format!("rust-{}", Uuid::new_v4().simple());
    let response = call(app, "POST", "/users", None, json!({
        "username":name,"email":format!("{name}@example.test"),"password":Uuid::new_v4().to_string()
    })).await;
    let (status, data) = as_json(response);
    assert_eq!(status, StatusCode::CREATED);
    (
        data["user"]["id"].as_str().unwrap().parse().unwrap(),
        data["accessToken"].as_str().unwrap().to_owned(),
    )
}

#[tokio::test]
#[ignore = "requires the pinned published journal and live isolated PostgreSQL"]
async fn postgres_journal_matches_published_http_lifecycle_and_exports() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the isolated PostgreSQL test database URL");
    assert!(
        Url::parse(&url)
            .expect("valid test database URL")
            .path()
            .starts_with("/rust-")
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap(),
    );
    compare_journal_http(
        database,
        "postgresql",
        url,
        "MOLECULE_TEST_JOURNAL_PG_JS_MODULE",
    )
    .await;
}

#[tokio::test]
#[ignore = "requires the pinned published journal and SQLite driver"]
async fn sqlite_journal_matches_published_http_lifecycle_and_exports() {
    let directory = tempfile::Builder::new()
        .prefix("rust-journal-")
        .tempdir()
        .unwrap();
    let path = directory.path().join("rust-journal.sqlite3");
    let file_url = Url::from_file_path(&path).unwrap();
    let connection = format!("sqlite://{}?mode=rwc", file_url.path());
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open(&connection, FailureReporter::default())
            .await
            .unwrap(),
    );
    compare_journal_http(
        database,
        "sqlite",
        path.to_str().unwrap().to_owned(),
        "MOLECULE_TEST_JOURNAL_SQLITE_JS_MODULE",
    )
    .await;
}

async fn compare_journal_http(
    database: Arc<dyn Database>,
    database_name: &'static str,
    target: String,
    driver_module_env: &'static str,
) {
    let store = JournalStore::open(database.clone(), Arc::new(Registry::default()))
        .await
        .unwrap();
    let seed = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        database.clone(),
        &seed,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let app = auth
        .router()
        .merge(JournalEntries::new(store, auth).router());
    let (_, owner) = sign_up(&app).await;
    let (_, outsider) = sign_up(&app).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let serving = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let result = tokio::task::spawn_blocking(move || {
        let module_path =
            |name| std::env::var_os(name).expect("set the published fixture module path");
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").expect("node is in PATH"))
            .env("MOLECULE_TEST_JOURNAL_TARGET", target)
            .env(
                "MOLECULE_TEST_JOURNAL_JS_MODULE",
                module_path("MOLECULE_TEST_JOURNAL_JS_MODULE"),
            )
            .env(
                "MOLECULE_TEST_JOURNAL_DRIVER_MODULE",
                module_path(driver_module_env),
            )
            .env("MOLECULE_TEST_JOURNAL_OWNER_TOKEN", owner)
            .env("MOLECULE_TEST_JOURNAL_OUTSIDER_TOKEN", outsider)
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/journal-reference.mjs"
            ))
            .arg(endpoint)
            .arg(database_name)
            .output()
            .expect("the published journal fixture starts")
    })
    .await;
    serving.abort();
    let _ = serving.await;
    database.close().await;
    let result = result.unwrap();
    let fixture_line = String::from_utf8_lossy(&result.stderr)
        .lines()
        .find_map(|line| {
            let (_, location) = line.rsplit_once("journal-reference.mjs:")?;
            location.split(':').next()?.parse::<u32>().ok()
        });
    assert!(
        result.status.success(),
        "published journal lifecycle comparison failed at fixture line {fixture_line:?}"
    );
}

async fn check(db: Arc<dyn Database>) {
    let registry = Arc::new(Registry::default());
    let key = SecretValue::new("12".repeat(32));
    let provider = Arc::new(Aes::new(Config::new(key)).unwrap());
    registry.bond(ENCRYPTION, provider.clone());
    let store = JournalStore::open(db.clone(), registry).await.unwrap();
    let seed = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        db.clone(),
        &seed,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let app = auth
        .router()
        .merge(JournalEntries::new(store.clone(), auth).router());
    let (owner, token) = sign_up(&app).await;
    let (outsider, foreign_token) = sign_up(&app).await;
    let owner_token = Some(token.as_str());
    let other_token = Some(foreign_token.as_str());
    assert_eq!(
        as_json(call(&app, "GET", "/entries", None, Value::Null).await),
        (StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized"}))
    );
    let (status, error) = as_json(
        call(
            &app,
            "POST",
            "/entries",
            owner_token,
            json!({"body":"","tags":[""]}),
        )
        .await,
    );
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["errors"][0]["field"], "body");
    assert_eq!(error["errors"][1]["field"], "tags.0");
    let today = Utc::now().date_naive();
    let prior = today - Days::new(1);
    let body = "rust-first, \"private\"\nsecond line";
    let (status, entry) = as_json(call(&app,"POST","/entries",owner_token,json!({
        "body":body,"mood":"radiant","tags":["rust-private"],"title":"rust-journal","written_at":prior,
        "user_id":outsider,"is_private":false,"ai_summary":"rust-injected"
    })).await);
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(entry["date"], format!("{prior}T00:00:00.000Z"));
    assert_eq!(entry["preview"], "rust-first, \"private\" second line");
    assert_eq!(entry["mood"], "radiant");
    assert_eq!(entry["word_count"], 4);
    assert_eq!(entry["body"], body);
    assert!(entry["ai_summary"].is_null());
    let id: Uuid = entry["id"].as_str().unwrap().parse().unwrap();
    let path = format!("/entries/{id}");
    let stored = db.query("SELECT body,body_encrypted,user_id,is_private,mood_id FROM journal_entries WHERE id=$1", &[Parameter::Uuid(id)]).await.unwrap().rows.remove(0);
    assert_eq!(stored["body"], Cell::Null);
    assert_eq!(stored["user_id"], Cell::Text(owner.to_string()));
    assert!(matches!(
        stored["is_private"],
        Cell::Boolean(true) | Cell::Integer(1)
    ));
    let Cell::Text(encrypted) = &stored["body_encrypted"] else {
        panic!("expected authenticated ciphertext")
    };
    assert!(
        matches!(provider.decrypt(encrypted, Some(&owner.to_string())).await, Ok(text) if text == body)
    );
    for (method, patch) in [
        ("GET", Value::Null),
        ("PUT", json!({"body":"rust-foreign"})),
        ("DELETE", Value::Null),
    ] {
        assert_eq!(
            as_json(call(&app, method, &path, other_token, patch).await),
            (
                StatusCode::NOT_FOUND,
                json!({"error":"Journal entry not found"})
            )
        );
    }
    let (status, updated) = as_json(
        call(
            &app,
            "PUT",
            &path,
            owner_token,
            json!({"title":"rust-edited","body":body,"mood":"low"}),
        )
        .await,
    );
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["mood"], "low");
    assert_eq!(updated["title"], "rust-edited");
    let yesterday_streak = as_json(call(&app, "GET", "/streak", owner_token, Value::Null).await);
    assert_eq!(yesterday_streak, (StatusCode::OK, json!({"streak":1})));
    let (status, recent) = as_json(
        call(
            &app,
            "POST",
            "/entries",
            owner_token,
            json!({"body":"rust-today","mood":"good","written_at":today}),
        )
        .await,
    );
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        as_json(call(&app, "GET", "/streak", owner_token, Value::Null).await),
        (StatusCode::OK, json!({"streak":2}))
    );
    assert_eq!(
        as_json(call(&app, "GET", "/entries?limit=1", owner_token, Value::Null).await).1[0]["id"],
        recent["id"]
    );
    assert_eq!(
        as_json(call(&app, "GET", "/entries", other_token, Value::Null).await),
        (StatusCode::OK, json!([]))
    );
    let moods = db
        .query(
            "SELECT score,journal_entry_id FROM mood_entries WHERE user_id=$1",
            &[Parameter::Uuid(owner)],
        )
        .await
        .unwrap()
        .rows;
    assert_eq!(moods.len(), 1);
    assert_eq!(moods[0]["score"], Cell::Integer(4));
    assert_eq!(
        moods[0]["journal_entry_id"],
        Cell::Text(recent["id"].as_str().unwrap().to_owned())
    );
    for (format, expected_type) in [
        ("JSON", "application/json"),
        ("csv", "text/csv"),
        ("txt", "text/plain"),
    ] {
        let (status, headers, exported) = call(
            &app,
            "GET",
            &format!("/export/{format}"),
            owner_token,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers[header::CONTENT_TYPE],
            format!("{expected_type}; charset=utf-8")
        );
        assert_eq!(
            headers[header::CONTENT_DISPOSITION],
            format!(
                "attachment; filename=\"journal-{today}.{}\"",
                format.to_ascii_lowercase()
            )
        );
        if format == "JSON" {
            let data: Value = serde_json::from_str(&exported).unwrap();
            assert_eq!(data["records"].as_array().unwrap().len(), 2);
            assert_eq!(data["records"][1]["body"], body);
        } else if format == "csv" {
            assert!(exported.contains("\"rust-first, \"\"private\"\"\nsecond line\""));
        } else {
            assert!(exported.contains("## rust-edited"));
            assert!(exported.contains("Tags: rust-private"));
        }
    }
    assert_eq!(
        as_json(call(&app, "GET", "/export/xml", owner_token, Value::Null).await),
        (
            StatusCode::BAD_REQUEST,
            json!({"error":"Unsupported export format."})
        )
    );
    assert_eq!(
        as_json(call(&app, "DELETE", &path, owner_token, Value::Null).await),
        (StatusCode::NO_CONTENT, Value::Null)
    );
    assert_eq!(
        as_json(call(&app, "GET", &path, owner_token, Value::Null).await).0,
        StatusCode::NOT_FOUND
    );
    for user in [owner, outsider] {
        db.query(
            "DELETE FROM journal_entries WHERE user_id=$1",
            &[Parameter::Uuid(user)],
        )
        .await
        .unwrap();
        db.query(
            "DELETE FROM mood_entries WHERE user_id=$1",
            &[Parameter::Uuid(user)],
        )
        .await
        .unwrap();
        db.query(
            "DELETE FROM users WHERE id=$1",
            &[Parameter::Text(&user.to_string())],
        )
        .await
        .unwrap();
    }
    db.close().await;
}

#[tokio::test]
async fn sqlite_journal_scopes_crud_and_preserves_encryption_mood_streaks_and_exports() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    check(Arc::new(db)).await;
}

#[tokio::test]
async fn sqlite_journal_verifies_mood_helpers_plaintext_fallback_streaks_and_validation_bounds() {
    // Pure helpers parity
    assert_eq!(Mood::from_score(Some(0.0)), Mood::Struggling);
    assert_eq!(Mood::from_score(Some(6.0)), Mood::Radiant);
    assert_eq!(Mood::from_score(Some(3.4)), Mood::Neutral);
    assert_eq!(Mood::from_score(Some(3.6)), Mood::Good);
    assert_eq!(Mood::from_score(None), Mood::Neutral);
    assert_eq!(Mood::normalized_score(Some(1.0)), 0.0);
    assert_eq!(Mood::normalized_score(Some(3.0)), 0.5);
    assert_eq!(Mood::normalized_score(Some(5.0)), 1.0);
    assert_eq!(Mood::normalized_score(None), 0.5);
    assert_eq!(Mood::Struggling.score(), 1);
    assert_eq!(Mood::Radiant.score(), 5);
    assert_eq!(preview_text("  hello\n\n  world  "), "hello world");
    let truncated = preview_text(&"a".repeat(300));
    assert_eq!(truncated.chars().count(), 198);
    assert!(truncated.ends_with('…'));

    // Plaintext mode (no ENCRYPTION bond)
    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let registry = Arc::new(Registry::default());
    let store = JournalStore::open(db.clone(), registry.clone())
        .await
        .unwrap();
    let seed = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        db.clone(),
        &seed,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let app = auth
        .router()
        .merge(JournalEntries::new(store.clone(), auth).router());
    let (owner, token) = sign_up(&app).await;
    let tok = Some(token.as_str());

    // Empty streak is 0
    assert_eq!(
        as_json(call(&app, "GET", "/streak", tok, Value::Null).await),
        (StatusCode::OK, json!({"streak": 0}))
    );

    // Invalid UUID param, invalid written_at, overlong title, >50 tags, >64 char tag
    assert_eq!(
        as_json(call(&app, "GET", "/entries/not-a-uuid", tok, Value::Null).await).0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        as_json(
            call(
                &app,
                "POST",
                "/entries",
                tok,
                json!({"body": "ok", "written_at": "not-a-date"}),
            )
            .await
        )
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        as_json(
            call(
                &app,
                "POST",
                "/entries",
                tok,
                json!({"body": "ok", "title": "t".repeat(241)}),
            )
            .await
        )
        .0,
        StatusCode::BAD_REQUEST
    );
    let too_many_tags: Vec<String> = (0..51).map(|i| format!("t{i}")).collect();
    assert_eq!(
        as_json(
            call(
                &app,
                "POST",
                "/entries",
                tok,
                json!({"body": "ok", "tags": too_many_tags}),
            )
            .await
        )
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        as_json(
            call(
                &app,
                "POST",
                "/entries",
                tok,
                json!({"body": "ok", "tags": ["a".repeat(65)]}),
            )
            .await
        )
        .0,
        StatusCode::BAD_REQUEST
    );

    // Plaintext create without mood (defaults neutral) + prompt_id
    let prompt_id = Uuid::new_v4();
    let today = Utc::now().date_naive();
    let (status, created) = as_json(
        call(
            &app,
            "POST",
            "/entries",
            tok,
            json!({
                "title": "Plain",
                "body": "   one   two\n\nthree   ",
                "prompt_id": prompt_id,
                "written_at": today
            }),
        )
        .await,
    );
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created["mood"], "neutral");
    assert_eq!(created["word_count"], 3);
    assert_eq!(created["prompt"], prompt_id.to_string());
    let id: Uuid = created["id"].as_str().unwrap().parse().unwrap();

    // Updating mood when entry had no mood_id creates a new mood row; partial update preserves body
    let (status, patched) = as_json(
        call(
            &app,
            "PUT",
            &format!("/entries/{id}"),
            tok,
            json!({"mood": "good"}),
        )
        .await,
    );
    assert_eq!(status, StatusCode::OK);
    assert_eq!(patched["mood"], "good");
    assert_eq!(patched["body"], "   one   two\n\nthree   ");
    assert_eq!(patched["title"], "Plain");

    // Streak stops at gap (today + yesterday + 5 days ago => 2)
    let yesterday = today - Days::new(1);
    let five_ago = today - Days::new(5);
    for day in [yesterday, yesterday, five_ago] {
        let (st, _) = as_json(
            call(
                &app,
                "POST",
                "/entries",
                tok,
                json!({"body": "entry", "written_at": day}),
            )
            .await,
        );
        assert_eq!(st, StatusCode::CREATED);
    }
    assert_eq!(
        as_json(call(&app, "GET", "/streak", tok, Value::Null).await),
        (StatusCode::OK, json!({"streak": 2}))
    );

    // Legacy mixed row (corrupt body_encrypted + plaintext backup in body) falls back cleanly
    // when encryption is bonded (key rotation safety).
    db.query(
        "UPDATE journal_entries SET body_encrypted = 'not-valid-ciphertext' WHERE id = $1",
        &[Parameter::Uuid(id)],
    )
    .await
    .unwrap();
    let key = SecretValue::new("34".repeat(32));
    registry.bond(ENCRYPTION, Arc::new(Aes::new(Config::new(key)).unwrap()));
    let recovered = store.get(owner, id).await.unwrap().unwrap();
    assert_eq!(recovered.body, "   one   two\n\nthree   ");
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_journal_scopes_crud_and_preserves_encryption_mood_streaks_and_exports() {
    let endpoint = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL endpoint");
    let parsed =
        url::Url::parse(&endpoint).unwrap_or_else(|_| panic!("Invalid PostgreSQL fixture URL"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let db = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .unwrap();
    check(Arc::new(db)).await;
}
