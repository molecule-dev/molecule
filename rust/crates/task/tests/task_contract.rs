use std::sync::Arc;

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    http::{StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_task::{TaskStore, Tasks};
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

struct FixtureTranslations;

impl Translator for FixtureTranslations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-task-locale {key}")
    }
}

async fn assert_body_validation(app: &Router, token: Option<&str>, task: &str) {
    let issue = |field, code, message| json!({"field":field,"code":code,"message":message});
    let cases = [
        (
            "POST",
            "/tasks",
            json!({"title":7,"description":null,"parent_id":"rust-invalid-id","priority":3.5,"due_date":false,"due_time":19,"recurrence_rule":[],"position":"0"}),
            vec![
                issue(
                    "title",
                    "invalid_type",
                    "Invalid input: expected string, received number",
                ),
                issue(
                    "description",
                    "invalid_type",
                    "Invalid input: expected string, received null",
                ),
                issue("parent_id", "invalid_format", "Invalid UUID"),
                issue(
                    "priority",
                    "invalid_type",
                    "Invalid input: expected int, received number",
                ),
                issue(
                    "due_date",
                    "invalid_type",
                    "Invalid input: expected string, received boolean",
                ),
                issue(
                    "due_time",
                    "invalid_type",
                    "Invalid input: expected string, received number",
                ),
                issue(
                    "recurrence_rule",
                    "invalid_type",
                    "Invalid input: expected string, received array",
                ),
                issue(
                    "position",
                    "invalid_type",
                    "Invalid input: expected number, received string",
                ),
            ],
        ),
        (
            "PUT",
            task,
            json!({"title":"","description":null,"priority":0,"is_completed":"no"}),
            vec![
                issue(
                    "title",
                    "too_small",
                    "Too small: expected string to have >=1 characters",
                ),
                issue(
                    "description",
                    "invalid_type",
                    "Invalid input: expected string, received null",
                ),
                issue(
                    "priority",
                    "too_small",
                    "Too small: expected number to be >=1",
                ),
                issue(
                    "is_completed",
                    "invalid_type",
                    "Invalid input: expected boolean, received string",
                ),
            ],
        ),
        (
            "POST",
            "/tasks/reorder",
            json!({"tasks":[{},null,{"id":"rust-invalid-id","position":[]}]}),
            vec![
                issue(
                    "tasks.0.id",
                    "invalid_type",
                    "Invalid input: expected string, received undefined",
                ),
                issue(
                    "tasks.0.position",
                    "invalid_type",
                    "Invalid input: expected number, received undefined",
                ),
                issue(
                    "tasks.1",
                    "invalid_type",
                    "Invalid input: expected object, received null",
                ),
                issue("tasks.2.id", "invalid_format", "Invalid UUID"),
                issue(
                    "tasks.2.position",
                    "invalid_type",
                    "Invalid input: expected number, received array",
                ),
            ],
        ),
    ];
    for (method, path, payload, errors) in cases {
        assert_eq!(
            call(app, method, path, token, payload).await,
            (
                StatusCode::BAD_REQUEST,
                json!({"error":"Validation failed","errors":errors})
            )
        );
    }
}

async fn assert_contract(db: Arc<dyn Database>) {
    let seed = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        db.clone(),
        &seed,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let store = TaskStore::open(db.clone()).await.unwrap();
    let registry = Arc::new(Registry::default());
    let app = auth
        .router()
        .merge(Tasks::new(store, auth, registry.clone()).router());
    let (owner, token) = register(&app).await;
    let (other, other_token) = register(&app).await;
    let as_owner = Some(token.as_str());
    let as_other = Some(other_token.as_str());
    assert_eq!(
        call(&app, "GET", "/tasks", None, Value::Null).await,
        (StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized."}))
    );
    let (status, invalid) = call(&app, "POST", "/tasks", as_owner, json!({"title":""})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid["errors"][0]["field"], "title");
    let today = chrono::Utc::now().date_naive().to_string();
    let (status, parent) = call(&app, "POST", "/tasks", as_owner, json!({
        "title":"rust-Parent","description":"rust-description","due_date":today,"due_time":"19:30",
        "recurrence_rule":"every 2 WEEKS","position":2.25,"owner_id":other,"is_completed":true
    })).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(parent["due_date"], today);
    assert_eq!(parent["due_time"], "19:30");
    assert_eq!(parent["priority"], 4);
    assert_eq!(parent["completed"], false);
    assert_eq!(parent["recurring"], "weekly");
    assert_eq!(parent["position"], 2.25);
    assert!(parent.get("owner_id").is_none());
    let id = parent["id"].as_str().unwrap();
    let path = format!("/tasks/{id}");
    assert_body_validation(&app, as_owner, &path).await;
    let title = format!("rust-{}", "💚".repeat(995));
    let (status, child) = call(
        &app,
        "POST",
        "/tasks",
        as_owner,
        json!({
            "title":title,"parent_id":id,"priority":3.0,"position":1.5
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(child["title"], title);
    assert_eq!(child["parent_id"], id);
    let (status, peer) = call(
        &app,
        "POST",
        "/tasks",
        as_owner,
        json!({
            "title":"rust-Peer","due_date":"2026-03-15","priority":4,"position":-1.25
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, row) = call(
        &app,
        "POST",
        "/tasks",
        as_other,
        json!({
            "title":"rust-Foreign","priority":4,"position":6
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let foreign = row["id"].as_str().unwrap();
    let foreign_path = format!("/tasks/{foreign}");
    let (status, list) = call(&app, "GET", "/tasks", as_owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let ids = list
        .as_array()
        .unwrap()
        .iter()
        .map(|task| task["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        ids,
        [
            peer["id"].as_str().unwrap(),
            id,
            child["id"].as_str().unwrap()
        ]
    );
    let children = format!("/tasks?parent_id={id}");
    assert_eq!(
        call(&app, "GET", &children, as_owner, Value::Null).await.1[0]["id"],
        child["id"]
    );
    let (_, page) = call(
        &app,
        "GET",
        "/tasks?limit=1&offset=1",
        as_owner,
        Value::Null,
    )
    .await;
    assert_eq!(page.as_array().unwrap().len(), 1);
    assert_eq!(page[0]["id"], id);
    assert_eq!(
        call(
            &app,
            "GET",
            "/tasks?limit=0x1&offset=0b1",
            as_owner,
            Value::Null
        )
        .await,
        (StatusCode::OK, page)
    );
    let invalid = "/tasks?parent_id=x&parent_id=y&due_date=x&due_date=y&filter=tomorrow&limit=Infinity&offset=-1";
    let issue = |field, code, message| json!({"field":field,"code":code,"message":message});
    assert_eq!(
        call(&app, "GET", invalid, as_owner, Value::Null).await,
        (
            StatusCode::BAD_REQUEST,
            json!({"error":"Validation failed","errors":[
                issue("parent_id","invalid_type","Invalid input: expected string, received array"),
                issue("due_date","invalid_type","Invalid input: expected string, received array"),
                issue("filter","invalid_value","Invalid option: expected one of \"today\"|\"upcoming\""),
                issue("limit","invalid_type","Invalid input: expected number, received Infinity"),
                issue("offset","too_small","Too small: expected number to be >=0")
            ]})
        )
    );
    let (_, filtered) = call(&app, "GET", "/tasks?filter=today", as_owner, Value::Null).await;
    assert_eq!(filtered.as_array().unwrap().len(), 1);
    assert_eq!(filtered[0]["id"], id);
    let (status, completed) = call(
        &app,
        "PUT",
        &path,
        as_owner,
        json!({
            "is_completed":true,"title":"rust-Completed","recurrence_rule":"every 1 year"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(completed["completed"], true);
    assert!(
        completed["completed_at"]
            .as_str()
            .is_some_and(|time| time.ends_with('Z'))
    );
    assert_eq!(completed["title"], "rust-Completed");
    assert_eq!(completed["recurring"], "yearly");
    assert_eq!(completed["updated_at"], parent["updated_at"]);
    let (_, repeated) = call(&app, "PUT", &path, as_owner, json!({"is_completed":true})).await;
    assert_eq!(repeated["completed_at"], completed["completed_at"]);
    assert_eq!(repeated["updated_at"], parent["updated_at"]);
    let (_, completed_list) =
        call(&app, "GET", "/tasks?completed=true", as_owner, Value::Null).await;
    assert_eq!(completed_list.as_array().unwrap().len(), 1);
    assert_eq!(completed_list[0]["id"], id);
    assert_eq!(
        call(
            &app,
            "GET",
            "/tasks?completed=false&completed=",
            as_owner,
            Value::Null
        )
        .await,
        (StatusCode::OK, completed_list)
    );
    let (_, upcoming) = call(&app, "GET", "/tasks?filter=upcoming", as_owner, Value::Null).await;
    assert_eq!(upcoming.as_array().unwrap().len(), 1);
    assert_eq!(upcoming[0]["id"], peer["id"]);
    let (status, uncompleted) = call(
        &app,
        "PUT",
        &path,
        as_owner,
        json!({"is_completed":false,"due_date":null,"recurrence_rule":null}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(uncompleted["completed"], false);
    assert!(uncompleted["completed_at"].is_null());
    assert!(uncompleted["due_date"].is_null());
    assert!(uncompleted["recurring"].is_null());
    let legacy_time = chrono::DateTime::parse_from_rfc3339("2026-01-02T00:00:00.000Z")
        .unwrap()
        .to_utc();
    db.query(
        "UPDATE tasks SET completed_at=$2 WHERE id=$1",
        &[
            Parameter::Uuid(Uuid::parse_str(id).unwrap()),
            Parameter::Timestamp(legacy_time),
        ],
    )
    .await
    .unwrap();
    let (status, unchanged) =
        call(&app, "PUT", &path, as_owner, json!({"is_completed":false})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(unchanged["completed_at"], "2026-01-02T00:00:00.000Z");
    assert_eq!(unchanged["updated_at"], parent["updated_at"]);
    let (status, reordered) = call(
        &app,
        "POST",
        "/tasks/reorder",
        as_owner,
        json!({
            "tasks":[{"id":id,"position":-5.5},{"id":foreign,"position":-99}]
        }),
    )
    .await;
    assert_eq!((status, reordered), (StatusCode::OK, json!({"updated":1})));
    let (_, owned) = call(&app, "GET", "/tasks", as_owner, Value::Null).await;
    assert_eq!(owned[0]["id"], id);
    assert_eq!(owned[0]["position"], -5.5);
    assert_eq!(owned[0]["updated_at"], parent["updated_at"]);
    assert_eq!(
        call(&app, "GET", &foreign_path, as_other, Value::Null)
            .await
            .1["position"],
        6.0
    );
    for (method, body) in [
        ("GET", Value::Null),
        ("PUT", json!({"title":"rust-foreign"})),
        ("DELETE", Value::Null),
    ] {
        assert_eq!(
            call(&app, method, &path, as_other, body).await,
            (StatusCode::NOT_FOUND, json!({"error":"Task not found"}))
        );
    }
    assert_eq!(
        call(&app, "DELETE", &path, as_owner, Value::Null).await,
        (StatusCode::NO_CONTENT, Value::Null)
    );
    assert_eq!(
        call(&app, "GET", &path, as_owner, Value::Null).await.0,
        StatusCode::NOT_FOUND
    );
    registry.bond(I18N, Arc::new(FixtureTranslations));
    for (method, route, token, body, status, key) in [
        (
            "GET",
            "/tasks",
            None,
            Value::Null,
            StatusCode::UNAUTHORIZED,
            "resource.error.unauthorized",
        ),
        (
            "GET",
            "/tasks?limit=0",
            as_owner,
            Value::Null,
            StatusCode::BAD_REQUEST,
            "validation.failed",
        ),
        (
            "POST",
            "/tasks",
            as_owner,
            json!({"title":null}),
            StatusCode::BAD_REQUEST,
            "validation.failed",
        ),
        (
            "GET",
            &path,
            as_other,
            Value::Null,
            StatusCode::NOT_FOUND,
            "task.notFound",
        ),
    ] {
        let (returned_status, returned_body) = call(&app, method, route, token, body).await;
        assert_eq!(returned_status, status);
        assert_eq!(returned_body["error"], format!("rust-task-locale {key}"));
    }
    for user in [owner, other] {
        db.query(
            "DELETE FROM tasks WHERE owner_id=$1",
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
async fn sqlite_tasks_scope_ordering_filters_completion_and_reorder() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    assert_contract(Arc::new(db)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_tasks_scope_ordering_filters_completion_and_reorder() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let parsed = url::Url::parse(&url).unwrap_or_else(|_| panic!("Invalid PostgreSQL fixture URL"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    assert_contract(Arc::new(db)).await;
}
