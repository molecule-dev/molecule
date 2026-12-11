use std::{path::Path, process::Command, sync::Arc};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    http::{StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_booking::{BookingStore, Bookings, Dialect};
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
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

async fn booking_router(database: Arc<dyn Database>, dialect: Dialect) -> Router {
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        database.clone(),
        &key,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let store = BookingStore::open(database.clone(), dialect).await.unwrap();
    auth.router()
        .merge(Bookings::new(store, auth, Arc::new(Registry::default())).router())
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect) {
    let api = booking_router(database.clone(), dialect).await;
    let (first_user, first_token) = register(&api).await;
    let (second_user, second_token) = register(&api).await;
    let first_token = Some(first_token.as_str());
    let second_token = Some(second_token.as_str());
    let resource_id = format!("rust-{}", Uuid::new_v4().simple());
    let root = "/bookings";

    assert_eq!(
        call(&api, "GET", root, None, Value::Null).await,
        (
            StatusCode::UNAUTHORIZED,
            json!({"error":"Unauthorized","errorKey":"booking.error.unauthorized"})
        )
    );
    let (status, missing) = call(&api, "POST", root, first_token, json!({})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(missing["errorKey"], "booking.error.fieldsRequired");
    let payload = |start: &str, duration: i64| {
        json!({
            "resourceType":"rust-room", "resourceId":resource_id, "startTime":start, "duration":duration,
            "notes":"rust-meeting notes", "metadata":{"fixture":"rust-booking"}
        })
    };
    let (status, invalid) = call(
        &api,
        "POST",
        root,
        first_token,
        payload("2026-06-01T09:00:00Z", 0),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid["errorKey"], "booking.error.invalidDuration");

    let (left, right) = tokio::join!(
        call(
            &api,
            "POST",
            root,
            first_token,
            payload("2026-06-01T09:00:00Z", 60)
        ),
        call(
            &api,
            "POST",
            root,
            second_token,
            payload("2026-06-01T09:30:00Z", 30)
        ),
    );
    let (booking, conflict, owner, owner_token, stranger_token) = if left.0 == StatusCode::CREATED {
        (left.1, right, first_user, first_token, second_token)
    } else {
        assert_eq!(right.0, StatusCode::CREATED);
        (right.1, left, second_user, second_token, first_token)
    };
    assert_eq!(conflict.0, StatusCode::CONFLICT);
    assert_eq!(conflict.1["errorKey"], "booking.error.conflict");
    assert_eq!(booking["userId"], owner.to_string());
    assert_eq!(booking["status"], "pending");
    assert_eq!(booking["endTime"], "2026-06-01T10:00:00.000Z");
    assert_eq!(booking["metadata"]["fixture"], "rust-booking");
    let path = format!("{root}/{}", booking["id"].as_str().unwrap());
    assert_eq!(
        call(&api, "GET", &path, owner_token, Value::Null).await,
        (StatusCode::OK, booking)
    );
    let (status, forbidden) = call(&api, "GET", &path, stranger_token, Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(forbidden["errorKey"], "booking.error.forbidden");
    assert_eq!(
        call(&api, "GET", "/bookings/not-an-id", owner_token, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    let (status, adjacent) = call(
        &api,
        "POST",
        root,
        owner_token,
        payload("2026-06-01T10:00:00Z", 60),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(adjacent["startTime"], "2026-06-01T10:00:00.000Z");
    let adjacent_path = format!("{root}/{}", adjacent["id"].as_str().unwrap());
    let schedule = format!("{root}/availability/rust-room/{resource_id}?date=2026-06-01");
    let (status, slots) = call(&api, "GET", &schedule, owner_token, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(slots.as_array().unwrap().len(), 12);
    assert_eq!(slots[0]["available"], true);
    assert_eq!(slots[1]["available"], false);
    assert_eq!(slots[2]["available"], false);
    assert_eq!(slots[3]["available"], true);
    assert!(slots[1].get("userId").is_none());
    for (duration, end) in [
        ("%2015.9%20minutes", "08:15"),
        ("%EF%BB%BF15", "08:15"),
        ("%C2%8515", "09:00"),
        ("%2B45rest", "08:45"),
        ("-15", "09:00"),
        ("unparseable", "09:00"),
        ("0x10", "09:00"),
    ] {
        let (status, alternatives) = call(
            &api,
            "GET",
            &format!("{schedule}&duration={duration}"),
            owner_token,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(alternatives.as_array().unwrap().len(), 12);
        assert_eq!(
            alternatives[0],
            json!({
                "startTime": "2026-06-01T08:00:00.000Z",
                "endTime": format!("2026-06-01T{end}:00.000Z"),
                "available": true
            })
        );
    }
    let july = schedule.replace("2026-06-01", "2026-07-01");
    let rollover = schedule.replace("2026-06-01", "2026-06-31");
    let (status, slots) = call(&api, "GET", &july, owner_token, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(slots[0]["startTime"], "2026-07-01T08:00:00.000Z");
    assert_eq!(
        call(&api, "GET", &rollover, owner_token, Value::Null).await,
        (status, slots)
    );
    for invalid in ["2026-06-00", "2026-06-32", "2026-13-01"] {
        let invalid = schedule.replace("2026-06-01", invalid);
        assert_eq!(
            call(&api, "GET", &invalid, owner_token, Value::Null).await,
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({
                    "error": "Failed to check availability",
                    "errorKey": "booking.error.availabilityFailed"
                })
            )
        );
    }

    let (status, wrong_transition) = call(
        &api,
        "POST",
        &format!("{path}/complete"),
        owner_token,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(
        wrong_transition,
        json!({
            "error":"Booking cannot be completed from 'pending' status", "errorKey":"booking.error.cannotComplete"
        })
    );
    let reschedule = format!("{path}/reschedule");
    let (status, conflict) = call(
        &api,
        "PUT",
        &reschedule,
        owner_token,
        json!({"startTime":"2026-06-01T10:15:00Z"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["errorKey"], "booking.error.conflict");
    let (status, updated) = call(
        &api,
        "PUT",
        &reschedule,
        owner_token,
        json!({"startTime":"2026-06-01T11:00:00Z","duration":20}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["endTime"], "2026-06-01T11:20:00.000Z");

    for (transition, expected) in [("confirm", "confirmed"), ("complete", "completed")] {
        let (status, booking) = call(
            &api,
            "POST",
            &format!("{path}/{transition}"),
            owner_token,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(booking["status"], expected);
    }
    let (status, cancellation) = call(
        &api,
        "POST",
        &format!("{adjacent_path}/cancel"),
        owner_token,
        json!({
            "reason":"rust-fixture changed"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cancellation["status"], "cancelled");
    assert_eq!(cancellation["metadata"]["fixture"], "rust-booking");
    assert_eq!(
        cancellation["metadata"]["cancellationReason"],
        "rust-fixture changed"
    );
    let (status, slots) = call(&api, "GET", &schedule, owner_token, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(slots[2]["available"], true);
    assert_eq!(slots[3]["available"], false);

    let (status, page) = call(
        &api,
        "GET",
        "/bookings?from=2026-06-01&status=completed&page=1&limit=1",
        owner_token,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["total"], 1);
    assert_eq!(page["page"], 1);
    assert_eq!(page["limit"], 1);
    assert_eq!(page["data"][0]["status"], "completed");

    let (status, overnight) = call(
        &api,
        "POST",
        root,
        owner_token,
        payload("2026-05-31T23:00:00Z", 600),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(overnight["endTime"], "2026-06-01T09:00:00.000Z");
    let (_, slots) = call(&api, "GET", &schedule, owner_token, Value::Null).await;
    assert_eq!(slots[0]["available"], false);

    for user in [first_user, second_user] {
        database
            .query(
                "DELETE FROM bookings WHERE \"userId\"=$1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
        database
            .query(
                "DELETE FROM users WHERE id=$1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

#[tokio::test]
async fn sqlite_bookings_atomically_reserve_and_transition() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database), Dialect::Sqlite).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL fixture database named rust-*"]
async fn postgres_bookings_atomically_reserve_and_transition() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("PostgreSQL fixture URL");
    assert!(
        url.split('?')
            .next()
            .and_then(|url| url.rsplit('/').next())
            .is_some_and(|database| database.starts_with("rust-"))
    );
    let database = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap_or_else(|_| panic!("could not open PostgreSQL fixture")),
    );
    tokio::try_join!(
        BookingStore::open(database.clone(), Dialect::Postgres),
        BookingStore::open(database.clone(), Dialect::Postgres),
    )
    .expect("concurrent booking schema setup must succeed");
    contract(database, Dialect::Postgres).await;
}

#[tokio::test]
#[ignore = "requires the published Express booking package and a disposable PostgreSQL database"]
async fn bookings_share_http_contract_and_database_with_the_published_provider() {
    let modules = std::env::var_os("MOLECULE_TEST_BOOKING_JS_MODULES").unwrap();
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    let target = url::Url::parse(&address).expect("configure an isolated PostgreSQL test database");
    assert!(matches!(target.scheme(), "postgres" | "postgresql"));
    assert!(matches!(
        target.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]")
    ));
    assert!(
        target
            .path()
            .strip_prefix("/rust-")
            .is_some_and(|name| !name.is_empty() && !name.contains('/'))
    );
    assert!(!target.query_pairs().any(|(key, _)| matches!(
        key.to_ascii_lowercase().as_str(),
        "host" | "hostaddr" | "port" | "database" | "dbname" | "service" | "servicefile"
    )));
    let database = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let api = booking_router(database.clone(), Dialect::Postgres).await;
    let (owner, owner_token) = register(&api).await;
    let (stranger, stranger_token) = register(&api).await;
    let owner_token = Some(owner_token.as_str());
    let stranger_token = Some(stranger_token.as_str());
    let resource_id = format!("rust-{}", Uuid::new_v4().simple());
    let input = |start: &str, duration: i32| {
        json!({
            "resourceType":"rust-room", "resourceId":resource_id, "startTime":start,
            "duration":duration, "notes":"rust booking", "metadata":{"fixture":"rust-native"},
        })
    };
    let root = "/bookings";
    let (status, seeded) = call(
        &api,
        "POST",
        root,
        owner_token,
        input("2026-06-05T10:00:00+02:00", 45),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let seeded_id = seeded["id"].as_str().unwrap().to_owned();
    let booking = format!("{root}/{seeded_id}");
    let availability = format!("{root}/availability/rust-room/{resource_id}");
    let slots = format!("{availability}?date=2026-06-05&duration=30");
    let (_, slots_before) = call(&api, "GET", &slots, owner_token, Value::Null).await;
    assert_eq!(slots_before[0]["available"], false);
    let reference = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/booking-reference.mjs");
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("TZ", "Etc/UTC")
            .env("MOLECULE_TEST_POSTGRESQL_URL", address)
            .arg(reference)
            .arg(modules)
            .arg(owner.to_string())
            .arg(stranger.to_string())
            .arg(seeded_id)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let stage = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "published booking failed at {}",
        stage
            .lines()
            .find(|line| line.starts_with("rust-booking-check-"))
            .unwrap_or("initialization")
    );
    let published: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(published["initial"], json!([200, seeded]));
    assert_eq!(published["slotsBefore"], json!([200, slots_before]));
    let cancelled = format!(
        "{root}/{}",
        published["cancelled"][1]["id"].as_str().unwrap()
    );
    let confirm = format!("{booking}/confirm");
    let complete = format!("{booking}/complete");
    let stranger_cancel = format!("{booking}/cancel");
    let reschedule = format!("{booking}/reschedule");
    for (field, method, path, actor, body) in [
        ("unauthorized", "GET", root, None, Value::Null),
        ("missing", "POST", root, owner_token, json!({})),
        (
            "invalidDuration",
            "POST",
            root,
            owner_token,
            input("2026-06-05T18:00:00Z", 0),
        ),
        ("isolated", "GET", &booking, stranger_token, Value::Null),
        (
            "strangerCancel",
            "POST",
            &stranger_cancel,
            stranger_token,
            json!({}),
        ),
        (
            "missingDate",
            "GET",
            &availability,
            owner_token,
            Value::Null,
        ),
        ("completed", "GET", &booking, owner_token, Value::Null),
        ("cancelled", "GET", &cancelled, owner_token, Value::Null),
        ("terminalConfirm", "POST", &confirm, owner_token, json!({})),
        (
            "terminalComplete",
            "POST",
            &complete,
            owner_token,
            json!({}),
        ),
        (
            "terminalReschedule",
            "PUT",
            &reschedule,
            owner_token,
            json!({"startTime":"2026-06-05T18:00:00.000Z"}),
        ),
        (
            "conflict",
            "POST",
            root,
            stranger_token,
            input("2026-06-05T10:15:00.000Z", 15),
        ),
        ("slotsAfter", "GET", &slots, owner_token, Value::Null),
        (
            "filteredList",
            "GET",
            "/bookings?status=completed&from=2026-06-05&to=2026-06-06&page=1&limit=1",
            owner_token,
            Value::Null,
        ),
        ("emptyList", "GET", root, stranger_token, Value::Null),
    ] {
        let (status, data) = call(&api, method, path, actor, body).await;
        assert_eq!(
            json!([status.as_u16(), data]),
            published[field],
            "published booking response for {field}"
        );
    }
    for owner in [owner, stranger] {
        for (table, key) in [("bookings", "\"userId\""), ("users", "id")] {
            database
                .query(
                    &format!("DELETE FROM {table} WHERE {key}=$1"),
                    &[Parameter::Text(&owner.to_string())],
                )
                .await
                .unwrap();
        }
    }
    database.close().await;
}
