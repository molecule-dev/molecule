use std::{path::Path, process::Command, sync::Arc, time::Duration};

use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
};
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, User},
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_project::{Dialect, ProjectStore, Projects};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_projects_preserve_owner_isolation_and_merge_configuration() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    contract(database, Dialect::Sqlite, "rust-project-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_projects_preserve_owner_isolation_and_merge_configuration() {
    let target = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated project database");
    assert!(
        target
            .rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&target, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-project-{}", Uuid::new_v4().simple());
    let check = {
        let database = database.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(database, Dialect::Postgres, &prefix).await }).await
    };
    database
        .query(
            "DELETE FROM users WHERE username LIKE $1",
            &[Parameter::Text(&format!("{prefix}%"))],
        )
        .await
        .unwrap();
    check.unwrap();
}

#[tokio::test]
#[ignore = "requires pinned Express projects and an isolated PostgreSQL database"]
async fn projects_share_rust_initialized_postgres_with_the_published_service() {
    let target = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated project database");
    assert!(
        target
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&target, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-project-{}", Uuid::new_v4().simple());
    let check = {
        let database = database.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { compare_projects(database, &target, &prefix).await }).await
    };
    database
        .query(
            "DELETE FROM users WHERE username LIKE $1",
            &[Parameter::Text(&format!("{prefix}%"))],
        )
        .await
        .unwrap();
    check.unwrap();
}

async fn compare_projects(database: Arc<dyn Database>, target: &str, prefix: &str) {
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let store = ProjectStore::open(database, Dialect::Postgres)
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(Projects::new(store, auth, Arc::new(Registry::default())).router());
    let owner = signup(&app, &format!("{prefix}-owner")).await;
    let stranger = signup(&app, &format!("{prefix}-stranger")).await;
    let created = request(
        &app,
        "POST",
        "/projects",
        Some(&owner),
        json!({
            "name":prefix, "projectType":"api", "packages":["rust-alpha"],
            "framework":"axum", "productionRegion":"rust-region",
        }),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED);
    let native_id = created.body["id"].as_str().unwrap();
    let native_path = format!("/projects/{native_id}");
    let first_update = request(
        &app,
        "PATCH",
        &native_path,
        Some(&owner),
        json!({
            "settings":{"native":true}, "envVars":{"RUST_FIXTURE":"native"},
        }),
    )
    .await;
    assert_eq!(first_update.status, StatusCode::OK);
    let disposable = request(
        &app,
        "POST",
        "/projects",
        Some(&owner),
        json!({"name":format!("{prefix}-delete"),"projectType":"static"}),
    )
    .await;
    assert_eq!(disposable.status, StatusCode::CREATED);
    let disposable_id = disposable.body["id"].as_str().unwrap();
    let output = tokio::task::spawn_blocking({
        let target = target.to_owned();
        let prefix = prefix.to_owned();
        let owner = owner.id.clone();
        let stranger = stranger.id.clone();
        let native_id = native_id.to_owned();
        let disposable_id = disposable_id.to_owned();
        move || {
            let fixture = std::env::var_os("MOLECULE_TEST_PROJECT_JS_MODULES").unwrap();
            let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/project-reference.mjs");
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .env("MOLECULE_TEST_POSTGRESQL_URL", target)
                .arg(script)
                .arg(fixture)
                .arg(prefix)
                .arg(owner)
                .arg(stranger)
                .arg(native_id)
                .arg(disposable_id)
                .output()
                .unwrap()
        }
    })
    .await
    .unwrap();
    assert!(output.status.success(), "published projects fixture failed");
    let published: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        published["createStatus"], 201,
        "published PostgreSQL create"
    );
    let read = request(&app, "GET", &native_path, Some(&owner), Value::Null).await;
    assert_eq!(read.status, StatusCode::OK);
    assert_eq!(read.body, published["nativeUpdated"]);
    assert_eq!(
        read.body["settings"],
        json!({"native":true,"published":"rust-value"})
    );
    assert_eq!(
        read.body["envVars"],
        json!({"RUST_FIXTURE":"native","RUST_FIXTURE_SECOND":"published"})
    );
    let published_id = published["createdId"].as_str().unwrap();
    let published_path = format!("/projects/{published_id}");
    let read_published = request(&app, "GET", &published_path, Some(&owner), Value::Null).await;
    assert_eq!(read_published.status, StatusCode::OK);
    assert_eq!(read_published.body, published["created"]);
    assert_eq!(read_published.body["slug"], format!("{prefix}-2"));
    let denied = request(&app, "GET", &published_path, Some(&stranger), Value::Null).await;
    assert_eq!(
        json!([denied.status.as_u16(), denied.body]),
        published["denied"]
    );
    let deleted = request(
        &app,
        "GET",
        &format!("/projects/{disposable_id}"),
        Some(&owner),
        Value::Null,
    )
    .await;
    assert_eq!(
        json!([deleted.status.as_u16(), deleted.body]),
        published["deleted"]
    );
    let listed = request(&app, "GET", "/projects", Some(&owner), Value::Null).await;
    assert_eq!(listed.status, StatusCode::OK);
    let mut projects = listed.body.as_array().unwrap().clone();
    projects.sort_by(|first, second| {
        first["slug"]
            .as_str()
            .unwrap()
            .cmp(second["slug"].as_str().unwrap())
    });
    assert_eq!(json!(projects), published["ownerProjects"]);
    let removed = request(&app, "DELETE", &published_path, Some(&owner), Value::Null).await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT);
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect, prefix: &str) {
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let store = ProjectStore::open(database.clone(), dialect).await.unwrap();
    let registry = Arc::new(Registry::default());
    let (sender, mut events) = unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(Track(sender)));
    let app = auth
        .router()
        .merge(Projects::new(store, auth, registry).router());
    let owner = signup(&app, &format!("{prefix}-owner")).await;
    let stranger = signup(&app, &format!("{prefix}-other")).await;

    request(&app, "GET", "/projects", None, Value::Null)
        .await
        .error(StatusCode::UNAUTHORIZED, "user.error.unauthorized");
    request(
        &app,
        "POST",
        "/projects",
        Some(&owner),
        json!({"name":prefix}),
    )
    .await
    .error(StatusCode::BAD_REQUEST, "project.error.nameAndTypeRequired");
    request(
        &app,
        "POST",
        "/projects",
        Some(&owner),
        json!({"name":prefix,"projectType":"unknown"}),
    )
    .await
    .error(StatusCode::BAD_REQUEST, "project.error.invalidType");

    let payload = json!({
        "name":prefix,"projectType":"full-stack","framework":"react",
        "template":"rust-fixture","packages":["rust-package"],"productionRegion":"eu"
    });
    let (first, second) = tokio::join!(
        request(&app, "POST", "/projects", Some(&owner), payload.clone()),
        request(&app, "POST", "/projects", Some(&owner), payload),
    );
    assert_eq!(first.status, StatusCode::CREATED);
    assert_eq!(second.status, StatusCode::CREATED);
    let mut slugs = [
        first.body["slug"].as_str().unwrap().to_owned(),
        second.body["slug"].as_str().unwrap().to_owned(),
    ];
    slugs.sort();
    assert_eq!(slugs, [prefix.to_owned(), format!("{prefix}-2")]);
    assert_eq!(first.body["userId"], owner.id);
    assert_eq!(first.body["sandboxStatus"], "stopped");
    assert_eq!(first.body["productionRegion"], "eu");
    assert_eq!(first.body["templateSlug"], Value::Null);
    assert_eq!(first.body["envVars"], json!({}));
    for _ in 0..2 {
        let event = receive(&mut events).await;
        assert_eq!(event.name, "project.created");
        assert_eq!(event.user_id.as_deref(), Some(owner.id.as_str()));
        assert_eq!(
            json!(event.properties),
            json!({"projectType":"full-stack","framework":"react","template":"rust-fixture","packages":"rust-package"})
        );
    }

    let id = first.body["id"].as_str().unwrap();
    let route = format!("/projects/{id}");
    assert_eq!(
        request(&app, "GET", "/projects", Some(&stranger), Value::Null)
            .await
            .body,
        json!([])
    );
    assert_eq!(
        request(&app, "GET", "/projects", Some(&owner), Value::Null)
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        2
    );
    for method in ["GET", "PATCH", "DELETE"] {
        request(
            &app,
            method,
            &route,
            Some(&stranger),
            json!({"projectType":"unsupported"}),
        )
        .await
        .error(StatusCode::FORBIDDEN, "project.error.forbidden");
    }
    request(
        &app,
        "PATCH",
        &route,
        Some(&owner),
        json!({"projectType":"unsupported"}),
    )
    .await
    .error(StatusCode::BAD_REQUEST, "project.error.invalidType");

    verify_updates(&app, &owner, &route).await;
    let removed = request(&app, "DELETE", &route, Some(&owner), Value::Null).await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT);
    assert_eq!(removed.body, Value::Null);
    let event = receive(&mut events).await;
    assert_eq!(event.name, "project.deleted");
    assert_eq!(event.user_id.as_deref(), Some(owner.id.as_str()));
    assert_eq!(json!(event.properties), json!({"projectId":id}));
    request(&app, "GET", &route, Some(&owner), Value::Null)
        .await
        .error(StatusCode::FORBIDDEN, "project.error.forbidden");
    let rows = database
        .query(
            "SELECT id FROM projects WHERE id = $1",
            &[Parameter::Uuid(id.parse().unwrap())],
        )
        .await
        .unwrap();
    assert!(rows.rows.is_empty());
}

async fn verify_updates(app: &Router, owner: &Actor, route: &str) {
    let branding = json!({
        "appName":"rust-example","brandColor":"#123456","appDescription":"project fixture",
        "source":"user","logoSize":64
    });
    let updated = request(
        app,
        "PATCH",
        route,
        Some(owner),
        json!({
            "name":"rust-renamed","settings":{"nested":{"old":true}},"envVars":{"RUST_BASE":"fixture"},
            "sandboxId":"rust-sandbox","sandboxStatus":"running","framework":"react",
            "packages":["rust-new"],"projectType":"app","templateSlug":"rust-start","brandingSpec":branding
        }),
    )
    .await;
    assert_eq!(updated.status, StatusCode::OK);
    assert_eq!(updated.body["brandingSpec"], branding);
    assert_eq!(updated.body["sandboxStatus"], "running");
    assert_eq!(updated.body["sandboxId"], "rust-sandbox");
    assert_eq!(updated.body["packages"], json!(["rust-new"]));
    assert_eq!(updated.body["projectType"], "app");
    assert_eq!(updated.body["templateSlug"], "rust-start");

    let (left, right) = tokio::join!(
        request(
            app,
            "PATCH",
            route,
            Some(owner),
            json!({"settings":{"left":true,"nested":{"new":true}},"envVars":{"RUST_LEFT":"left"}})
        ),
        request(
            app,
            "PATCH",
            route,
            Some(owner),
            json!({"settings":{"right":true},"envVars":{"RUST_RIGHT":"right"},"framework":null,"brandingSpec":null})
        )
    );
    assert_eq!(left.status, StatusCode::OK);
    assert_eq!(right.status, StatusCode::OK);
    let read = request(app, "GET", route, Some(owner), Value::Null).await;
    assert_eq!(read.status, StatusCode::OK);
    assert_eq!(read.headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(read.body["name"], "rust-renamed");
    assert_eq!(
        read.body["settings"],
        json!({"left":true,"right":true,"nested":{"new":true}})
    );
    assert_eq!(
        read.body["envVars"],
        json!({"RUST_BASE":"fixture","RUST_LEFT":"left","RUST_RIGHT":"right"})
    );
    assert_eq!(read.body["framework"], Value::Null);
    assert_eq!(read.body["brandingSpec"], Value::Null);
}

struct Track(UnboundedSender<Event>);

#[async_trait]
impl Analytics for Track {
    async fn identify(&self, _user: User) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        assert!(self.0.send(event).is_ok());
        Ok(())
    }

    async fn page(&self, _page: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

async fn receive(events: &mut UnboundedReceiver<Event>) -> Event {
    tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap()
}

struct Actor {
    id: String,
    access: String,
}

async fn signup(app: &Router, username: &str) -> Actor {
    let created = request(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username":username,"email":format!("{username}@example.test"),
            "password":Uuid::new_v4().to_string()
        }),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED);
    Actor {
        id: created.body["user"]["id"].as_str().unwrap().to_owned(),
        access: created.body["accessToken"].as_str().unwrap().to_owned(),
    }
}

struct Response {
    status: StatusCode,
    headers: HeaderMap,
    body: Value,
}

impl Response {
    #[track_caller]
    fn error(&self, status: StatusCode, key: &str) {
        assert_eq!(self.status, status, "public key: {}", self.body["errorKey"]);
        assert_eq!(self.body["errorKey"], key);
    }
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    actor: Option<&Actor>,
    body: Value,
) -> Response {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(actor) = actor {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {}", actor.access));
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let response = app
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    let (head, body) = response.into_parts();
    let bytes = to_bytes(body, 128 * 1024).await.unwrap();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    Response {
        status: head.status,
        headers: head.headers,
        body,
    }
}
