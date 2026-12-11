use std::sync::Arc;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_thread::{ThreadRoutes, ThreadStore};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_thread_contract() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    contract(database, "rust-thread-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_thread_contract() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated thread database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let nonce = Uuid::new_v4().simple().to_string();
    let prefix = format!("rust-thread-{}", &nonce[..16]);
    let outcome = {
        let database = database.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(database, &prefix).await }).await
    };
    let pattern = format!("{prefix}%");
    database.query(r#"DELETE FROM threads WHERE CAST("creatorId" AS TEXT) IN (SELECT id FROM users WHERE username LIKE $1)"#,
        &[Parameter::Text(&pattern)]).await.unwrap();
    database
        .query(
            "DELETE FROM users WHERE username LIKE $1",
            &[Parameter::Text(&pattern)],
        )
        .await
        .unwrap();
    outcome.unwrap();
}

struct Fixture {
    app: Router,
    store: ThreadStore,
    database: Arc<dyn Database>,
    owner: User,
    stranger: User,
    base: String,
    thread: Uuid,
}

async fn contract(database: Arc<dyn Database>, prefix: &str) {
    let store = ThreadStore::open(database.clone()).await.unwrap();
    let registry = Arc::new(Registry::default());
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(ThreadRoutes::new(store.clone(), auth, registry).router());
    let owner = signup(&app, &format!("{prefix}-owner")).await;
    let stranger = signup(&app, &format!("{prefix}-stranger")).await;
    request(&app, "GET", "/threads", None, Value::Null)
        .await
        .error(StatusCode::UNAUTHORIZED, "resource.error.unauthorized");
    let invalid = request(
        &app,
        "POST",
        "/threads",
        Some(&owner),
        json!({
            "title":"","resourceType":null,"resourceId":""
        }),
    )
    .await
    .error(StatusCode::BAD_REQUEST, "thread.error.validationFailed");
    assert_eq!(
        invalid["error"],
        "title: Too small: expected string to have >=1 characters, resourceType: Invalid input: expected string, received null, resourceId: Too small: expected string to have >=1 characters"
    );
    let original = request(
        &app,
        "POST",
        "/threads",
        Some(&owner),
        json!({
            "title":"Rust private notes","resourceType":"order","resourceId":prefix,
        }),
    )
    .await
    .status(StatusCode::CREATED);
    assert_eq!(original["creatorId"], json!(owner.id));
    assert_eq!(original["title"], "Rust private notes");
    assert_eq!(original["resourceType"], "order");
    assert_eq!(original["resourceId"], prefix);
    assert_eq!(original["closed"], false);
    assert!(original["updatedAt"].as_str().unwrap().ends_with('Z'));
    let thread: Uuid = original["id"].as_str().unwrap().parse().unwrap();
    let base = format!("/threads/{thread}");
    let fixture = Fixture {
        app,
        store,
        database,
        owner,
        stranger,
        base,
        thread,
    };

    verify_owner_admission(&fixture, prefix, &original).await;
    verify_messages(&fixture, prefix).await;
}

async fn verify_owner_admission(f: &Fixture, prefix: &str, original: &Value) {
    let closure = [
        (
            "GET",
            f.base.clone(),
            Value::Null,
            "resource.error.notFound",
        ),
        (
            "PATCH",
            f.base.clone(),
            json!({"closed":true}),
            "resource.error.notFound",
        ),
        (
            "DELETE",
            f.base.clone(),
            Value::Null,
            "resource.error.notFound",
        ),
        (
            "GET",
            format!("{}/messages", f.base),
            Value::Null,
            "resource.error.notFound",
        ),
        (
            "POST",
            format!("{}/messages", f.base),
            json!({"body":"wrong owner"}),
            "thread.error.closedOrNotFound",
        ),
        (
            "POST",
            format!("{}/read", f.base),
            json!({"lastReadMessageId":Uuid::new_v4()}),
            "resource.error.notFound",
        ),
    ];
    for (method, uri, content, key) in closure {
        request(&f.app, method, &uri, Some(&f.stranger), content.clone())
            .await
            .error(StatusCode::NOT_FOUND, key);
        request(&f.app, method, &uri, None, content)
            .await
            .error(StatusCode::UNAUTHORIZED, "resource.error.unauthorized");
    }
    assert_eq!(
        request(&f.app, "GET", &f.base, Some(&f.owner), Value::Null)
            .await
            .status(StatusCode::OK),
        *original
    );
    let list = format!("/threads?limit=5000&resourceType=order&resourceId={prefix}&closed=false");
    assert_eq!(
        request(&f.app, "GET", &list, Some(&f.owner), Value::Null)
            .await
            .status(StatusCode::OK),
        json!({"data":[original],"limit":500,"offset":0,"total":1})
    );
    assert_eq!(
        request(&f.app, "GET", &list, Some(&f.stranger), Value::Null)
            .await
            .status(StatusCode::OK),
        json!({"data":[],"limit":500,"offset":0,"total":0})
    );
    request(
        &f.app,
        "PATCH",
        &f.base,
        Some(&f.owner),
        json!({"closed":"true"}),
    )
    .await
    .error(StatusCode::BAD_REQUEST, "thread.error.validationFailed");
    request(
        &f.app,
        "POST",
        &format!("{}/read", f.base),
        Some(&f.owner),
        json!({"lastReadMessageId":null}),
    )
    .await
    .error(StatusCode::BAD_REQUEST, "thread.error.missingMessageId");
}

async fn verify_messages(f: &Fixture, prefix: &str) {
    let messages = format!("{}/messages", f.base);
    let mark = format!("{}/read", f.base);
    unread(f, &f.owner, 0).await;
    let (one, two) = tokio::join!(
        request(
            &f.app,
            "POST",
            &messages,
            Some(&f.owner),
            json!({"body":"first note"})
        ),
        request(
            &f.app,
            "POST",
            &messages,
            Some(&f.owner),
            json!({"body":"second note"})
        ),
    );
    let one = one.status(StatusCode::CREATED);
    let two = two.status(StatusCode::CREATED);
    assert_ne!(one["id"], two["id"]);
    assert_eq!(one["threadId"], json!(f.thread));
    assert_eq!(one["userId"], json!(f.owner.id));
    assert!(one["editedAt"].is_null());
    assert_ne!(one["createdAt"], two["createdAt"]);
    let (earlier, later) =
        if one["createdAt"].as_str().unwrap() < two["createdAt"].as_str().unwrap() {
            (one, two)
        } else {
            (two, one)
        };
    let older = earlier["id"].as_str().unwrap();
    let newest = later["id"].as_str().unwrap();
    unread(f, &f.owner, 1).await;
    unread(f, &f.stranger, 0).await;
    let page = request(
        &f.app,
        "GET",
        &format!("{messages}?limit=1extra&limit=3&offset=1&offset=0"),
        Some(&f.owner),
        Value::Null,
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(page, json!({"data":[later],"total":2,"limit":1,"offset":1}));

    let other = request(
        &f.app,
        "POST",
        "/threads",
        Some(&f.owner),
        json!({"title":"Another private thread","resourceId":prefix}),
    )
    .await
    .status(StatusCode::CREATED);
    let other_id = other["id"].as_str().unwrap();
    let other_uuid: Uuid = other_id.parse().unwrap();
    let tied_at = chrono::DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
        .unwrap()
        .to_utc();
    f.database.query(r#"UPDATE threads SET "updatedAt" = $1 WHERE "creatorId" = $2 AND (id = $3 OR id = $4)"#,
        &[Parameter::Timestamp(tied_at), Parameter::Uuid(f.owner.id), Parameter::Uuid(f.thread), Parameter::Uuid(other_uuid)]).await.unwrap();
    let tied = request(
        &f.app,
        "GET",
        &format!("/threads?resourceId={prefix}&limit=2&limit=1&closed=false&closed=true"),
        Some(&f.owner),
        Value::Null,
    )
    .await
    .status(StatusCode::OK);
    let mut expected_ids = [f.thread, other_uuid];
    expected_ids.sort();
    assert_eq!(tied["data"][0]["id"], json!(expected_ids[0]));
    assert_eq!(tied["data"][1]["id"], json!(expected_ids[1]));
    let other_message = request(
        &f.app,
        "POST",
        &format!("/threads/{other_id}/messages"),
        Some(&f.owner),
        json!({"body":"different discussion"}),
    )
    .await
    .status(StatusCode::CREATED);
    request(
        &f.app,
        "POST",
        &mark,
        Some(&f.owner),
        json!({"lastReadMessageId":other_message["id"]}),
    )
    .await
    .error(StatusCode::NOT_FOUND, "resource.error.notFound");
    assert!(
        f.store
            .read_status(f.owner.id, f.thread)
            .await
            .unwrap()
            .is_none()
    );
    request(
        &f.app,
        "DELETE",
        &format!("/threads/{other_id}"),
        Some(&f.owner),
        Value::Null,
    )
    .await
    .status(StatusCode::NO_CONTENT);

    request(
        &f.app,
        "POST",
        &mark,
        Some(&f.owner),
        json!({"lastReadMessageId":older}),
    )
    .await
    .status(StatusCode::NO_CONTENT);
    unread(f, &f.owner, 1).await;
    let (first, repeat) = tokio::join!(
        request(
            &f.app,
            "POST",
            &mark,
            Some(&f.owner),
            json!({"lastReadMessageId":newest})
        ),
        request(
            &f.app,
            "POST",
            &mark,
            Some(&f.owner),
            json!({"lastReadMessageId":newest})
        ),
    );
    first.status(StatusCode::NO_CONTENT);
    repeat.status(StatusCode::NO_CONTENT);
    let state = f
        .store
        .read_status(f.owner.id, f.thread)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(state.last_read_message_id.to_string(), newest);
    unread(f, &f.owner, 0).await;

    let edit = format!("/threads/messages/{newest}");
    request(
        &f.app,
        "PUT",
        &edit,
        Some(&f.stranger),
        json!({"body":"another user"}),
    )
    .await
    .error(StatusCode::NOT_FOUND, "resource.error.notFound");
    request(&f.app, "DELETE", &edit, Some(&f.stranger), Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "resource.error.notFound");
    let updated = request(
        &f.app,
        "PUT",
        &edit,
        Some(&f.owner),
        json!({"body":"updated private note"}),
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(updated["body"], "updated private note");
    assert!(updated["editedAt"].is_string());
    assert_eq!(updated["createdAt"], later["createdAt"]);
    unread(f, &f.owner, 0).await;
    request(
        &f.app,
        "PATCH",
        &f.base,
        Some(&f.owner),
        json!({"closed":true}),
    )
    .await
    .status(StatusCode::OK);
    request(
        &f.app,
        "POST",
        &messages,
        Some(&f.owner),
        json!({"body":"closed discussion"}),
    )
    .await
    .error(StatusCode::NOT_FOUND, "thread.error.closedOrNotFound");
    request(&f.app, "DELETE", &edit, Some(&f.owner), Value::Null)
        .await
        .status(StatusCode::NO_CONTENT);
    assert!(
        f.store
            .read_status(f.owner.id, f.thread)
            .await
            .unwrap()
            .is_none()
    );
    unread(f, &f.owner, 1).await;
    request(
        &f.app,
        "PATCH",
        &f.base,
        Some(&f.owner),
        json!({"closed":false,"title":"Reopened private notes"}),
    )
    .await
    .status(StatusCode::OK);
    request(
        &f.app,
        "POST",
        &messages,
        Some(&f.owner),
        json!({"body":"reopened"}),
    )
    .await
    .status(StatusCode::CREATED);
    request(&f.app, "DELETE", &f.base, Some(&f.owner), Value::Null)
        .await
        .status(StatusCode::NO_CONTENT);
    request(&f.app, "GET", &messages, Some(&f.owner), Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "resource.error.notFound");
    assert!(
        f.database
            .query(
                r#"SELECT id FROM thread_messages WHERE "threadId" = $1"#,
                &[Parameter::Uuid(f.thread)]
            )
            .await
            .unwrap()
            .rows
            .is_empty()
    );
    unread(f, &f.owner, 0).await;
}

async fn unread(f: &Fixture, user: &User, count: u32) {
    assert_eq!(
        request(&f.app, "GET", "/threads/unread", Some(user), Value::Null)
            .await
            .status(StatusCode::OK),
        json!({"count":count})
    );
}

struct User {
    id: Uuid,
    access: String,
}

async fn signup(app: &Router, name: &str) -> User {
    let body=request(app,"POST","/users",None,json!({
        "username":name,"email":format!("{name}@example.test"),"password":Uuid::new_v4().to_string(),
    })).await.status(StatusCode::CREATED);
    User {
        id: body["user"]["id"].as_str().unwrap().parse().unwrap(),
        access: body["accessToken"].as_str().unwrap().to_owned(),
    }
}

struct Reply {
    status: StatusCode,
    body: Value,
}

impl Reply {
    #[track_caller]
    fn status(self, status: StatusCode) -> Value {
        assert_eq!(
            self.status, status,
            "response error key: {}",
            self.body["errorKey"]
        );
        self.body
    }

    #[track_caller]
    fn error(self, status: StatusCode, key: &str) -> Value {
        let body = self.status(status);
        assert_eq!(body["errorKey"], key);
        body
    }
}

async fn request(
    app: &Router,
    method: &str,
    uri: &str,
    user: Option<&User>,
    value: Value,
) -> Reply {
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(user) = user {
        request = request.header(header::AUTHORIZATION, format!("Bearer {}", user.access));
    }
    let body = if value.is_null() {
        Body::empty()
    } else {
        Body::from(value.to_string())
    };
    let response = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let (head, body) = response.into_parts();
    let bytes = to_bytes(body, 128 * 1024).await.unwrap();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    Reply {
        status: head.status,
        body,
    }
}
