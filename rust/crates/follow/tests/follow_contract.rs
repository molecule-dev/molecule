use std::collections::BTreeSet;
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::{Extension, Router};
use molecule_api::bond::Registry;
use molecule_api::database::{Database, Parameter};
use molecule_api::i18n::{TranslateOptions, Translator, Values, set_provider};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_follow::FollowResource;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

async fn request(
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
    let reply = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let (meta, body) = reply.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    (
        meta.status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn account(app: &Router) -> (Uuid, String) {
    let (status, body) = request(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username": format!("rust-{}", Uuid::new_v4()), "password": Uuid::new_v4().to_string(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        Uuid::parse_str(body["user"]["id"].as_str().unwrap()).unwrap(),
        body["accessToken"].as_str().unwrap().to_owned(),
    )
}

struct FollowTranslations;

impl Translator for FollowTranslations {
    fn translate(&self, key: &str, _: Option<&Values>, options: TranslateOptions<'_>) -> String {
        match key {
            "follow.error.listFailed" => "Impossible de lister les abonnés".to_owned(),
            _ => options.default_value.unwrap_or(key).to_owned(),
        }
    }
}

async fn follow_contract(database: Arc<dyn Database>) {
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let resource = FollowResource::new(database.clone(), auth.clone())
        .await
        .unwrap();
    let store = resource.store();
    let bonds = Arc::new(Registry::default());
    set_provider(&bonds, Arc::new(FollowTranslations)).unwrap();
    let app = auth
        .router()
        .merge(resource.router())
        .layer(Extension(bonds));
    let (owner, token) = account(&app).await;
    let (other, other_token) = account(&app).await;
    let token = Some(token.as_str());
    let other_token = Some(other_token.as_str());
    let target = format!("rust-z-{}", Uuid::new_v4());
    let follow = format!("/follow/project/{target}");
    let check = format!("/follow/check/project/{target}");
    let followers = format!("/project/{target}/followers");

    for (method, path) in [
        ("POST", follow.as_str()),
        ("DELETE", follow.as_str()),
        ("GET", check.as_str()),
        ("GET", "/following"),
    ] {
        let (status, failure) = request(&app, method, path, None, Value::Null).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(failure["errorKey"], "resource.error.unauthorized");
    }
    let (status, empty) = request(&app, "GET", &followers, None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty, json!({"data":[],"total":0,"limit":20,"offset":0}));
    assert!(!store.is_following(None, "project", &target).await.unwrap());
    assert!(
        store
            .followed_ids(None, "project", std::slice::from_ref(&target))
            .await
            .unwrap()
            .is_empty()
    );

    let (first, duplicate) = tokio::join!(
        request(
            &app,
            "POST",
            &follow,
            token,
            json!({"followerId":other,"targetType":"rust-unrelated"})
        ),
        request(&app, "POST", &follow, token, Value::Null),
    );
    assert_eq!(first, duplicate);
    assert_eq!(first.0, StatusCode::CREATED);
    assert_eq!(first.1["followerId"], owner.to_string());
    assert_eq!(first.1["targetType"], "project");
    assert_eq!(first.1["targetId"], target);
    assert!(first.1["createdAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!(first.1["createdAt"], first.1["updatedAt"]);
    assert_eq!(
        request(&app, "GET", &check, other_token, Value::Null)
            .await
            .1,
        json!({"following":false})
    );
    assert_eq!(
        request(&app, "DELETE", &follow, other_token, Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", &check, token, Value::Null).await.1,
        json!({"following":true})
    );
    assert_eq!(
        request(&app, "POST", &follow, other_token, Value::Null)
            .await
            .0,
        StatusCode::CREATED
    );
    assert_eq!(store.follower_count("project", &target).await.unwrap(), 2);
    assert_eq!(store.following_count(owner).await.unwrap(), 1);

    let list = request(
        &app,
        "GET",
        &format!("{followers}?limit=1extra&offset=1"),
        None,
        Value::Null,
    )
    .await
    .1;
    assert_eq!(list["total"], 2);
    assert_eq!(list["limit"], 1);
    assert_eq!(list["offset"], 1);
    assert_eq!(list["data"].as_array().unwrap().len(), 1);
    let (status, repeated) = request(
        &app,
        "GET",
        &format!("{followers}?limit=1&limit=500&offset=-2rows&offset=3"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(repeated["limit"], 1);
    assert_eq!(repeated["offset"], -2);
    assert_eq!(repeated["total"], 2);
    assert_eq!(repeated["data"].as_array().unwrap().len(), 1);
    assert_ne!(list["data"][0]["id"], repeated["data"][0]["id"]);
    let following = request(&app, "GET", "/following?limit=99999", token, Value::Null)
        .await
        .1;
    assert_eq!(
        following,
        json!({"data":[first.1],"total":1,"limit":500,"offset":0})
    );
    let targets = (0..1050)
        .map(|index| format!("rust-missing-{index:04}"))
        .chain([target.clone(), target.clone()])
        .collect::<Vec<_>>();
    assert_eq!(
        store
            .followed_ids(Some(owner), "project", &targets)
            .await
            .unwrap(),
        BTreeSet::from([target.clone()])
    );
    assert!(
        store
            .followed_ids(Some(owner), "user", &targets)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        request(&app, "DELETE", &follow, token, Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", &check, token, Value::Null).await.1,
        json!({"following":false})
    );
    assert_eq!(
        request(&app, "GET", &check, other_token, Value::Null)
            .await
            .1,
        json!({"following":true})
    );
    store.unfollow(other, "project", &target).await.unwrap();
    assert_eq!(store.follower_count("project", &target).await.unwrap(), 0);

    for user in [owner, other] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
    assert!(
        store
            .followed_ids(Some(owner), "project", &[])
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        store
            .followed_ids(None, "project", &targets)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(!store.is_following(None, "project", &target).await.unwrap());
    let (status, localized_failure) = request(&app, "GET", &followers, None, Value::Null).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        localized_failure,
        json!({
            "error": "Impossible de lister les abonnés",
            "errorKey": "follow.error.listFailed"
        })
    );
}

#[tokio::test]
async fn sqlite_follow_idempotence_pagination_and_viewer_scope() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    follow_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_follow_idempotence_pagination_and_viewer_scope() {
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
    follow_contract(Arc::new(database)).await;
}
