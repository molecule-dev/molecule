use std::sync::Arc;

use async_trait::async_trait;
use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, DatabaseError, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_version_history::{
    CreateVersion, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, MAX_REASON_CHARS, OWNER_RESOLVER,
    TrustedVersionHistoryAdmin, VERSION_HISTORY_ADMIN_PERMISSION,
    VERSION_HISTORY_PERMISSION_ACTION, VERSION_HISTORY_PERMISSION_RESOURCE, VersionHistoryRoutes,
    VersionHistorySession, VersionOwnerContext, VersionOwnershipResolver, Versions,
    clear_ownership_resolvers, diff_snapshots, get_ownership_resolver, is_version_history_admin,
    json_equal, register_ownership_resolver, unregister_ownership_resolver,
};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_history_serializes_appends_and_enforces_parent_ownership() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_history_serializes_appends_and_enforces_parent_ownership() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated version-history database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database = Postgres::open(&address, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_history_backfills_legacy_defaults_for_published_clients() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated version-history database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let base = Postgres::open(&address, FailureReporter::default())
        .await
        .unwrap();
    let schema = format!("rust_versions_{}", Uuid::new_v4().simple());
    base.query(&format!("CREATE SCHEMA {schema}"), &[])
        .await
        .unwrap();
    let separator = if address.contains('?') { '&' } else { '?' };
    let scoped_address = format!("{address}{separator}options=-csearch_path%3D{schema}");
    let database = Arc::new(
        Postgres::open(&scoped_address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let scope = database
        .query("SELECT current_schema()::text AS name", &[])
        .await
        .unwrap();
    assert_eq!(scope.rows[0].get("name"), Some(&Cell::Text(schema.clone())));
    database.query(r#"CREATE TABLE versions (
        id UUID PRIMARY KEY NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
        version INTEGER NOT NULL CHECK (version >= 1), "userId" UUID, snapshot JSONB NOT NULL,
        changes JSONB, reason TEXT, "createdAt" TIMESTAMPTZ NOT NULL,
        CONSTRAINT uq_versions_resource_version UNIQUE ("resourceType", "resourceId", version)
    )"#, &[]).await.unwrap();
    let id = Uuid::new_v4();
    let resource = format!("rust-version-defaults-{}", Uuid::new_v4().simple());
    database
        .query(
            r#"INSERT INTO versions (id,"resourceType","resourceId",version,snapshot,"createdAt")
        VALUES ($1,'document',$2,1,'{"title":"Original"}','2024-01-01T00:00:00Z')"#,
            &[Parameter::Uuid(id), Parameter::Text(&resource)],
        )
        .await
        .unwrap();

    let versions = Versions::open(database.clone()).await.unwrap();
    assert_eq!(
        versions
            .get_version_by_id(id)
            .await
            .unwrap()
            .unwrap()
            .snapshot,
        json!({"title":"Original"})
    );
    let inserted = database
        .query(
            r#"INSERT INTO versions ("resourceType","resourceId",version,snapshot)
        VALUES ('document',$1,2,'{"title":"Published insert"}') RETURNING id::text AS id"#,
            &[Parameter::Text(&resource)],
        )
        .await
        .unwrap();
    let Some(Cell::Text(inserted_id)) = inserted.rows[0].get("id") else {
        panic!("expected the database-assigned identifier");
    };
    let latest = versions
        .get_latest_version("document", &resource)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(latest.id, Uuid::parse_str(inserted_id).unwrap());
    assert_eq!(latest.version.get(), 2);
    assert_eq!(latest.snapshot, json!({"title":"Published insert"}));
    drop(versions);
    Database::close(database.as_ref()).await;
    base.query(&format!("DROP SCHEMA {schema} CASCADE"), &[])
        .await
        .unwrap();
}

async fn contract(database: Arc<dyn Database>) {
    let versions = Versions::open(database.clone()).await.unwrap();
    let app_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &app_key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let app = auth
        .router()
        .merge(VersionHistoryRoutes::new(versions, auth, registry.clone()).router());
    let (owner, token) = register(&app, "owner").await;
    let (other, other_token) = register(&app, "other").await;
    let resource = format!("rust-history-{}", Uuid::new_v4().simple());
    let other_resource = format!("{resource}-other");
    registry.bond_named(
        OWNER_RESOLVER,
        "document",
        Arc::new(Owner {
            owner,
            prefix: resource.clone(),
        }),
    );
    let fallback = app
        .clone()
        .layer(Extension(TrustedVersionHistoryAdmin(other)));
    let path = format!("/document/{resource}/versions");
    let missing = "versionHistory.error.notFound";
    assert_eq!(call(&app, "GET", &path, None, Value::Null).await.0, 401);
    assert_eq!(
        call(&app, "GET", &path, Some(&other_token), Value::Null)
            .await
            .1["errorKey"],
        missing
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &path.replace("document", "unknown"),
            Some(&token),
            Value::Null
        )
        .await
        .0,
        404
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &path,
            Some(&token),
            json!({"reason":"missing"})
        )
        .await
        .1["errorKey"],
        "versionHistory.error.validationFailed"
    );

    let initial = json!({"snapshot":{"title":"draft","retired":null,"equal":[1]},"userId":other,"reason":"rust-initial"});
    let (status, first) = call(&app, "POST", &path, Some(&token), initial).await;
    assert_eq!(status, 201);
    assert_eq!(first["version"], 1);
    assert_eq!(first["userId"], json!(owner));
    assert!(first["changes"].is_null());
    let first_id = first["id"].as_str().unwrap();
    let next = json!({"snapshot":{"title":"published","added":null,"equal":[1.0]}});
    let (status, second) = call(&app, "POST", &path, Some(&token), next).await;
    assert_eq!(status, 201);
    let changes = json!({"title":{"before":"draft","after":"published"},"retired":{"before":null},"added":{"after":null}});
    assert_eq!(second["changes"], changes);
    let second_id = second["id"].as_str().unwrap();
    let compare = format!("/versions/{second_id}/diff/{first_id}");
    assert_eq!(
        call(&app, "GET", &compare, Some(&other_token), Value::Null)
            .await
            .1["errorKey"],
        "versionHistory.error.diffNotFound"
    );
    let diff = call(&app, "GET", &compare, Some(&token), Value::Null)
        .await
        .1;
    assert_eq!(diff["from"], first);
    assert_eq!(diff["to"], second);
    assert_eq!(diff["changes"], changes);

    let single = format!("/versions/{first_id}");
    assert_eq!(
        call(&app, "GET", &single, Some(&other_token), Value::Null)
            .await
            .0,
        404
    );
    assert_eq!(
        call(&fallback, "GET", &single, Some(&other_token), Value::Null)
            .await
            .1,
        first
    );
    assert_eq!(
        call(&app, "GET", &format!("{path}/0"), Some(&token), Value::Null)
            .await
            .1["errorKey"],
        "versionHistory.error.invalidVersion"
    );
    assert_eq!(
        call(&app, "GET", &format!("{path}/1"), Some(&token), Value::Null)
            .await
            .1,
        first
    );
    for selector in ["01draft", "1.99", "%EF%BB%BF%2B1draft"] {
        assert_eq!(
            call(
                &app,
                "GET",
                &format!("{path}/{selector}"),
                Some(&token),
                Value::Null
            )
            .await,
            (StatusCode::OK, first.clone())
        );
    }
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{path}/2draft"),
            Some(&other_token),
            Value::Null
        )
        .await
        .1["errorKey"],
        missing
    );
    let page = call(
        &app,
        "GET",
        &format!("{path}?limit=1&offset=1"),
        Some(&token),
        Value::Null,
    )
    .await
    .1;
    assert_eq!(
        page,
        json!({"data":[first.clone()],"total":2,"limit":1,"offset":1})
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{path}?limit=1draft&limit=2&offset=%EF%BB%BF1draft&offset=0"),
            Some(&token),
            Value::Null,
        )
        .await,
        (StatusCode::OK, page)
    );

    let restore = format!("{single}/restore");
    assert_eq!(
        call(&app, "POST", &restore, Some(&other_token), Value::Null)
            .await
            .0,
        404
    );
    let (status, restored) = call(&app, "POST", &restore, Some(&token), Value::Null).await;
    assert_eq!(status, 201);
    assert_eq!(restored["version"], 3);
    assert_eq!(restored["reason"], "Restored from version 1");
    assert_eq!(restored["snapshot"], first["snapshot"]);
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{path}/count"),
            Some(&token),
            Value::Null
        )
        .await
        .1,
        json!({"total":3})
    );

    let versions = Arc::new(Versions::open(database).await.unwrap());
    let mut tasks = tokio::task::JoinSet::new();
    for index in 0..8 {
        let versions = versions.clone();
        let resource = other_resource.clone();
        tasks.spawn(async move {
            versions
                .create_version(CreateVersion {
                    resource_type: "document".into(),
                    resource_id: resource,
                    user_id: None,
                    reason: None,
                    snapshot: json!({"index":index}),
                })
                .await
                .unwrap()
                .version
                .get()
        });
    }
    let mut numbers = Vec::new();
    while let Some(result) = tasks.join_next().await {
        numbers.push(result.unwrap());
    }
    numbers.sort_unstable();
    assert_eq!(numbers, (1..=8).collect::<Vec<_>>());
    let latest = versions
        .get_latest_version("document", &other_resource)
        .await
        .unwrap()
        .unwrap();
    let first_uuid = first_id.parse().unwrap();
    assert!(
        versions
            .diff_versions(first_uuid, latest.id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        versions
            .delete_versions_for_resource("document", &other_resource)
            .await
            .unwrap(),
        8
    );
    assert!(
        versions
            .get_latest_version("document", &other_resource)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        versions
            .delete_versions_for_resource("document", &resource)
            .await
            .unwrap(),
        3
    );
    assert_eq!(
        serde_json::to_value(diff_snapshots(&json!([1]), &json!([2]))).unwrap(),
        json!({"$value":{"before":[1],"after":[2]}})
    );
}

struct Owner {
    owner: Uuid,
    prefix: String,
}

#[async_trait]
impl VersionOwnershipResolver for Owner {
    async fn allows(&self, parent: VersionOwnerContext<'_>) -> Result<bool, DatabaseError> {
        Ok(parent.user_id == self.owner
            && parent.resource_type == "document"
            && parent.resource_id.starts_with(&self.prefix))
    }
}

async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-history-{label}-{}", Uuid::new_v4().simple());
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

#[tokio::test]
async fn version_history_registry_admin_helpers_non_uuid_routes_and_restore_validation_contract() {
    assert_eq!(VERSION_HISTORY_PERMISSION_ACTION, "manage");
    assert_eq!(VERSION_HISTORY_PERMISSION_RESOURCE, "versionHistory");
    assert_eq!(VERSION_HISTORY_ADMIN_PERMISSION, "versionHistory:manage");
    assert_eq!(DEFAULT_LIST_LIMIT, 20);
    assert_eq!(MAX_LIST_LIMIT, 500);
    assert_eq!(MAX_REASON_CHARS, 2_000);

    // Admin claim evaluation matches TS isVersionHistoryAdmin.
    assert!(!is_version_history_admin(&VersionHistorySession {
        user_id: None,
        is_admin: true,
        ..VersionHistorySession::default()
    }));
    let uid = Uuid::new_v4();
    assert!(!is_version_history_admin(&VersionHistorySession {
        user_id: Some(uid),
        ..VersionHistorySession::default()
    }));
    assert!(is_version_history_admin(&VersionHistorySession {
        user_id: Some(uid),
        is_admin: true,
        ..VersionHistorySession::default()
    }));
    assert!(is_version_history_admin(&VersionHistorySession {
        user_id: Some(uid),
        role: Some("admin".into()),
        ..VersionHistorySession::default()
    }));
    assert!(is_version_history_admin(&VersionHistorySession {
        user_id: Some(uid),
        roles: vec!["editor".into(), "admin".into()],
        ..VersionHistorySession::default()
    }));
    assert!(is_version_history_admin(&VersionHistorySession {
        user_id: Some(uid),
        permissions: vec![VERSION_HISTORY_ADMIN_PERMISSION.into()],
        ..VersionHistorySession::default()
    }));

    // Diff & json_equal edge cases.
    assert!(json_equal(
        &json!({"a": 1, "b": [2, 3]}),
        &json!({"b": [2.0, 3], "a": 1.0})
    ));
    assert!(!json_equal(&json!(1), &json!("1")));
    assert_eq!(
        serde_json::to_value(diff_snapshots(&Value::Null, &json!({"a": 1}))).unwrap(),
        json!({"a": {"after": 1}})
    );
    assert_eq!(
        serde_json::to_value(diff_snapshots(&Value::Null, &json!("hello"))).unwrap(),
        json!({"$value": {"after": "hello"}})
    );
    assert_eq!(
        serde_json::to_value(diff_snapshots(&json!("a"), &json!({"a": 1}))).unwrap(),
        json!({"$value": {"before": "a", "after": {"a": 1}}})
    );
    assert!(diff_snapshots(&json!({"k": [1, 2]}), &json!({"k": [1, 2]})).is_empty());

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let versions = Versions::open(database.clone()).await.unwrap();
    let app_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database, &app_key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let app = auth
        .router()
        .merge(VersionHistoryRoutes::new(versions, auth, registry.clone()).router());
    let (owner, token) = register(&app, "edge-owner").await;

    // Registry helper lifecycle: register, get, unregister, clear.
    assert!(get_ownership_resolver(&registry, "note").is_none());
    register_ownership_resolver(
        &registry,
        "note",
        Arc::new(Owner {
            owner,
            prefix: "n-".into(),
        }),
    );
    assert!(get_ownership_resolver(&registry, "note").is_some());
    assert!(unregister_ownership_resolver(&registry, "note"));
    assert!(!unregister_ownership_resolver(&registry, "note"));
    register_ownership_resolver(
        &registry,
        "document",
        Arc::new(Owner {
            owner,
            prefix: "d-".into(),
        }),
    );
    register_ownership_resolver(
        &registry,
        "project",
        Arc::new(Owner {
            owner,
            prefix: "p-".into(),
        }),
    );
    clear_ownership_resolvers(&registry);
    assert!(get_ownership_resolver(&registry, "document").is_none());
    assert!(get_ownership_resolver(&registry, "project").is_none());

    register_ownership_resolver(
        &registry,
        "document",
        Arc::new(Owner {
            owner,
            prefix: "d-".into(),
        }),
    );

    // Non-UUID path parameters return JSON 404 with exact errorKey (no 400 plain-text leak).
    let bad_read = call(
        &app,
        "GET",
        "/versions/not-a-uuid",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(bad_read.0, StatusCode::NOT_FOUND);
    assert_eq!(bad_read.1["errorKey"], "versionHistory.error.notFound");

    let bad_restore = call(
        &app,
        "POST",
        "/versions/not-a-uuid/restore",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(bad_restore.0, StatusCode::NOT_FOUND);
    assert_eq!(bad_restore.1["errorKey"], "versionHistory.error.notFound");

    let bad_diff = call(
        &app,
        "GET",
        "/versions/not-a-uuid/diff/also-bad",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(bad_diff.0, StatusCode::NOT_FOUND);
    assert_eq!(bad_diff.1["errorKey"], "versionHistory.error.diffNotFound");

    // Create accepts null/primitive snapshots and rejects overlong reason (>2000 chars).
    let (status, v1) = call(
        &app,
        "POST",
        "/document/d-1/versions",
        Some(&token),
        json!({"snapshot": null, "reason": "initial-null"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(v1["snapshot"].is_null());
    let v1_id = v1["id"].as_str().unwrap();

    let overlong_create = call(
        &app,
        "POST",
        "/document/d-1/versions",
        Some(&token),
        json!({"snapshot": "text", "reason": "x".repeat(MAX_REASON_CHARS + 1)}),
    )
    .await;
    assert_eq!(overlong_create.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        overlong_create.1["errorKey"],
        "versionHistory.error.validationFailed"
    );

    // Restore accepts empty body even WITH Content-Type: application/json, plus explicit reason, and rejects overlong reason.
    let empty_json_restore = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/versions/{v1_id}/restore"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(empty_json_restore.status(), StatusCode::CREATED);
    let restored_bytes = to_bytes(empty_json_restore.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let restored: Value = serde_json::from_slice(&restored_bytes).unwrap();
    assert_eq!(restored["reason"], "Restored from version 1");

    let custom_restore = call(
        &app,
        "POST",
        &format!("/versions/{v1_id}/restore"),
        Some(&token),
        json!({"reason": "manual rollback"}),
    )
    .await;
    assert_eq!(custom_restore.0, StatusCode::CREATED);
    assert_eq!(custom_restore.1["reason"], "manual rollback");

    let bad_restore_reason = call(
        &app,
        "POST",
        &format!("/versions/{v1_id}/restore"),
        Some(&token),
        json!({"reason": "y".repeat(MAX_REASON_CHARS + 1)}),
    )
    .await;
    assert_eq!(bad_restore_reason.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        bad_restore_reason.1["errorKey"],
        "versionHistory.error.validationFailed"
    );

    // List caps limit at MAX_LIST_LIMIT (500).
    let capped = call(
        &app,
        "GET",
        "/document/d-1/versions?limit=999999",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(capped.0, StatusCode::OK);
    assert_eq!(capped.1["limit"], MAX_LIST_LIMIT);
    assert_eq!(capped.1["total"], 3);
}
