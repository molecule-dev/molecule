use std::{
    net::SocketAddr,
    num::{NonZeroU16, NonZeroU32},
    sync::Arc,
};

use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{HeaderMap, Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
    rate_limit::{Limit, Options, RATE_LIMIT},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_rate_limit::Memory;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_subscriber::{
    Channel, DEFAULT_TOKEN_BYTES, Dialect, Status, SubscriberStore, Subscribers,
    TrustedSubscriberClaims, generate_token, parse_metadata,
};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[test]
fn typed_subscriber_utilities_keep_capabilities_redacted_and_parse_old_metadata() {
    for (bytes, expected) in [
        (DEFAULT_TOKEN_BYTES, 43),
        (NonZeroU16::new(16).unwrap(), 22),
    ] {
        let token = generate_token(bytes).unwrap();
        let second = generate_token(bytes).unwrap();
        assert_eq!(token.expose().len(), expected);
        assert!(token.expose() != second.expose());
        assert!(
            token
                .expose()
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        );
        assert!(!format!("{token:?}").contains(token.expose()));
    }
    for (value, expected) in [
        (
            json!(r#"{"rust-opt-in":true}"#),
            Some(json!({"rust-opt-in":true})),
        ),
        (
            json!(r#"["rust-topic", {"role":"fixture"}]"#),
            Some(json!(["rust-topic", {"role":"fixture"}])),
        ),
        (json!(["rust-topics"]), Some(json!(["rust-topics"]))),
        (json!("11"), None),
        (json!("invalid JSON"), None),
        (Value::Null, None),
    ] {
        assert_eq!(parse_metadata(value), expected);
    }
    assert_eq!(Channel::parse("email"), Some(Channel::Email));
    assert!(Channel::Email.valid_address("rust-topic@example.test"));
    assert!(!Channel::Webhook.valid_address("https://user:rust-fixture@example.test/rust-hook"));
    assert_eq!(Status::parse("confirmed"), Some(Status::Confirmed));
    assert_eq!(Status::parse("archived"), None);
}

#[tokio::test]
async fn sqlite_subscribers_verify_private_admin_crud_and_replay_safe_capabilities() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let fixture = format!("rust-sub-{}", Uuid::new_v4().simple());
    contract(Arc::new(db), Dialect::Sqlite, &fixture).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed test database"]
async fn postgres_subscribers_verify_private_admin_crud_and_replay_safe_capabilities() {
    let endpoint = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the subscriber fixture database");
    assert!(
        endpoint
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let db = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .expect("open subscriber fixture database");
    let db: Arc<dyn Database> = Arc::new(db);
    let fixture = format!("rust-sub-{}", Uuid::new_v4().simple());
    let result = {
        let (db, fixture) = (Arc::clone(&db), fixture.clone());
        tokio::spawn(async move { contract(db, Dialect::Postgres, &fixture).await }).await
    };
    let pattern = format!("{fixture}%");
    db.query(
        "DELETE FROM subscribers WHERE address LIKE $1",
        &[Parameter::Text(&pattern)],
    )
    .await
    .unwrap();
    db.query(
        "DELETE FROM users WHERE username LIKE $1",
        &[Parameter::Text(&pattern)],
    )
    .await
    .unwrap();
    result.unwrap();
}

async fn contract(db: Arc<dyn Database>, dialect: Dialect, fixture: &str) {
    let store = SubscriberStore::open(Arc::clone(&db), dialect)
        .await
        .unwrap();
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(Arc::clone(&db), &key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let app = auth
        .router()
        .merge(Subscribers::new(store, auth, Arc::clone(&registry)).router());
    let (admin, admin_token) = register(&app, &format!("{fixture}-a")).await;
    let (reader, ordinary) = register(&app, &format!("{fixture}-b")).await;
    let operator = app.clone().layer(Extension(TrustedSubscriberClaims {
        user: admin,
        permissions: vec!["subscriber:manage".to_owned()],
        ..TrustedSubscriberClaims::default()
    }));

    let address = format!("{fixture}@example.test");
    let metadata = json!(["rust-topic", {"locale":"en"}]);
    let input = json!({"channel":"email","address":address,"topic":fixture,"metadata":metadata});
    assert_eq!(
        call(&app, "POST", "/subscribers", None, input.clone())
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    for (method, path) in [
        ("POST", "/subscribers"),
        ("GET", "/subscribers"),
        ("GET", "/subscribers/rust-fake"),
        ("DELETE", "/subscribers/rust-fake"),
    ] {
        let (status, _, response) =
            call(&operator, method, path, Some(&ordinary), Value::Null).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(response["errorKey"], "subscriber.error.forbidden");
    }
    assert_eq!(call(&operator, "POST", "/subscribers", Some(&admin_token), json!({
        "channel": "webhook", "address": "https://user:rust-fixture@public.example.test/path"
    })).await.0, StatusCode::BAD_REQUEST);

    let (first, second) = tokio::join!(
        call(
            &operator,
            "POST",
            "/subscribers",
            Some(&admin_token),
            input.clone()
        ),
        call(
            &operator,
            "POST",
            "/subscribers",
            Some(&admin_token),
            input.clone()
        ),
    );
    let (created, conflict) = if first.0 == StatusCode::CREATED {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(created.0, StatusCode::CREATED);
    assert_eq!(created.1[header::CACHE_CONTROL], "no-store");
    assert_eq!(conflict.0, StatusCode::CONFLICT);
    assert_eq!(created.2["subscriber"]["metadata"], metadata);
    assert_eq!(created.2["subscriber"]["status"], "pending");
    let id: Uuid = created.2["subscriber"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let confirm = created.2["confirmToken"].as_str().unwrap();
    let unsubscribe = created.2["unsubscribeToken"].as_str().unwrap();
    assert!(confirm != unsubscribe);
    let persisted = db
        .query(
            "SELECT \"confirmToken\", \"unsubscribeToken\" FROM subscribers WHERE id = $1",
            &[Parameter::Uuid(id)],
        )
        .await
        .unwrap();
    for (column, capability) in [("confirmToken", confirm), ("unsubscribeToken", unsubscribe)] {
        assert!(
            matches!(persisted.rows[0].get(column), Some(Cell::Text(value)) if
            value.starts_with("sha256:") && !value.contains(capability))
        );
    }

    let public_confirm = format!("/subscribers/confirm/{confirm}");
    let public_unsubscribe = format!("/subscribers/unsubscribe/{unsubscribe}");
    assert_eq!(
        call(&app, "HEAD", &public_confirm, None, Value::Null)
            .await
            .0,
        StatusCode::METHOD_NOT_ALLOWED
    );
    let (status, _, found) = call(
        &operator,
        "GET",
        &format!("/subscribers/{id}"),
        Some(&admin_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(found["status"], "pending");
    assert_eq!(found["metadata"], metadata);
    assert!(found.get("confirmToken").is_none());
    assert!(found.get("unsubscribeToken").is_none());

    let (first, again) = tokio::join!(
        call(&app, "GET", &public_confirm, None, Value::Null),
        call(&app, "GET", &public_confirm, None, Value::Null),
    );
    assert_eq!(first.0, StatusCode::OK);
    assert_eq!(first.2["status"], "confirmed");
    assert_eq!(first.2["confirmedAt"], again.2["confirmedAt"]);
    assert_eq!(first.1[header::REFERRER_POLICY], "no-referrer");
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("/subscribers/confirm/{unsubscribe}"),
            None,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    let filter =
        format!("/subscribers?channel=email&status=confirmed&topic={fixture}&page=2&limit=1");
    let (status, _, page) = call(&operator, "GET", &filter, Some(&admin_token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page, json!({"data":[],"total":1,"page":2,"limit":1}));
    let numeric = format!("/subscribers?topic={fixture}&page=0x2&limit=%201e0%20");
    let (status, _, coerced) =
        call(&operator, "GET", &numeric, Some(&admin_token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(coerced, page);
    let repeated = format!("/subscribers?topic={fixture}&page=2&page=2&limit=1&limit=1");
    let (status, _, fallback) =
        call(&operator, "GET", &repeated, Some(&admin_token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (fallback["page"].as_u64(), fallback["limit"].as_u64()),
        (Some(1), Some(20))
    );
    assert_eq!(fallback["data"].as_array().unwrap().len(), 1);
    for (query, key) in [
        (
            "channel=email&channel=sms",
            "subscriber.error.invalidChannel",
        ),
        (
            "status=confirmed&status=pending",
            "subscriber.error.invalidStatus",
        ),
        (
            "topic=rust-one&topic=rust-two",
            "subscriber.error.invalidTopic",
        ),
    ] {
        let (status, _, body) = call(
            &operator,
            "GET",
            &format!("/subscribers?{query}"),
            Some(&admin_token),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["errorKey"], key);
    }
    let invalid = call(
        &operator,
        "GET",
        "/subscribers?status=rust-unsupported",
        Some(&admin_token),
        Value::Null,
    )
    .await;
    assert_eq!(invalid.0, StatusCode::BAD_REQUEST);
    assert_eq!(invalid.2["errorKey"], "subscriber.error.invalidStatus");

    let (first, repeat) = tokio::join!(
        call(&app, "POST", &public_unsubscribe, None, Value::Null),
        call(&app, "POST", &public_unsubscribe, None, Value::Null),
    );
    assert_eq!(first.0, StatusCode::OK);
    assert_eq!(first.2["status"], "unsubscribed");
    assert_eq!(first.2["unsubscribedAt"], repeat.2["unsubscribedAt"]);
    assert_eq!(
        call(&app, "GET", &public_confirm, None, Value::Null)
            .await
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        call(&operator, "POST", "/subscribers", Some(&admin_token), input)
            .await
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        call(
            &operator,
            "DELETE",
            &format!("/subscribers/{id}"),
            Some(&admin_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );

    let legacy_address = format!("{fixture}-legacy@example.test");
    let legacy_id = Uuid::new_v4();
    let legacy_confirm = format!("rust-{}", Uuid::new_v4().simple());
    let legacy_unsubscribe = format!("rust-{}", Uuid::new_v4().simple());
    db.query(
        "INSERT INTO subscribers (id, channel, address, \"confirmToken\", \"unsubscribeToken\") VALUES ($1, 'email', $2, $3, $4)",
        &[Parameter::Uuid(legacy_id), Parameter::Text(&legacy_address), Parameter::Text(&legacy_confirm), Parameter::Text(&legacy_unsubscribe)],
    ).await.unwrap();
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("/subscribers/confirm/{legacy_confirm}"),
            None,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );

    registry.bond(
        RATE_LIMIT,
        Arc::new(Memory::new(Options {
            key_prefix: "rust-subscriber-contract".to_owned(),
            limit: Limit {
                window_ms: NonZeroU32::new(60_000).unwrap(),
                max: 1,
            },
        })),
    );
    let other_admin = app.clone().layer(Extension(TrustedSubscriberClaims {
        user: reader,
        is_admin: true,
        ..TrustedSubscriberClaims::default()
    }));
    let mutations = [
        (&app, None, "192.0.2.4:10000", StatusCode::UNAUTHORIZED),
        (
            &operator,
            Some(admin_token.as_str()),
            "192.0.2.4:10000",
            StatusCode::BAD_REQUEST,
        ),
        (
            &operator,
            Some(admin_token.as_str()),
            "192.0.2.5:10000",
            StatusCode::TOO_MANY_REQUESTS,
        ),
        (
            &other_admin,
            Some(ordinary.as_str()),
            "192.0.2.4:10000",
            StatusCode::BAD_REQUEST,
        ),
    ];
    for (router, token, remote, expected) in mutations {
        let result = call_from(router, "POST", "/subscribers", token, json!({}), remote).await;
        assert_eq!(result.0, expected);
        assert_eq!(
            result.1.contains_key("ratelimit-limit"),
            expected != StatusCode::UNAUTHORIZED
        );
        if expected == StatusCode::TOO_MANY_REQUESTS {
            assert_limited(&result.1, &result.2);
        }
    }
    assert_eq!(
        call(
            &app,
            "GET",
            "/subscribers/confirm/rust-missing",
            None,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let limited = call(
        &app,
        "GET",
        "/subscribers/confirm/rust-other",
        None,
        Value::Null,
    )
    .await;
    assert_eq!(limited.0, StatusCode::TOO_MANY_REQUESTS);
    assert_limited(&limited.1, &limited.2);
    for (method, path, remote, expected) in [
        (
            "GET",
            "/subscribers/confirm/rust-other",
            "192.0.2.5:10000",
            StatusCode::NOT_FOUND,
        ),
        (
            "POST",
            "/subscribers/unsubscribe/rust-missing",
            "192.0.2.4:10000",
            StatusCode::NOT_FOUND,
        ),
        (
            "POST",
            "/subscribers/unsubscribe/rust-other",
            "192.0.2.4:10000",
            StatusCode::TOO_MANY_REQUESTS,
        ),
    ] {
        let result = call_from(&app, method, path, None, json!({}), remote).await;
        assert_eq!(result.0, expected);
        if expected == StatusCode::TOO_MANY_REQUESTS {
            assert_limited(&result.1, &result.2);
        }
    }
}

fn assert_limited(headers: &HeaderMap, body: &Value) {
    assert_eq!(headers["ratelimit-limit"], "1");
    assert_eq!(headers["ratelimit-remaining"], "0");
    assert!(headers.contains_key("ratelimit-reset"));
    assert!(headers.contains_key(header::RETRY_AFTER));
    assert_eq!(body["errorKey"], "rateLimit.error.tooManyRequests");
}

async fn register(app: &Router, username: &str) -> (Uuid, String) {
    let (status, _, response) = call(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username": username, "password": Uuid::new_v4().to_string(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        response["user"]["id"].as_str().unwrap().parse().unwrap(),
        response["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, HeaderMap, Value) {
    call_from(app, method, path, token, body, "192.0.2.4:10000").await
}

async fn call_from(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
    remote: &str,
) -> (StatusCode, HeaderMap, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let mut request = request.body(Body::from(body.to_string())).unwrap();
    request
        .extensions_mut()
        .insert(ConnectInfo(remote.parse::<SocketAddr>().unwrap()));
    let response = app.clone().oneshot(request).await.unwrap();
    let (part, body) = response.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (part.status, part.headers, value)
}
