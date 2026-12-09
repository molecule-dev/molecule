use std::sync::Arc;

use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use chrono::{TimeZone, Utc};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
    jwt::{Algorithm, JwtProvider, SignOptions, VerifyOptions},
    permissions::{CreateRole, PERMISSIONS, Permission, PermissionsProvider},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_permissions_custom::CustomPermissions;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_status_page::{StatusPage, StatusStore, TrustedStatusClaims};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-is-admin", "true");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(
            request
                .body(Body::from(body.to_string()))
                .expect("fixture request"),
        )
        .await
        .expect("fixture response");
    let (response, body) = response.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.expect("response bytes");
    (
        response.status,
        serde_json::from_slice(&bytes).expect("JSON response"),
    )
}

async fn register(app: &Router) -> (Uuid, String) {
    let (status, reply) = call(
        app,
        "POST",
        "/users",
        None,
        json!({"username":format!("rust-status-{}",Uuid::new_v4().simple()),"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        reply["user"]["id"]
            .as_str()
            .expect("account id")
            .parse()
            .expect("uuid"),
        reply["accessToken"]
            .as_str()
            .expect("session token")
            .to_owned(),
    )
}

async fn contract(database: Arc<dyn Database>) {
    let store = StatusStore::open(database.clone())
        .await
        .expect("migrated status store");
    let session_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &session_key, AuthConfig::default())
        .await
        .expect("session service");
    let registry = Arc::new(Registry::default());
    let page = StatusPage::new(store, auth.clone(), registry.clone());
    let app = auth.router().merge(page.router());
    let (admin, token) = register(&app).await;
    let (viewer, viewer_token) = register(&app).await;
    let name = format!("rust-status-{}", Uuid::new_v4());
    let new =
        json!({"name":name,"url":"https://status.example/rust-health","groupName":"rust-edge"});
    let (anonymous, _) = call(&app, "POST", "/status/services", None, new.clone()).await;
    assert_eq!(anonymous, StatusCode::UNAUTHORIZED);
    let (denied, body) = call(&app, "POST", "/status/services", Some(&token), new.clone()).await;
    assert_eq!(denied, StatusCode::FORBIDDEN);
    assert_eq!(body["errorKey"], "status.error.forbidden");
    let (_, public) = call(&app, "GET", "/status/services", None, Value::Null).await;
    assert!(
        !public
            .as_array()
            .expect("services list")
            .iter()
            .any(|service| service["name"] == name)
    );

    let permissions = Arc::new(CustomPermissions::new(false));
    let role = permissions
        .create_role(CreateRole {
            name: "rust-status-operator".to_owned(),
            description: None,
            permissions: vec![Permission {
                action: "manage".to_owned(),
                resource: "status".to_owned(),
                ..Permission::default()
            }],
        })
        .await
        .expect("operator role");
    permissions
        .assign(&format!("user:{admin}"), &role.name, None)
        .await
        .expect("assign operator");
    registry.bond(PERMISSIONS, permissions);
    let invalid = call(
        &app,
        "POST",
        "/status/services",
        Some(&token),
        json!({"name":"rust-invalid","url":"https://user:fixture@status.example/","method":"BAD"}),
    )
    .await;
    assert_eq!(invalid.0, StatusCode::BAD_REQUEST);
    assert_eq!(invalid.1["errorKey"], "status.error.validationFailed");
    let (created, body) = call(&app, "POST", "/status/services", Some(&token), new).await;
    assert_eq!(created, StatusCode::CREATED);
    let service = body["props"]["id"]
        .as_str()
        .expect("service id")
        .parse::<Uuid>()
        .expect("uuid");
    assert_eq!(body["props"]["method"], "GET");
    assert_eq!(body["props"]["expectedStatus"], 200);
    assert_eq!(body["props"]["timeoutMs"], 10_000);
    assert_eq!(body["props"]["intervalMs"], 60_000);
    assert_eq!(body["props"]["enabled"], true);
    let service_path = format!("/status/services/{service}");
    let (status, visible) = call(&app, "GET", "/status", None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(visible["status"], "operational");
    assert_eq!(
        visible["services"]
            .as_array()
            .expect("summary")
            .iter()
            .find(|row| row["id"] == service.to_string())
            .expect("service summary")["status"],
        "unknown"
    );

    let denied = call(
        &app,
        "PATCH",
        &service_path,
        Some(&viewer_token),
        json!({"name":"rust-viewer-write"}),
    )
    .await;
    assert_eq!(denied.0, StatusCode::FORBIDDEN);
    let crafted_claim = app.clone().layer(Extension(TrustedStatusClaims {
        user: admin,
        is_admin: true,
        ..TrustedStatusClaims::default()
    }));
    let denied = call(
        &crafted_claim,
        "DELETE",
        &service_path,
        Some(&viewer_token),
        Value::Null,
    )
    .await;
    assert_eq!(denied.0, StatusCode::FORBIDDEN);
    let signer = JsonWebToken::hmac(Algorithm::HS256, &session_key).unwrap();
    let mut granted = signer
        .verify(&viewer_token, VerifyOptions::default())
        .unwrap()
        .claims;
    granted.remove("exp");
    granted.insert("permissions".to_owned(), json!(["status:manage"]));
    let operator = signer.sign(granted, SignOptions::default()).unwrap();
    let (granted, body) = call(
        &app,
        "PATCH",
        &service_path,
        Some(&operator),
        json!({"groupName":"rust-edge"}),
    )
    .await;
    assert_eq!(granted, StatusCode::OK);
    assert_eq!(body["props"]["groupName"], "rust-edge");
    let patched = call(
        &app,
        "PATCH",
        &service_path,
        Some(&token),
        json!({"method":"HEAD","timeoutMs":3000,"unexpected":"ignored"}),
    )
    .await;
    assert_eq!(patched.0, StatusCode::OK);
    assert_eq!(patched.1["props"]["id"], service.to_string());
    assert_eq!(patched.1["props"]["method"], "HEAD");
    assert_eq!(patched.1["props"]["timeoutMs"], 3000);
    assert_eq!(patched.1["props"]["groupName"], "rust-edge");
    assert!(patched.1["props"].get("unexpected").is_none());

    let (status, configured) = call(
        &app,
        "PATCH",
        &service_path,
        Some(&token),
        json!({"method":"POST","expectedStatus":204,"timeoutMs":2000,"intervalMs":7000,"enabled":false}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(configured["props"]["enabled"], false);
    let (status, reset) = call(
        &app,
        "PATCH",
        &service_path,
        Some(&token),
        json!({"name":"rust-renamed-service"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reset["props"]["name"], "rust-renamed-service");
    assert_eq!(reset["props"]["method"], "GET");
    assert_eq!(reset["props"]["expectedStatus"], 200);
    assert_eq!(reset["props"]["timeoutMs"], 10_000);
    assert_eq!(reset["props"]["intervalMs"], 60_000);
    assert_eq!(reset["props"]["enabled"], true);
    assert_eq!(reset["props"]["groupName"], "rust-edge");

    let now = Utc
        .with_ymd_and_hms(2026, 12, 7, 18, 0, 0)
        .single()
        .expect("fixture timestamp");
    for (kind, latency, minute) in [("up", 12, 0), ("degraded", 503, 1), ("down", 940, 2)] {
        database.query("INSERT INTO \"checks\" (\"id\",\"serviceId\",\"status\",\"latencyMs\",\"checkedAt\") VALUES ($1,$2,$3,$4,$5)",&[Parameter::Uuid(Uuid::new_v4()),Parameter::Uuid(service),Parameter::Text(kind),Parameter::Integer(latency),Parameter::Timestamp(now + chrono::Duration::minutes(minute))]).await.expect("monitor writes check");
        let (status, summary) = call(&app, "GET", "/status", None, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            summary["status"],
            if kind == "up" { "operational" } else { kind }
        );
        let current = summary["services"]
            .as_array()
            .expect("services")
            .iter()
            .find(|entry| entry["id"] == service.to_string())
            .expect("summary service");
        assert_eq!(current["latencyMs"], latency);
    }
    let (_, recent) = call(&app, "GET", &service_path, None, Value::Null).await;
    assert_eq!(
        recent["props"]["recentChecks"]
            .as_array()
            .expect("history")
            .len(),
        3
    );
    assert_eq!(recent["props"]["recentChecks"][0]["status"], "down");

    let incident_body = json!({"serviceId":service,"title":"rust-network incident","severity":"major","status":"investigating","startedAt":now});
    let mut unknown_service = incident_body.clone();
    unknown_service["serviceId"] = json!(Uuid::new_v4());
    let (status, missing) = call(
        &app,
        "POST",
        "/status/incidents",
        Some(&token),
        unknown_service,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(missing["errorKey"], "status.error.serviceNotFound");
    assert_eq!(
        call(
            &app,
            "POST",
            "/status/incidents",
            Some(&viewer_token),
            incident_body.clone()
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (status, incident) = call(
        &app,
        "POST",
        "/status/incidents",
        Some(&token),
        incident_body,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let incident_id = incident["props"]["id"].as_str().expect("incident id");
    let incident_path = format!("/status/incidents/{incident_id}");
    let (status, live) = call(
        &app,
        "GET",
        "/status/incidents?status=investigating&limit=1",
        None,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(live[0]["id"], incident_id);
    for lifecycle in ["identified", "monitoring", "resolved"] {
        let (status, body) = call(
            &app,
            "PATCH",
            &incident_path,
            Some(&token),
            json!({"status":lifecycle,"resolvedAt":now+chrono::Duration::minutes(3)}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["props"]["status"], lifecycle);
    }
    let (_, resolved) = call(
        &app,
        "GET",
        "/status/incidents?status=resolved",
        None,
        Value::Null,
    )
    .await;
    assert!(
        resolved
            .as_array()
            .expect("incident history")
            .iter()
            .any(|entry| entry["id"] == incident_id)
    );
    let (_, still_down) = call(&app, "GET", "/status", None, Value::Null).await;
    assert_eq!(still_down["status"], "down");

    database.query("INSERT INTO \"uptimeWindows\" (\"id\",\"serviceId\",\"window\",\"uptimePct\",\"totalChecks\",\"upChecks\",\"avgLatencyMs\") VALUES ($1,$2,'24h',96.25,4,3,17.5)",&[Parameter::Uuid(Uuid::new_v4()),Parameter::Uuid(service)]).await.expect("monitor writes uptime window");
    let uptime_path = format!("/status/uptime?serviceId={service}");
    let (status, uptime) = call(&app, "GET", &uptime_path, None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(uptime[0]["window"], "24h");
    assert_eq!(uptime[0]["uptimePct"].as_f64(), Some(96.25));
    assert_eq!(uptime[0]["avgLatencyMs"].as_f64(), Some(17.5));

    let (status, deleted) = call(&app, "DELETE", &service_path, Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(deleted, json!({"props":{"id":service}}));
    assert_eq!(
        call(&app, "GET", &service_path, None, Value::Null).await.1["errorKey"],
        "status.error.serviceNotFound"
    );
    assert_eq!(
        call(&app, "GET", &uptime_path, None, Value::Null).await.1,
        json!([])
    );
    let (_, history) = call(
        &app,
        "GET",
        "/status/incidents?status=resolved",
        None,
        Value::Null,
    )
    .await;
    assert!(
        !history
            .as_array()
            .expect("incident history")
            .iter()
            .any(|entry| entry["id"] == incident_id)
    );
    for id in [admin, viewer] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&id.to_string())],
            )
            .await
            .expect("delete fixture account");
    }
    database.close().await;
}

#[tokio::test]
async fn sqlite_status_page_roles_snapshots_incidents_and_cascading_delete() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .expect("SQLite fixture");
    contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_status_page_roles_snapshots_incidents_and_cascading_delete() {
    let endpoint =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set disposable PostgreSQL endpoint");
    let url =
        url::Url::parse(&endpoint).unwrap_or_else(|_| panic!("invalid PostgreSQL fixture URL"));
    assert!(
        url.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .expect("PostgreSQL fixture");
    contract(Arc::new(database)).await;
}
