use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use async_trait::async_trait;
use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use chrono::{TimeDelta, Utc};
use molecule_api::{
    bond::Registry,
    data_store::{DataStore, Identifier},
    database::{Database, DatabaseError, ErrorKind, Parameter},
    jwt::{Algorithm, JwtProvider},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_trash::{
    RESTORE_CALLBACK, RestoreCallback, Trash, TrashItem, TrashRoutes, TrashedItem,
    TrustedTrashAdmin,
};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_trash_covers_restore_rollback_ownership_and_retention() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database), true).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_trash_covers_restore_rollback_and_ownership() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated trash database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database = Postgres::open(&address, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database), false).await;
}

#[tokio::test]
async fn trash_admin_requires_an_opted_in_router_and_signed_session_claims() {
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let signer = JsonWebToken::hmac(Algorithm::HS256, &key).unwrap();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let app = auth.router().merge(
        TrashRoutes::new(
            Trash::open(database.clone()).await.unwrap(),
            auth.clone(),
            registry.clone(),
        )
        .router(),
    );
    let console = TrashRoutes::new(Trash::open(database).await.unwrap(), auth, registry)
        .with_session_admin()
        .router();
    let (_, owner) = register(&app, "rust-trash-owner").await;
    let (_, reviewer) = register(&app, "rust-trash-reviewer").await;
    let (created, item) = call(
        &app,
        "POST",
        "/document/rust-review-fixture/trash",
        Some(&owner),
        json!({"snapshot":{"title":"rust body"}}),
    )
    .await;
    assert_eq!(created, StatusCode::CREATED);
    let read = format!("/trash/{}", item["id"].as_str().unwrap());
    let initial = signer.verify(&reviewer, Default::default()).unwrap().claims;
    assert_eq!(
        call(&console, "GET", &read, Some(&reviewer), Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    for (name, value) in [
        ("isAdmin", json!(true)),
        ("role", json!("admin")),
        ("roles", json!(["member", "admin"])),
        ("permissions", json!(["trash:manage"])),
    ] {
        let mut claims = initial.clone();
        claims.insert(name.to_owned(), value);
        let ticket = signer.sign(claims, Default::default()).unwrap();
        assert_eq!(
            call(&app, "GET", &read, Some(&ticket), Value::Null).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            call(&console, "GET", &read, Some(&ticket), Value::Null).await,
            (StatusCode::OK, item.clone())
        );
    }
    let mut claims = initial;
    claims.insert("permissions".into(), json!(["trash:read"]));
    let ticket = signer.sign(claims, Default::default()).unwrap();
    assert_eq!(
        call(&console, "GET", &read, Some(&ticket), Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
}

async fn contract(database: Arc<dyn Database>, isolate_expiry: bool) {
    let fixture = format!("rust-trash-{}", Uuid::new_v4().simple());
    let table = Identifier::new(&fixture).unwrap();
    database
        .query(
            &format!(
                "CREATE TABLE {table} (id UUID PRIMARY KEY NOT NULL, snapshot JSONB NOT NULL)"
            ),
            &[],
        )
        .await
        .unwrap();
    let task = tokio::spawn(run_contract(database.clone(), fixture, isolate_expiry));
    let result = task.await;
    database
        .query(&format!("DROP TABLE {table}"), &[])
        .await
        .unwrap();
    result.unwrap();
}

async fn run_contract(database: Arc<dyn Database>, fixture: String, isolate_expiry: bool) {
    let store = Trash::open(database.clone()).await.unwrap();
    let auth_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &auth_key, AuthConfig::default())
        .await
        .unwrap();
    let bonds = Arc::new(Registry::default());
    let app = auth
        .router()
        .merge(TrashRoutes::new(store, auth, bonds.clone()).router());
    let (owner, token) = register(&app, "owner").await;
    let (other, other_token) = register(&app, "other").await;
    let admin = app.clone().layer(Extension(TrustedTrashAdmin(other)));
    let path = format!("/document/{fixture}/trash");
    let create = json!({"snapshot":{"title":"Rust fixture"},"reason":"rust-test","userId":other});
    assert_eq!(call(&app, "POST", &path, None, create.clone()).await.0, 401);
    assert_eq!(
        call(
            &app,
            "POST",
            &path,
            Some(&token),
            json!({"reason":7,"ttlMs":0})
        )
        .await
        .1,
        json!({"error":"snapshot: Invalid input, reason: Invalid input: expected string, received number, ttlMs: Too small: expected number to be >0","errorKey":"trash.error.validationFailed"})
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &path,
            Some(&token),
            json!({"snapshot":{},"ttlMs":1.25})
        )
        .await
        .1["error"],
        "ttlMs: Invalid input: expected int, received number"
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &path,
            Some(&token),
            json!({"snapshot":{},"ttlMs":1e16})
        )
        .await
        .1["error"],
        "ttlMs: Too big: expected int to be <=9007199254740991"
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &path,
            Some(&token),
            json!({"snapshot":{},"ttlMs":0})
        )
        .await
        .1["errorKey"],
        "trash.error.validationFailed"
    );
    let (status, item) = call(&app, "POST", &path, Some(&token), create).await;
    assert_eq!(status, 201);
    assert_eq!(item["userId"], json!(owner));
    assert_eq!(item["resourceId"], fixture);
    let item_id: Uuid = item["id"].as_str().unwrap().parse().unwrap();
    let read = format!("/trash/{item_id}");
    let restore = format!("{read}/restore");
    let purge = format!("{read}/purge");
    let no_access = "trash.error.notFound";
    assert_eq!(
        call(&app, "GET", &read, Some(&other_token), Value::Null)
            .await
            .1["errorKey"],
        no_access
    );
    assert_eq!(
        call(&app, "POST", &restore, Some(&other_token), Value::Null)
            .await
            .0,
        404
    );
    assert_eq!(
        call(&app, "POST", &purge, Some(&other_token), Value::Null)
            .await
            .0,
        404
    );
    assert_eq!(
        call(&app, "POST", &restore, Some(&token), Value::Null)
            .await
            .0,
        501
    );
    assert_eq!(
        call(&admin, "GET", &read, Some(&other_token), Value::Null)
            .await
            .1,
        item
    );
    let filter = format!("/trash?userId={other}");
    assert_eq!(
        call(&app, "GET", &filter, Some(&token), Value::Null)
            .await
            .1,
        json!({"data":[item],"total":1,"limit":20,"offset":0})
    );
    assert_eq!(
        call(&admin, "GET", &filter, Some(&other_token), Value::Null)
            .await
            .1["total"],
        0
    );
    assert_eq!(
        call(
            &app,
            "GET",
            "/trash/count?userId=rust-malformed",
            Some(&token),
            Value::Null
        )
        .await,
        (StatusCode::OK, json!({"total":1}))
    );
    assert_eq!(
        call(
            &app,
            "GET",
            "/trash/count?resourceType=note&resourceType=folder",
            Some(&token),
            Value::Null
        )
        .await,
        (StatusCode::OK, json!({"total":1}))
    );
    assert_eq!(
        call(
            &app,
            "GET",
            "/trash?limit=1draft&limit=2&offset=%EF%BB%BF1draft&offset=0",
            Some(&token),
            Value::Null
        )
        .await,
        (
            StatusCode::OK,
            json!({"data":[],"total":1,"limit":1,"offset":1})
        )
    );
    let (bad_filter, body) = call(
        &admin,
        "GET",
        "/trash/count?userId=rust-malformed",
        Some(&other_token),
        Value::Null,
    )
    .await;
    assert_eq!(bad_filter, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(body["errorKey"], "trash.error.countFailed");

    let callback = Arc::new(Callback {
        table: Identifier::new(&fixture).unwrap(),
        fail: AtomicBool::new(true),
    });
    bonds.bond_named(RESTORE_CALLBACK, "document", callback.clone());
    assert_eq!(
        call(&app, "POST", &restore, Some(&token), Value::Null)
            .await
            .1["errorKey"],
        "trash.error.restoreFailed"
    );
    let parent_store = DataStore::new(database.clone());
    assert!(
        parent_store
            .find_by_id(&callback.table, Parameter::Uuid(item_id))
            .await
            .unwrap()
            .is_none()
    );
    assert!(call(&app, "GET", &read, Some(&token), Value::Null).await.1["restoredAt"].is_null());

    callback.fail.store(false, Ordering::Relaxed);
    let (left, right) = tokio::join!(
        call(&app, "POST", &restore, Some(&token), Value::Null),
        call(&app, "POST", &restore, Some(&token), Value::Null)
    );
    let (success, repeated) = if left.0 == 200 {
        (left, right)
    } else {
        (right, left)
    };
    assert_eq!(success.0, 200);
    assert_eq!(success.1["restoredBy"], json!(owner));
    assert!(!success.1["restoredAt"].is_null());
    assert!(matches!(repeated.0.as_u16(), 404 | 409));
    assert_eq!(parent_store.count(&callback.table, &[]).await.unwrap(), 1);
    assert_eq!(
        call(&app, "GET", "/trash/count", Some(&token), Value::Null)
            .await
            .1,
        json!({"total":0})
    );
    assert_eq!(
        call(
            &app,
            "GET",
            "/trash/count?includeInactive=1",
            Some(&token),
            Value::Null
        )
        .await
        .1,
        json!({"total":1})
    );
    assert_eq!(
        call(
            &app,
            "GET",
            "/trash/count?includeInactive=1&includeInactive=true",
            Some(&token),
            Value::Null
        )
        .await
        .1,
        json!({"total":0})
    );

    let (status, purged) = call(&app, "POST", &purge, Some(&token), Value::Null).await;
    assert_eq!(status, 200);
    assert!(!purged["purgedAt"].is_null());
    assert_eq!(purged["snapshot"], item["snapshot"]);
    assert_eq!(
        call(&app, "POST", &purge, Some(&token), Value::Null)
            .await
            .0,
        404
    );
    let store = Trash::open(database).await.unwrap();
    assert!(
        store
            .get_active_trashed_item("document", &fixture)
            .await
            .unwrap()
            .is_none()
    );
    assert!(store.purge_item_hard(item_id).await.unwrap());
    assert!(!store.purge_item_hard(item_id).await.unwrap());
    let (created, row) = call(
        &app,
        "POST",
        &path,
        Some(&token),
        json!({"snapshot":{"title":"rust decimal"},"ttlMs":1.0}),
    )
    .await;
    assert_eq!(created, StatusCode::CREATED);
    let ttl = chrono::DateTime::parse_from_rfc3339(row["expiresAt"].as_str().unwrap()).unwrap()
        - chrono::DateTime::parse_from_rfc3339(row["trashedAt"].as_str().unwrap()).unwrap();
    assert_eq!(ttl.num_milliseconds(), 1);
    assert!(
        store
            .purge_item_hard(row["id"].as_str().unwrap().parse().unwrap())
            .await
            .unwrap()
    );

    if isolate_expiry {
        let expiring = store
            .trash_item(TrashItem {
                resource_type: "document".into(),
                resource_id: fixture.clone(),
                snapshot: json!(null),
                user_id: None,
                reason: None,
                ttl_ms: Some(1),
            })
            .await
            .unwrap();
        let future = Utc::now() + TimeDelta::seconds(10);
        assert_eq!(store.purge_expired(future).await.unwrap(), 1);
        assert_eq!(store.purge_expired(future).await.unwrap(), 0);
        assert!(
            !store
                .get_trashed_item_by_id(expiring.id)
                .await
                .unwrap()
                .unwrap()
                .is_active()
        );
        assert_eq!(
            store
                .delete_trash_for_resource("document", &fixture)
                .await
                .unwrap(),
            1
        );
    }
}

struct Callback {
    table: Identifier,
    fail: AtomicBool,
}

#[async_trait]
impl RestoreCallback for Callback {
    async fn restore(&self, item: &TrashedItem, data: &DataStore<'_>) -> Result<(), DatabaseError> {
        let fields = [
            (Identifier::new("id").unwrap(), Parameter::Uuid(item.id)),
            (
                Identifier::new("snapshot").unwrap(),
                Parameter::Json(&item.snapshot),
            ),
        ];
        data.create(&self.table, &fields, &[]).await?;
        if self.fail.load(Ordering::Relaxed) {
            return Err(DatabaseError::new(ErrorKind::Query, None, None));
        }
        Ok(())
    }
}

async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-trash-{label}-{}", Uuid::new_v4().simple());
    let (status, response) = call(
        app,
        "POST",
        "/users",
        None,
        json!({"username":name,"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        response["user"]["id"].as_str().unwrap().parse().unwrap(),
        response["accessToken"].as_str().unwrap().into(),
    )
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path);
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        request = request.header(header::CONTENT_TYPE, "application/json");
        Body::from(body.to_string())
    };
    let response = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        },
    )
}
