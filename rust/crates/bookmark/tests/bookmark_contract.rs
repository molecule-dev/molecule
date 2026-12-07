use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use molecule_api::database::{Database, Parameter};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_bookmark::Bookmarks;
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

async fn account(app: &Router) -> (String, String) {
    let (status, data) = call(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username": format!("rust-{}", Uuid::new_v4()),
            "password": Uuid::new_v4().to_string(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        data["user"]["id"].as_str().unwrap().to_owned(),
        data["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn bookmark_contract(database: Arc<dyn Database>) {
    let signing_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &signing_key, AuthConfig::default())
        .await
        .unwrap();
    let bookmarks = Bookmarks::new(database.clone(), auth.clone())
        .await
        .unwrap();
    let app = auth.router().merge(bookmarks.router());
    let (owner, token) = account(&app).await;
    let (stranger, stranger_token) = account(&app).await;
    let (status, denied) = call(&app, "GET", "/bookmarks", None, Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(denied["errorKey"], "resource.error.unauthorized");
    let (status, invalid) = call(
        &app,
        "POST",
        "/bookmarks",
        Some(&token),
        json!({
            "resourceType": "post", "resourceId": "", "folder": null
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid["errorKey"], "bookmark.error.validationFailed");

    let id = format!("rust-{}", Uuid::new_v4());
    let create = || {
        call(
            &app,
            "POST",
            "/bookmarks",
            Some(&token),
            json!({
                "resourceType": "post", "resourceId": id, "folder": "rust-news", "userId": stranger
            }),
        )
    };
    let (first, duplicate) = tokio::join!(create(), create());
    assert_eq!(first.0, StatusCode::CREATED);
    assert_eq!(duplicate.0, StatusCode::CREATED);
    assert_eq!(first.1["id"], duplicate.1["id"]);
    assert_eq!(first.1["userId"], owner);
    assert_eq!(first.1["resourceType"], "post");
    assert_eq!(first.1["resourceId"], id);
    assert_eq!(first.1["folder"], "rust-news");

    let check = format!("/bookmarks/check/post/{id}");
    let remove = format!("/bookmarks/post/{id}");
    let (_, checked) = call(&app, "GET", &check, Some(&stranger_token), Value::Null).await;
    assert_eq!(checked, json!({ "bookmarked": false }));
    let (status, _) = call(&app, "DELETE", &remove, Some(&stranger_token), Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, checked) = call(&app, "GET", &check, Some(&token), Value::Null).await;
    assert_eq!(checked, json!({ "bookmarked": true }));
    let (status, list) = call(
        &app,
        "GET",
        "/bookmarks?folder=rust-news&resourceType=post&limit=1extra",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        list,
        json!({ "data": [first.1], "total": 1, "limit": 1, "offset": 0 })
    );
    let (status, folders) =
        call(&app, "GET", "/bookmarks/folders", Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(folders, json!({ "folders": ["rust-news"] }));

    let (status, _) = call(&app, "DELETE", &remove, Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, checked) = call(&app, "GET", &check, Some(&token), Value::Null).await;
    assert_eq!(checked, json!({ "bookmarked": false }));
    for id in [&owner, &stranger] {
        database
            .query("DELETE FROM users WHERE id = $1", &[Parameter::Text(id)])
            .await
            .unwrap();
    }
    database.close().await;
}

#[tokio::test]
async fn sqlite_bookmark_lifecycle_and_owner_isolation() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    bookmark_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_bookmark_lifecycle_and_owner_isolation() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable PostgreSQL URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    bookmark_contract(Arc::new(database)).await;
}
