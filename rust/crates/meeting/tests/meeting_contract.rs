use std::{path::Path, process::Command, sync::Arc};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    http::{StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_meeting::{Dialect, MeetingStore, Meetings};
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

async fn call(
    router: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let response = router
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1_000_000).await.unwrap();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, body)
}

async fn register(api: &Router) -> (Uuid, String) {
    let username = format!("rust-{}", Uuid::new_v4().simple());
    let (status, body) = call(
        api,
        "POST",
        "/users",
        None,
        json!({
            "username":username, "email":format!("{username}@example.test"),
            "password":Uuid::new_v4().to_string()
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        body["user"]["id"].as_str().unwrap().parse().unwrap(),
        body["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn native_api(database: Arc<dyn Database>, dialect: Dialect) -> Router {
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        database.clone(),
        &key,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let meetings = MeetingStore::open(database.clone(), dialect).await.unwrap();
    auth.router()
        .merge(Meetings::new(meetings, auth, Arc::new(Registry::default())).router())
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect) {
    let api = native_api(database.clone(), dialect).await;
    let (owner, token) = register(&api).await;
    let (other, other_token) = register(&api).await;
    let owner_token = Some(token.as_str());
    let stranger_token = Some(other_token.as_str());
    let root = "/meetings";

    assert_eq!(
        call(&api, "GET", root, None, Value::Null).await,
        (StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized."})),
    );
    let (status, invalid) = call(
        &api,
        "POST",
        root,
        owner_token,
        json!({
            "title":"", "attendees": [{"name":"Rust fixture", "email":"invalid"}]
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        invalid,
        json!({"error":"Validation failed", "errors":[
            {"field":"title", "message":"Too small: expected string to have >=1 characters", "code":"too_small"},
            {"field":"attendees.0.email", "message":"Invalid email address", "code":"invalid_format"}
        ]})
    );

    let parent_fixture = format!("{root}/00000000-0000-4000-8000-000000000002");
    let actions_fixture = format!("{parent_fixture}/action-items");
    let item_fixture = format!("{actions_fixture}/00000000-0000-4000-8000-000000000003");
    for (method, route, sample, errors) in [
        (
            "PUT",
            &parent_fixture,
            json!({"title":null,"status":"invalid","recording_url":"example.test","attendees":[{"name":2,"email":null}]}),
            json!([
                {"field":"title","message":"Invalid input: expected string, received null","code":"invalid_type"},
                {"field":"status","message":"Invalid option: expected one of \"scheduled\"|\"in_progress\"|\"completed\"|\"cancelled\"","code":"invalid_value"},
                {"field":"recording_url","message":"Invalid URL","code":"invalid_format"},
                {"field":"attendees.0.name","message":"Invalid input: expected string, received number","code":"invalid_type"},
                {"field":"attendees.0.email","message":"Invalid input: expected string, received null","code":"invalid_type"}
            ]),
        ),
        (
            "POST",
            &actions_fixture,
            json!({"description":3,"assignee":false,"due_date":5,"source_excerpt":{}}),
            json!([
                {"field":"description","message":"Invalid input: expected string, received number","code":"invalid_type"},
                {"field":"assignee","message":"Invalid input: expected string, received boolean","code":"invalid_type"},
                {"field":"due_date","message":"Invalid input: expected string, received number","code":"invalid_type"},
                {"field":"source_excerpt","message":"Invalid input: expected string, received object","code":"invalid_type"}
            ]),
        ),
        (
            "PUT",
            &item_fixture,
            json!({"description":"","is_completed":"false"}),
            json!([
                {"field":"description","message":"Too small: expected string to have >=1 characters","code":"too_small"},
                {"field":"is_completed","message":"Invalid input: expected boolean, received string","code":"invalid_type"}
            ]),
        ),
    ] {
        assert_eq!(
            call(&api, method, route, owner_token, sample).await,
            (
                StatusCode::BAD_REQUEST,
                json!({"error":"Validation failed", "errors":errors})
            )
        );
    }

    let description = format!("rust-{}", "💚".repeat(1995));
    let (status, meeting) = call(
        &api,
        "POST",
        root,
        owner_token,
        json!({
            "title": "rust-meeting",
            "description": description,
            "owner_id": other,
            "status": "cancelled",
            "scheduled_at": "2026-06-01T09:30:00+02:00",
            "attendees": [{ "name": "Rust attendee", "email": "rust-test@example.test" }]
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(meeting["owner_id"], owner.to_string());
    assert_eq!(meeting["status"], "scheduled");
    assert_eq!(meeting["scheduled_at"], "2026-06-01T07:30:00.000Z");
    assert_eq!(meeting["duration_seconds"], 0);
    assert_eq!(meeting["description"], description);
    assert_eq!(meeting["attendees"][0]["email"], "rust-test@example.test");

    let (status, past) = call(
        &api,
        "POST",
        root,
        owner_token,
        json!({"title":"rust-completed"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(past["status"], "completed");
    assert_eq!(past["attendees"], json!([]));
    let parent_id: Uuid = meeting["id"].as_str().unwrap().parse().unwrap();
    let parent = format!("{root}/{parent_id}");
    let actions = format!("{parent}/action-items");

    for (route, body, field) in [
        (
            root,
            json!({"title":"rust-invalid", "scheduled_at":"rust-invalid-date"}),
            "scheduled_at",
        ),
        (
            actions.as_str(),
            json!({"description":"rust-invalid", "due_date":"rust-invalid-date"}),
            "due_date",
        ),
    ] {
        let (status, response) = call(&api, "POST", route, owner_token, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(response["errors"][0]["field"], field);
    }

    assert_eq!(
        call(&api, "GET", &format!("{parent}/"), owner_token, Value::Null).await,
        (StatusCode::OK, meeting.clone())
    );
    let (_, found) = call(
        &api,
        "GET",
        "/meetings?status=scheduled&page=1&limit=1",
        owner_token,
        Value::Null,
    )
    .await;
    assert_eq!(found, json!({"data":[meeting],"total":1}));
    let (_, next) = call(
        &api,
        "GET",
        "/meetings?status=scheduled&page=2&limit=1",
        owner_token,
        Value::Null,
    )
    .await;
    assert_eq!(next, json!({"data":[],"total":1}));
    for route in [
        "/meetings?status=scheduled&page=0x2&limit=0b1",
        "/meetings?status=scheduled&page=1&limit=0",
        "/meetings?status=scheduled&page=1&limit=-1",
    ] {
        assert_eq!(
            call(&api, "GET", route, owner_token, Value::Null).await,
            (StatusCode::OK, json!({"data":[],"total":1}))
        );
    }
    let (status, repeated) = call(
        &api,
        "GET",
        "/meetings?page=1&page=2&status=scheduled&status=completed",
        owner_token,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(repeated["total"], 2);
    assert_eq!(repeated["data"], json!([past, meeting]));
    let (_, stranger) = call(&api, "GET", root, stranger_token, Value::Null).await;
    assert_eq!(stranger, json!({"data":[],"total":0}));

    let meeting_missing = (StatusCode::NOT_FOUND, json!({"error":"Meeting not found"}));
    assert_eq!(
        call(
            &api,
            "GET",
            &format!("{root}/{}", parent_id.simple()),
            owner_token,
            Value::Null
        )
        .await,
        meeting_missing
    );
    for (method, input) in [
        ("GET", Value::Null),
        ("PUT", json!({"status":"cancelled"})),
        ("DELETE", Value::Null),
    ] {
        assert_eq!(
            call(&api, method, &parent, stranger_token, input).await,
            meeting_missing
        );
    }
    assert_eq!(
        call(&api, "GET", &actions, stranger_token, Value::Null).await,
        meeting_missing
    );
    assert_eq!(
        call(
            &api,
            "POST",
            &actions,
            stranger_token,
            json!({"description":"rust-denied"})
        )
        .await,
        meeting_missing
    );

    let (status, action) = call(
        &api,
        "POST",
        &actions,
        owner_token,
        json!({
            "description":"rust-send-recap", "assignee":"Rust attendee", "due_date":"2026-06-13",
            "source_excerpt":"rust-fixture excerpt"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(action["meeting_id"], parent_id.to_string());
    assert_eq!(action["due_date"], "2026-06-13");
    assert_eq!(action["is_completed"], false);
    assert_eq!(
        call(&api, "GET", &actions, owner_token, Value::Null)
            .await
            .1,
        json!([action])
    );
    assert_eq!(
        call(
            &api,
            "GET",
            &format!("{actions}/"),
            owner_token,
            Value::Null
        )
        .await,
        (StatusCode::OK, json!([action]))
    );
    let action_id = action["id"].as_str().unwrap();
    let single = format!("{actions}/{action_id}");
    let wrong_parent = format!(
        "{root}/{}/action-items/{action_id}",
        past["id"].as_str().unwrap()
    );
    let missing_action = (
        StatusCode::NOT_FOUND,
        json!({"error":"Action item not found"}),
    );
    assert_eq!(
        call(
            &api,
            "DELETE",
            &format!("{actions}/{}", action_id.replace('-', "")),
            owner_token,
            Value::Null
        )
        .await,
        missing_action
    );
    assert_eq!(
        call(
            &api,
            "PUT",
            &single,
            stranger_token,
            json!({"is_completed":true})
        )
        .await,
        missing_action
    );
    assert_eq!(
        call(&api, "DELETE", &wrong_parent, owner_token, Value::Null).await,
        missing_action
    );
    let (status, updated) = call(
        &api,
        "PUT",
        &format!("{single}/"),
        owner_token,
        json!({
            "is_completed":true, "assignee":null, "due_date":null
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["is_completed"], true);
    assert!(updated["assignee"].is_null());
    assert!(updated["due_date"].is_null());
    assert_eq!(updated["updated_at"], action["updated_at"]);

    let (started, ended) = tokio::join!(
        call(
            &api,
            "PUT",
            &parent,
            owner_token,
            json!({
                "started_at":"2026-06-01T07:30:00.000Z", "summary":"rust-actual summary"
            })
        ),
        call(
            &api,
            "PUT",
            &parent,
            owner_token,
            json!({
                "ended_at":"2026-06-01T07:31:30.500Z", "recording_url":"https://example.test/rust-recording"
            })
        )
    );
    assert_eq!(started.0, StatusCode::OK);
    assert_eq!(ended.0, StatusCode::OK);
    let (status, updated) = call(&api, "GET", &parent, owner_token, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["duration_seconds"], 91);
    assert_eq!(updated["summary"], "rust-actual summary");
    assert_eq!(updated["updated_at"], meeting["updated_at"]);
    assert_eq!(
        updated["recording_url"],
        "https://example.test/rust-recording"
    );

    assert_eq!(
        call(&api, "DELETE", &single, owner_token, Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(&api, "DELETE", &single, owner_token, Value::Null).await,
        missing_action
    );
    assert_eq!(
        call(
            &api,
            "POST",
            &actions,
            owner_token,
            json!({"description":"rust-delete by cascade"})
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        call(&api, "DELETE", &parent, owner_token, Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(&api, "GET", &actions, owner_token, Value::Null).await,
        meeting_missing
    );
    let remaining = database
        .query(
            "SELECT id FROM meeting_action_items WHERE meeting_id = $1",
            &[Parameter::Uuid(parent_id)],
        )
        .await
        .unwrap();
    assert!(remaining.rows.is_empty());

    for user in [owner, other] {
        database
            .query(
                "DELETE FROM meetings WHERE owner_id=$1",
                &[Parameter::Uuid(user)],
            )
            .await
            .unwrap();
        database
            .query(
                "DELETE FROM users WHERE id=$1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

#[tokio::test]
async fn sqlite_meetings_scope_records_and_action_items() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database), Dialect::Sqlite).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL fixture database named rust-*"]
async fn postgres_meetings_scope_records_and_action_items() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("PostgreSQL fixture URL");
    assert!(
        url.split('?')
            .next()
            .and_then(|url| url.rsplit('/').next())
            .is_some_and(|database| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap_or_else(|_| panic!("could not open PostgreSQL fixture"));
    contract(Arc::new(database), Dialect::Postgres).await;
}

#[tokio::test]
#[ignore = "requires the published Express meeting package and a disposable rust-prefixed PostgreSQL database"]
async fn meetings_share_http_contract_and_database_with_the_published_provider() {
    let modules = std::env::var_os("MOLECULE_TEST_MEETING_JS_MODULES").unwrap();
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    let target = url::Url::parse(&address).unwrap();
    assert!(matches!(
        target.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]")
    ));
    assert!(target.path().starts_with("/rust-"));
    let database = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let api = native_api(database.clone(), Dialect::Postgres).await;
    let (owner, token) = register(&api).await;
    let (stranger, stranger_token) = register(&api).await;
    let owner_token = Some(token.as_str());
    let stranger_token = Some(stranger_token.as_str());
    let root = "/meetings";
    let (status, seeded) = call(
        &api,
        "POST",
        root,
        owner_token,
        json!({"title":"rust-meeting-from-axum", "scheduled_at":"2026-06-01T09:30:00+02:00"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let seeded_id = seeded["id"].as_str().unwrap().to_owned();
    let meeting = format!("{root}/{seeded_id}");
    let actions = format!("{meeting}/action-items");
    let (status, action) = call(
        &api,
        "POST",
        &actions,
        owner_token,
        json!({"description":"rust action from Axum", "due_date":"2026-06-03"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let seeded_action = action["id"].as_str().unwrap().to_owned();
    let native_action = format!("{actions}/{seeded_action}");

    let reference = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/meeting-reference.mjs");
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("TZ", "Etc/UTC")
            .env("MOLECULE_TEST_POSTGRESQL_URL", address)
            .arg(reference)
            .arg(modules)
            .arg(owner.to_string())
            .arg(stranger.to_string())
            .arg(seeded_id)
            .arg(seeded_action)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        output.status.success(),
        "published Express meeting fixture failed"
    );
    let published: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(published["native"], json!([200, seeded]));
    assert_eq!(published["nativeActions"], json!([200, [action]]));
    let created_id = published["created"][1]["id"].as_str().unwrap();
    let created_meeting = format!("{root}/{created_id}");
    let created_action_id = published["createdAction"][1]["id"].as_str().unwrap();
    let created_actions = format!("{created_meeting}/action-items");
    let created_action = format!("{created_actions}/{created_action_id}");
    let nested_mismatch = format!("{created_actions}/{}", action["id"].as_str().unwrap());
    let invalid = json!({"title":"", "attendees":[{"name":"rust","email":"invalid"}]});
    for (field, method, path, actor, body) in [
        ("unauthorized", "GET", root, None, Value::Null),
        (
            "isolated",
            "GET",
            meeting.as_str(),
            stranger_token,
            Value::Null,
        ),
        ("invalid", "POST", root, owner_token, invalid),
        ("updated", "GET", meeting.as_str(), owner_token, Value::Null),
        (
            "nestedMismatch",
            "PUT",
            nested_mismatch.as_str(),
            owner_token,
            json!({"is_completed":true}),
        ),
        (
            "list",
            "GET",
            "/meetings?status=scheduled&page=1&limit=1",
            owner_token,
            Value::Null,
        ),
    ] {
        let (status, data) = call(&api, method, path, actor, body).await;
        assert_eq!(
            json!([status.as_u16(), data]),
            published[field],
            "published meeting response for {field}"
        );
    }
    let (status, data) = call(&api, "GET", &created_meeting, owner_token, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(data, published["created"][1]);
    let (status, data) = call(&api, "GET", &created_actions, owner_token, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(data, json!([published["createdAction"][1]]));
    let (status, data) = call(&api, "GET", &actions, owner_token, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(data, json!([published["updatedAction"][1]]));
    for route in [&created_action, &native_action, &created_meeting, &meeting] {
        assert_eq!(
            call(&api, "DELETE", route, owner_token, Value::Null).await,
            (StatusCode::NO_CONTENT, Value::Null)
        );
    }
    database.close().await;
}
