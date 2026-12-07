use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use molecule_api::database::{Database, Parameter};
use molecule_api_address::Addresses;
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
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
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let (meta, body) = response.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    (
        meta.status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn account(app: &Router) -> (Uuid, String) {
    let (status, data) = call(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username": format!("rust-{}", Uuid::new_v4()), "password": Uuid::new_v4(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        Uuid::parse_str(data["user"]["id"].as_str().unwrap()).unwrap(),
        data["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn address_contract(database: Arc<dyn Database>) {
    let signing_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &signing_key, AuthConfig::default())
        .await
        .unwrap();
    let address = Addresses::new(database.clone(), auth.clone())
        .await
        .unwrap();
    let app = auth.router().merge(address.router());
    let (user, token) = account(&app).await;
    let (stranger, stranger_token) = account(&app).await;
    let (status, data) = call(&app, "GET", "/addresses", None, Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(data["errorKey"], "resource.error.unauthorized");
    let (status, data) = call(
        &app,
        "POST",
        "/addresses",
        Some(&token),
        json!({ "countryIso": "123" }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(data["errorKey"], "address.error.validationFailed");

    let body = json!({
        "label": "rust-shipping", "recipientName": "Rust recipient", "line1": "Test address",
        "city": "Fixture city", "postalCode": "00000", "countryIso": "us", "isDefaultShipping": true,
        "userId": stranger
    });
    let (status, first) = call(&app, "POST", "/addresses", Some(&token), body.clone()).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(first["countryIso"], "US");
    assert_eq!(first["userId"], user.to_string());
    assert_eq!(first["isDefaultShipping"], true);
    assert!(first["line2"].is_null());
    let first_path = format!("/addresses/{}", first["id"].as_str().unwrap());
    let (status, _) = call(&app, "GET", &first_path, Some(&stranger_token), Value::Null).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, second) = call(&app, "POST", "/addresses", Some(&token), body).await;
    assert_eq!(status, StatusCode::CREATED);
    let second_path = format!("/addresses/{}", second["id"].as_str().unwrap());
    let (status, list) = call(&app, "GET", "/addresses", Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["data"][0]["id"], second["id"]);
    assert_eq!(list["data"][1]["isDefaultShipping"], false);
    let (status, _) = call(
        &app,
        "POST",
        &format!("{first_path}/default"),
        Some(&token),
        json!({ "kind": "shipping" }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, updated) = call(
        &app,
        "PATCH",
        &first_path,
        Some(&token),
        json!({ "countryIso": "gb", "isDefaultBilling": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["countryIso"], "GB");
    assert_eq!(updated["isDefaultShipping"], true);
    assert_eq!(updated["isDefaultBilling"], true);
    let (status, _) = call(
        &app,
        "DELETE",
        &first_path,
        Some(&stranger_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    for path in [first_path, second_path] {
        let (status, _) = call(&app, "DELETE", &path, Some(&token), Value::Null).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
    }
    let (_, list) = call(&app, "GET", "/addresses", Some(&token), Value::Null).await;
    assert_eq!(list["data"], json!([]));
    for id in [user, stranger] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&id.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

#[tokio::test]
async fn sqlite_address_routes_and_owner_isolation() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    address_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_address_routes_and_owner_isolation() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    address_contract(Arc::new(database)).await;
}
