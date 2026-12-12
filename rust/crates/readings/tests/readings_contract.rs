use std::{num::NonZeroU32, path::Path, process::Command, sync::Arc};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::Request;
use axum::http::{StatusCode, header};
use molecule_api::database::{Cell, Database, Parameter};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_readings::{AggregationDialect, ReadingInput, ReadingStore, Readings};
use molecule_api_sqlx::{FailureReporter, Postgres, PostgresSettings, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

// Both live tests initialize the same configured PostgreSQL fixture schema.
static POSTGRES_FIXTURE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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
    let response = router
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 1_000_000).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap())
}

async fn register(api: &Router) -> (Uuid, String) {
    let username = format!("rust-{}", Uuid::new_v4());
    let (status,body) = call(api,"POST","/users",None,json!({
        "username": username, "email": format!("{username}@example.test"), "password": Uuid::new_v4().to_string()
    })).await;
    assert_eq!(status, StatusCode::CREATED);
    (
        body["user"]["id"].as_str().unwrap().parse().unwrap(),
        body["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn fixture_app(
    database: Arc<dyn Database>,
    dialect: AggregationDialect,
) -> (Router, ReadingStore) {
    let mut key = Vec::new();
    key.extend_from_slice(Uuid::new_v4().as_bytes());
    key.extend_from_slice(Uuid::new_v4().as_bytes());
    let auth = Auth::with_password_provider(
        database.clone(),
        &key,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let store = ReadingStore::open(database.clone(), dialect).await.unwrap();
    let app = auth
        .router()
        .merge(Readings::new(store.clone(), auth.clone()).router());
    (app, store)
}

async fn exercise(database: Arc<dyn Database>, dialect: AggregationDialect) {
    let (app, store) = fixture_app(database.clone(), dialect).await;
    let (user, token) = register(&app).await;
    let (other, other_token) = register(&app).await;
    let (status, body) = call(&app, "GET", "/readings", None, Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body, json!({"error":"Unauthorized."}));
    let reading = |value: f64, time: &str| json!({"sensor_id":"rust-sensor", "metric":"rust-energy", "value":value,"unit":"kwh", "recorded_at":time});
    let mut first = reading(1.5, "2026-01-02T00:02:00Z");
    first["owner_id"] = json!(other);
    first["metadata"] = json!({"source":"rust-reading-fixture"});
    let (status, row) = call(&app, "POST", "/readings", Some(&token), first).await;
    assert_eq!(
        (status, row["owner_id"].clone()),
        (StatusCode::CREATED, json!(user))
    );
    assert!(
        row["id"]
            .as_str()
            .is_some_and(|id| id.parse::<Uuid>().is_ok())
    );
    assert_eq!(row["value"], 1.5);
    assert_eq!(row["unit"], "kwh");
    assert_eq!(row["recorded_at"], "2026-01-02T00:02:00.000Z");
    assert_eq!(row["metadata"], json!({"source":"rust-reading-fixture"}));
    let middle = reading(4.5, "2026-01-02T00:04:59Z");
    let later = reading(10.0, "2026-01-02T00:05:00Z");
    assert_eq!(
        call(
            &app,
            "POST",
            "/readings/bulk",
            Some(&token),
            json!({"readings":[later,middle]})
        )
        .await,
        (StatusCode::CREATED, json!({"inserted":2}))
    );
    assert_eq!(
        call(
            &app,
            "POST",
            "/readings",
            Some(&other_token),
            reading(999.0, "2026-01-02T00:04:00Z")
        )
        .await
        .0,
        StatusCode::CREATED
    );
    let (status, raw) = call(&app,"GET","/readings?sensor_id=rust-sensor&metric=rust-energy&from=2026-01-02T00%3A02%3A00Z&to=2026-01-02T00%3A04%3A59Z",Some(&token),Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{raw}");
    assert_eq!(
        raw,
        json!([
            {"recorded_at":"2026-01-02T00:02:00.000Z","value":1.5,"sensor_id":"rust-sensor","metric":"rust-energy","unit":"kwh"},
            {"recorded_at":"2026-01-02T00:04:59.000Z","value":4.5,"sensor_id":"rust-sensor","metric":"rust-energy","unit":"kwh"},
        ])
    );
    let (status, raw) = call(
        &app,
        "GET",
        "/readings?limit=1",
        Some(&other_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{raw}");
    assert_eq!(raw[0]["value"], 999.0);
    let (status, output) = call(
        &app,
        "GET",
        "/readings?granularity=5min",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{output}");
    assert_eq!(
        output,
        json!([
            {"bucket_at":"2026-01-02T00:00:00.000Z","sensor_id":"rust-sensor","metric":"rust-energy","min":1.5,"max":4.5,"avg":3.0,"sum":6.0,"count":2},
            {"bucket_at":"2026-01-02T00:05:00.000Z","sensor_id":"rust-sensor","metric":"rust-energy","min":10.0,"max":10.0,"avg":10.0,"sum":10.0,"count":1},
        ])
    );
    for unit in ["hour", "day"] {
        let (status, data) = call(
            &app,
            "GET",
            &format!("/readings?granularity={unit}&limit=1"),
            Some(&token),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{data}");
        assert_eq!(data.as_array().unwrap().len(), 1);
        assert_eq!(data[0]["count"], 3);
        assert_eq!(data[0]["sum"], 16.0);
        assert_eq!(data[0]["bucket_at"], "2026-01-02T00:00:00.000Z");
    }
    let (status, body) = call(
        &app,
        "POST",
        "/readings/bulk",
        Some(&token),
        json!({"readings":[{"sensor_id":"","metric":"rust-energy","value":1.0}]}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["errors"][0]["field"], "readings.0.sensor_id");
    assert_eq!(body["errors"][0]["code"], "too_small");
    let (status, body) = call(
        &app,
        "GET",
        "/readings?granularity=weeks&limit=10001",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["errors"][0]["field"], "granularity");
    assert_eq!(body["errors"][1]["code"], "too_big");

    for encoded in ["0x2", "0b10", "2e0"] {
        let (status, result) = call(
            &app,
            "GET",
            &format!("/readings?limit={encoded}"),
            Some(&token),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{result}");
        assert_eq!(result.as_array().unwrap().len(), 2);
    }
    for (encoded, code, message) in [
        (
            "limit=",
            "too_small",
            "Too small: expected number to be >=1",
        ),
        (
            "limit=cat",
            "invalid_type",
            "Invalid input: expected number, received NaN",
        ),
        (
            "limit=1.5",
            "invalid_type",
            "Invalid input: expected int, received number",
        ),
        (
            "limit=Infinity",
            "invalid_type",
            "Invalid input: expected number, received Infinity",
        ),
        (
            "limit=-Infinity",
            "invalid_type",
            "Invalid input: expected number, received -Infinity",
        ),
        (
            "limit=1&limit=2",
            "invalid_type",
            "Invalid input: expected number, received NaN",
        ),
    ] {
        let (status, result) = call(
            &app,
            "GET",
            &format!("/readings?{encoded}"),
            Some(&token),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{result}");
        assert_eq!(
            result,
            json!({"error":"Validation failed","errors":[{"field":"limit","code":code,"message":message}]})
        );
    }
    let (status, result) = call(
        &app,
        "GET",
        "/readings?limit=9007199254740992",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        result["errors"],
        json!([
            {"field":"limit","code":"too_big","message":"Too big: expected int to be <=9007199254740991"},
            {"field":"limit","code":"too_big","message":"Too big: expected number to be <=10000"},
        ])
    );
    let (status, result) = call(
        &app,
        "GET",
        "/readings?sensor_id=a&sensor_id=b&metric=a&metric=b&granularity=foo&limit=cat",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        result["errors"],
        json!([
            {"field":"sensor_id","code":"invalid_type","message":"Invalid input: expected string, received array"},
            {"field":"metric","code":"invalid_type","message":"Invalid input: expected string, received array"},
            {"field":"granularity","code":"invalid_value","message":"Invalid option: expected one of \"raw\"|\"5min\"|\"hour\"|\"day\""},
            {"field":"limit","code":"invalid_type","message":"Invalid input: expected number, received NaN"},
        ])
    );
    let bad_batch: Vec<ReadingInput> = serde_json::from_value(json!([
        reading(55.0, "2026-01-02T00:08:00Z"),
        reading(56.0, "invalid-timestamp")
    ]))
    .unwrap();
    assert!(store.ingest_bulk(user, &bad_batch).await.is_err());
    assert_eq!(store.count(user).await.unwrap(), 3);
    assert_eq!(store.count(other).await.unwrap(), 1);
    assert_eq!(
        call(&app, "GET", "/readings/", Some(&token), Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        call(
            &app,
            "GET",
            "/readings?sensor_id=rust-missing",
            Some(&token),
            Value::Null
        )
        .await,
        (StatusCode::OK, json!([]))
    );
    let long = json!({
        "sensor_id":"💚".repeat(120),
        "metric":"💚".repeat(80),
        "value":0,
        "unit":"💚".repeat(40),
    });
    let (status, record) = call(&app, "POST", "/readings/", Some(&token), long.clone()).await;
    assert_eq!(status, StatusCode::CREATED, "{record}");
    for field in ["sensor_id", "metric", "unit"] {
        assert_eq!(record[field], long[field]);
    }
    for owner in [user, other] {
        database
            .query(
                "DELETE FROM readings WHERE owner_id = $1",
                &[Parameter::Uuid(owner)],
            )
            .await
            .unwrap();
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&owner.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

#[tokio::test]
#[ignore = "requires installing the exact published readings schema"]
async fn readings_http_validation_matches_the_published_schemas() {
    let module = std::env::var_os("MOLECULE_TEST_READINGS_JS_MODULE")
        .expect("set MOLECULE_TEST_READINGS_JS_MODULE to the exact package entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/readings-reference.mjs");
    let output = Command::new("node")
        .arg(fixture)
        .arg(module)
        .output()
        .unwrap();
    assert!(output.status.success(), "published readings fixture failed");
    let cases: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(cases.len(), 14);

    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let (app, store) = fixture_app(database.clone(), AggregationDialect::Sqlite).await;
    let (user, token) = register(&app).await;
    for case in cases {
        let path = case["path"].as_str().unwrap();
        let (status, body) = call(
            &app,
            case["method"].as_str().unwrap(),
            path,
            Some(&token),
            case["body"].clone(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
        assert_eq!(body, case["expected"], "{path}");
    }
    assert_eq!(store.count(user).await.unwrap(), 0);
    database.close().await;
}

#[tokio::test]
async fn sqlite_readings_persist_scoped_batches_and_compute_time_buckets() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    exercise(Arc::new(database), AggregationDialect::Sqlite).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_readings_persist_scoped_batches_and_compute_time_buckets() {
    let _fixture = POSTGRES_FIXTURE.lock().await;
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let parsed = url::Url::parse(&url).unwrap_or_else(|_| panic!("Invalid PostgreSQL fixture URL"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    exercise(Arc::new(database), AggregationDialect::Postgres).await;
}

type RouteCase<'a> = (&'a str, &'a str, Option<usize>, Value);

async fn published_readings_cases(url: &str, cases: &[RouteCase<'_>]) -> Value {
    run_published_readings_cases(url, cases, [Uuid::new_v4(), Uuid::new_v4()], false).await
}

async fn run_published_readings_cases(
    url: &str,
    cases: &[RouteCase<'_>],
    owners: [Uuid; 2],
    preserve_rows: bool,
) -> Value {
    let reading_path = std::env::var_os("MOLECULE_TEST_READINGS_JS_MODULE").unwrap();
    let pg_path = std::env::var_os("MOLECULE_TEST_READINGS_PG_JS_MODULE").unwrap();
    let url = url.to_owned();
    let cases_json = serde_json::to_string(cases).unwrap();
    let reference = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("DATABASE_URL", url)
            .env("TZ", "Etc/UTC")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/readings-express-reference.mjs"
            ))
            .arg(reading_path)
            .arg(pg_path)
            .arg(cases_json)
            .arg(json!(owners).to_string())
            .arg(if preserve_rows { "keep" } else { "" })
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        reference.status.success(),
        "published Express readings fixture failed"
    );
    serde_json::from_slice(&reference.stdout).unwrap()
}

async fn replay_readings_cases(
    database: Arc<dyn Database>,
    dialect: AggregationDialect,
    cases: &[RouteCase<'_>],
) -> Value {
    let (app, store) = fixture_app(database.clone(), dialect).await;
    let users = [register(&app).await, register(&app).await];
    let mut responses = Vec::new();
    for (method, path, principal, input) in cases {
        let token = principal.map(|index| users[index].1.as_str());
        let (status, mut body) = call(&app, method, path, token, input.clone()).await;
        if status == StatusCode::CREATED && !path.ends_with("/bulk") {
            let index = principal.unwrap();
            assert_eq!(body["owner_id"], json!(users[index].0));
            let record = body.as_object_mut().unwrap();
            let id = record.remove("id").unwrap();
            assert!(
                id.as_str()
                    .is_some_and(|value| Uuid::parse_str(value).is_ok())
            );
            record.insert("owner_id".to_owned(), json!(index));
        }
        responses.push(json!([status.as_u16(), body]));
    }
    let counts = [
        store.count(users[0].0).await.unwrap(),
        store.count(users[1].0).await.unwrap(),
    ];
    for (owner, _) in users {
        database
            .query(
                "DELETE FROM readings WHERE owner_id = $1",
                &[Parameter::Uuid(owner)],
            )
            .await
            .unwrap();
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&owner.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
    json!({"responses": responses, "counts": counts})
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published Express readings and database packages"]
async fn readings_lifecycle_matches_published_express_on_live_databases() {
    let _fixture = POSTGRES_FIXTURE.lock().await;
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    assert!(url::Url::parse(&url).is_ok_and(|url| url.path().starts_with("/rust-")));
    let reading = |value, time| {
        json!({
            "sensor_id": "rust-meter", "metric": "rust-energy", "value": value,
            "unit": "kwh", "recorded_at": time,
            "metadata": {"source": "rust-reference"}, "owner_id": "rust-input-owner",
        })
    };
    let cases = [
        (
            "POST",
            "/readings/",
            Some(0),
            reading(1.25, "2026-02-08T00:02:00Z"),
        ),
        (
            "POST",
            "/readings/bulk",
            Some(0),
            json!({"readings": [
                reading(2.5, "2026-02-08T00:04:00Z"), reading(5.125, "2026-02-08T00:07:00Z")
            ]}),
        ),
        (
            "POST",
            "/readings",
            Some(1),
            reading(98.75, "2026-02-08T00:03:00Z"),
        ),
        (
            "GET",
            "/readings?granularity=raw&sensor_id=rust-meter&from=2026-02-08&to=2026-02-08T00%3A04%3A00Z",
            Some(0),
            Value::Null,
        ),
        (
            "GET",
            "/readings?granularity=5min&metric=rust-energy",
            Some(0),
            Value::Null,
        ),
        (
            "GET",
            "/readings?granularity=hour&limit=1",
            Some(0),
            Value::Null,
        ),
        ("GET", "/readings?granularity=day", Some(0), Value::Null),
        ("GET", "/readings/", Some(1), Value::Null),
        (
            "GET",
            "/readings?sensor_id=rust-missing",
            Some(0),
            Value::Null,
        ),
        ("GET", "/readings/", None, Value::Null),
        ("POST", "/readings", None, json!({})),
        ("POST", "/readings/bulk", None, json!({"readings": []})),
        ("GET", "/readings?limit=invalid", None, Value::Null),
    ];
    let pg = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap(),
    );
    let native_pg = replay_readings_cases(pg, AggregationDialect::Postgres, &cases).await;
    let sql = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let native_sql = replay_readings_cases(sql, AggregationDialect::Sqlite, &cases).await;
    let reference = published_readings_cases(&url, &cases).await;
    assert_eq!(native_pg, reference);
    assert_eq!(native_sql, reference);
    assert_eq!(reference["counts"], json!([3, 1]));
    assert_eq!(reference["responses"][9][0], 401);
    for index in 10..13 {
        assert_eq!(reference["responses"][index][0], 400);
        assert_eq!(
            reference["responses"][index][1]["error"],
            "Validation failed"
        );
    }

    let mut zoned_url = url::Url::parse(&url).unwrap();
    zoned_url
        .query_pairs_mut()
        .append_pair("options", "-c TimeZone=America/St_Johns");
    let zoned_cases = [
        (
            "POST",
            "/readings",
            Some(0),
            reading(1.25, "2026-02-08T00:02:00Z"),
        ),
        ("GET", "/readings?granularity=hour", Some(0), Value::Null),
        ("GET", "/readings?granularity=day", Some(0), Value::Null),
    ];
    let zoned = Arc::new(
        Postgres::open_with_settings(
            &url,
            PostgresSettings {
                max_connections: NonZeroU32::new(1).unwrap(),
                idle_timeout: None,
                ..Default::default()
            },
            FailureReporter::default(),
        )
        .await
        .unwrap(),
    );
    let active_zone = zoned
        .query(
            "SELECT set_config('TimeZone', 'America/St_Johns', false) AS zone",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(
        active_zone.rows[0]["zone"],
        Cell::Text("America/St_Johns".into())
    );
    let native = replay_readings_cases(zoned, AggregationDialect::Postgres, &zoned_cases).await;
    let expected = published_readings_cases(zoned_url.as_str(), &zoned_cases).await;
    assert_eq!(native, expected);
    assert_eq!(
        native["responses"][1][1][0]["bucket_at"],
        "2026-02-07T23:30:00.000Z"
    );
    assert_eq!(
        native["responses"][2][1][0]["bucket_at"],
        "2026-02-07T03:30:00.000Z"
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published Express readings and database packages"]
async fn postgres_readings_interoperate_with_published_service_in_one_schema() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    let url = url::Url::parse(&url).unwrap();
    assert!(url.path().starts_with("/rust-"));
    let schema = format!("rust_readings_{}", Uuid::new_v4().simple());
    let mut native_url = url.clone();
    native_url
        .query_pairs_mut()
        .append_pair("options[search_path]", &schema);
    let mut published_url = url.clone();
    published_url
        .query_pairs_mut()
        .append_pair("options", &format!("-c search_path={schema}"));

    let admin = Postgres::open(url.as_str(), FailureReporter::default())
        .await
        .unwrap();
    admin
        .query(&format!("CREATE SCHEMA {schema}"), &[])
        .await
        .unwrap();
    let database = Arc::new(
        Postgres::open(native_url.as_str(), FailureReporter::default())
            .await
            .unwrap(),
    );
    let active = database
        .query("SELECT current_schema() AS schema", &[])
        .await
        .unwrap();
    assert_eq!(active.rows[0]["schema"], Cell::Text(schema.clone()));
    let (app, store) = fixture_app(database.clone(), AggregationDialect::Postgres).await;
    let (owner, token) = register(&app).await;
    let other = Uuid::new_v4();
    let timestamps = ["2026-02-08T00:02:00.125Z", "2026-02-08T00:04:00.250Z"];
    let (status, original) = call(
        &app,
        "POST",
        "/readings",
        Some(&token),
        json!({"sensor_id":"rust-meter","metric":"rust-energy","value":2.5,
            "recorded_at":timestamps[0],"metadata":{"levels":[1,{"active":true}]}}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(original["unit"], Value::Null);
    let original_id = Uuid::parse_str(original["id"].as_str().unwrap()).unwrap();

    database
        .query("ALTER TABLE readings ALTER COLUMN id DROP DEFAULT", &[])
        .await
        .unwrap();
    ReadingStore::open(database.clone(), AggregationDialect::Postgres)
        .await
        .unwrap();
    let insert = database
        .query(
            "INSERT INTO readings (owner_id, sensor_id, metric, value)
             VALUES ($1, 'rust-unrelated-sensor', 'rust-energy', 4) RETURNING id",
            &[Parameter::Uuid(other)],
        )
        .await
        .unwrap();
    assert!(matches!(&insert.rows[0]["id"], Cell::Text(id) if Uuid::parse_str(id).is_ok()));

    let raw_path = "/readings?metric=rust-energy&sensor_id=rust-meter&from=2026-02-08T00:02:00.125Z&to=2026-02-08T00:04:00.250Z";
    let grouped_path = "/readings?metric=rust-energy&sensor_id=rust-meter&granularity=5min";
    let cases = [
        ("GET", raw_path, Some(0), Value::Null),
        (
            "POST",
            "/readings",
            Some(0),
            json!({"sensor_id":"rust-meter","metric":"rust-energy","value":5.75,
                "unit":"kwh","recorded_at":timestamps[1],"metadata":{"source":"rust-published"}}),
        ),
        ("GET", raw_path, Some(0), Value::Null),
        ("GET", grouped_path, Some(0), Value::Null),
    ];
    let expected =
        run_published_readings_cases(published_url.as_str(), &cases, [owner, other], true).await;
    let responses = expected["responses"].as_array().unwrap();
    assert_eq!(responses[0][0], 200);
    assert_eq!(responses[0][1].as_array().unwrap().len(), 1);
    assert_eq!(responses[0][1][0]["recorded_at"], timestamps[0]);
    assert_eq!(responses[1][0], 201);
    assert_eq!(responses[1][1]["recorded_at"], timestamps[1]);
    assert_eq!(expected["counts"], json!([2, 1]));
    assert_eq!(store.count(owner).await.unwrap(), 2);
    assert_eq!(store.count(other).await.unwrap(), 1);

    for (path, response) in [(raw_path, &responses[2]), (grouped_path, &responses[3])] {
        let (status, data) = call(&app, "GET", path, Some(&token), Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(response, &json!([status.as_u16(), data]));
    }
    let original_row = database
        .query(
            "SELECT metadata FROM readings WHERE id = $1 AND owner_id = $2",
            &[Parameter::Uuid(original_id), Parameter::Uuid(owner)],
        )
        .await
        .unwrap();
    assert_eq!(
        original_row.rows[0]["metadata"],
        Cell::Json(original["metadata"].clone())
    );
    database.close().await;
    admin
        .query(&format!("DROP SCHEMA {schema} CASCADE"), &[])
        .await
        .unwrap();
    admin.close().await;
}

#[tokio::test]
async fn sqlite_readings_handles_defaults_empty_bulk_legacy_timestamps_and_i18n() {
    use molecule_api::{
        bond::Registry,
        i18n::{I18N, TranslateOptions, Translator, Values},
    };
    use molecule_api_readings::{GRANULARITIES, Granularity, ReadingQuery};

    struct TestLocale;
    impl Translator for TestLocale {
        fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
            format!("rust-readings-locale {key}")
        }
    }

    assert_eq!(
        GRANULARITIES.map(Granularity::as_str),
        ["raw", "5min", "hour", "day"]
    );

    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let mut key = Vec::new();
    key.extend_from_slice(Uuid::new_v4().as_bytes());
    key.extend_from_slice(Uuid::new_v4().as_bytes());
    let auth = Auth::with_password_provider(
        database.clone(),
        &key,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let store = ReadingStore::open(database.clone(), AggregationDialect::Sqlite)
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    registry.bond(I18N, Arc::new(TestLocale));
    let resource = Readings::with_registry(store.clone(), auth.clone(), registry);
    let app = auth.router().merge(resource.router());

    // Localized 401 unauthorized response when i18n translator is bonded.
    assert_eq!(
        call(&app, "GET", "/readings", None, Value::Null).await,
        (
            StatusCode::UNAUTHORIZED,
            json!({"error": "rust-readings-locale resource.error.unauthorized"})
        )
    );

    let (user, token) = register(&app).await;

    // Empty bulk slice succeeds with 0 inserted at the store layer, while HTTP POST /bulk rejects [].
    assert_eq!(resource.store().ingest_bulk(user, &[]).await.unwrap(), 0);
    let (st_empty, empty_body) = call(
        &app,
        "POST",
        "/readings/bulk",
        Some(&token),
        json!({"readings": []}),
    )
    .await;
    assert_eq!(st_empty, StatusCode::BAD_REQUEST);
    assert_eq!(empty_body["errors"][0]["field"], "readings");
    assert_eq!(empty_body["errors"][0]["code"], "too_small");

    // Ingest with omitted recorded_at, unit, and metadata defaults them cleanly.
    let (st, row) = call(
        &app,
        "POST",
        "/readings",
        Some(&token),
        json!({"sensor_id": "s-default", "metric": "temp", "value": 21.25}),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(row["unit"], Value::Null);
    assert_eq!(row["metadata"], Value::Null);
    assert!(row["recorded_at"].as_str().unwrap().ends_with('Z'));

    // Nullable unit is accepted; invalid metadata / invalid recorded_at / oversized unit rejected.
    let (st_null_unit, row_null_unit) = call(
        &app,
        "POST",
        "/readings",
        Some(&token),
        json!({"sensor_id": "s-default", "metric": "temp", "value": 22.0, "unit": null}),
    )
    .await;
    assert_eq!(st_null_unit, StatusCode::CREATED);
    assert_eq!(row_null_unit["unit"], Value::Null);

    let (st_bad, bad_body) = call(
        &app,
        "POST",
        "/readings",
        Some(&token),
        json!({
            "sensor_id": "s-default",
            "metric": "temp",
            "value": "not-a-number",
            "unit": "u".repeat(41),
            "recorded_at": "not-a-date",
            "metadata": []
        }),
    )
    .await;
    assert_eq!(st_bad, StatusCode::BAD_REQUEST);
    let fields: Vec<&str> = bad_body["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["field"].as_str().unwrap())
        .collect();
    assert_eq!(fields, vec!["value", "unit", "recorded_at", "metadata"]);

    // SQLite space-separated DEFAULT current_timestamp rows decode cleanly into RFC3339 Z strings.
    let legacy_id = Uuid::new_v4();
    database
        .query(
            "INSERT INTO readings (id, owner_id, sensor_id, metric, value, recorded_at) \
             VALUES ($1, $2, 's-legacy', 'temp', 19.5, '2026-03-04 05:06:07')",
            &[Parameter::Uuid(legacy_id), Parameter::Uuid(user)],
        )
        .await
        .unwrap();
    let legacy = store
        .list_raw(
            user,
            &ReadingQuery {
                sensor_id: Some("s-legacy".into()),
                ..ReadingQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(legacy.len(), 1);
    assert_eq!(legacy[0].recorded_at, "2026-03-04T05:06:07.000Z");
    assert_eq!(legacy[0].value, 19.5);

    // Calling list_aggregated with Granularity::Raw returns InvalidParameters.
    assert!(
        store
            .list_aggregated(user, Granularity::Raw, &ReadingQuery::default())
            .await
            .is_err()
    );

    database.close().await;
}
