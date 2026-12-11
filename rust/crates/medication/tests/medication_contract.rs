use std::sync::Arc;

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    http::{StatusCode, header},
};
use chrono::{Local, NaiveDate, SecondsFormat, TimeZone};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_medication::{MedicationStore, Medications};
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

fn wire_date(date: &str) -> String {
    let date = date.parse::<NaiveDate>().unwrap();
    Local
        .from_local_datetime(&date.and_hms_opt(0, 0, 0).unwrap())
        .single()
        .unwrap()
        .to_utc()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

async fn assert_validation_contract(app: &Router, token: Option<&str>, path: &str, logs: &str) {
    let cases = [
        (
            "POST",
            "/medications",
            json!({
                "name":"","generic_name":7,"dosage":"","unit":[],"frequency":"monthly",
                "times_of_day":["8:0",null],"notes":true
            }),
            vec![
                (
                    "name",
                    "too_small",
                    "Too small: expected string to have >=1 characters",
                ),
                (
                    "generic_name",
                    "invalid_type",
                    "Invalid input: expected string, received number",
                ),
                (
                    "dosage",
                    "too_small",
                    "Too small: expected string to have >=1 characters",
                ),
                (
                    "unit",
                    "invalid_type",
                    "Invalid input: expected string, received array",
                ),
                (
                    "frequency",
                    "invalid_value",
                    "Invalid option: expected one of \"once\"|\"daily\"|\"twice_daily\"|\"three_times_daily\"|\"four_times_daily\"|\"as_needed\"|\"weekly\"|\"custom\"",
                ),
                (
                    "times_of_day.0",
                    "invalid_format",
                    "Invalid string: must match pattern /^\\d{2}:\\d{2}$/",
                ),
                (
                    "times_of_day.1",
                    "invalid_type",
                    "Invalid input: expected string, received null",
                ),
                (
                    "notes",
                    "invalid_type",
                    "Invalid input: expected string, received boolean",
                ),
            ],
        ),
        (
            "PUT",
            path,
            json!({"name":null,"dosage":12,"is_active":"yes"}),
            vec![
                (
                    "name",
                    "invalid_type",
                    "Invalid input: expected string, received null",
                ),
                (
                    "dosage",
                    "invalid_type",
                    "Invalid input: expected string, received number",
                ),
                (
                    "is_active",
                    "invalid_type",
                    "Invalid input: expected boolean, received string",
                ),
            ],
        ),
        (
            "POST",
            logs,
            json!({"taken_at":5,"status":"later","notes":[]}),
            vec![
                (
                    "taken_at",
                    "invalid_type",
                    "Invalid input: expected string, received number",
                ),
                (
                    "status",
                    "invalid_value",
                    "Invalid option: expected one of \"taken\"|\"skipped\"|\"late\"|\"missed\"",
                ),
                (
                    "notes",
                    "invalid_type",
                    "Invalid input: expected string, received array",
                ),
            ],
        ),
    ];
    for (method, route, input, issues) in cases {
        let errors = issues
            .into_iter()
            .map(|(field, code, message)| json!({"field":field,"code":code,"message":message}))
            .collect::<Vec<_>>();
        assert_eq!(
            call(app, method, route, token, input).await,
            (
                StatusCode::BAD_REQUEST,
                json!({"error":"Validation failed","errors":errors})
            )
        );
    }
}

async fn assert_contract(db: Arc<dyn Database>) {
    let seed = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        db.clone(),
        &seed,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let store = MedicationStore::open(db.clone()).await.unwrap();
    let app = auth
        .router()
        .merge(Medications::new(store.clone(), auth, Arc::new(Registry::default())).router());
    let (owner, token) = register(&app).await;
    let (other, other_token) = register(&app).await;
    let as_owner = Some(token.as_str());
    let as_other = Some(other_token.as_str());
    assert_eq!(
        call(&app, "GET", "/medications", None, Value::Null).await,
        (StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized."}))
    );
    let (status, invalid) = call(
        &app,
        "POST",
        "/medications",
        as_owner,
        json!({"name":"","dosage":"unit fixture","times_of_day":["7:00"]}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid["errors"][0]["field"], "name");
    assert_eq!(invalid["errors"][1]["field"], "times_of_day.0");
    let dosage = format!("rust-{}", "💚".repeat(75));
    let (status, second) = call(
        &app,
        "POST",
        "/medications/",
        as_owner,
        json!({
            "name":"rust-Z Fixture", "dosage":dosage, "generic_name":"rust-generic",
            "unit":"fixture unit","frequency":"twice_daily","times_of_day":["07:00","18:00"],
            "start_date":"2026-01-04T01:00:00+03:00","end_date":"2026-02-01","notes":"rust-private-fixture",
            "owner_id":other,"is_active":false
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(second["owner_id"], json!(owner));
    assert_eq!(second["name"], "rust-Z Fixture");
    assert_eq!(second["generic_name"], "rust-generic");
    assert_eq!(second["dosage"], dosage);
    assert_eq!(second["frequency"], "twice_daily");
    assert_eq!(second["times_of_day"], json!(["07:00", "18:00"]));
    assert_eq!(second["start_date"], wire_date("2026-01-04"));
    assert_eq!(second["end_date"], wire_date("2026-02-01"));
    assert_eq!(second["is_active"], true);
    let id: Uuid = second["id"].as_str().unwrap().parse().unwrap();
    let path = format!("/medications/{id}");
    let path_alias = format!("{path}/");
    let logs = format!("{path}/logs");
    let logs_alias = format!("{logs}/");
    assert_validation_contract(&app, as_owner, &path, &logs).await;
    for alias in [&path_alias, &format!("/medications/{}", id.simple())] {
        assert_eq!(
            call(&app, "GET", alias, as_owner, Value::Null).await,
            (StatusCode::OK, second.clone())
        );
    }
    let (status, first) = call(
        &app,
        "POST",
        "/medications",
        as_owner,
        json!({"name":"rust-A Fixture","dosage":"synthetic dose"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(first["frequency"], "daily");
    assert_eq!(first["times_of_day"], json!([]));
    let (status, list) = call(&app, "GET", "/medications", as_owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list[0]["id"], first["id"]);
    assert_eq!(list[1]["id"], second["id"]);
    assert_eq!(
        call(&app, "GET", "/medications", as_other, Value::Null)
            .await
            .1,
        json!([])
    );
    let (status, patched) = call(
        &app,
        "PUT",
        &path_alias,
        as_owner,
        json!({
            "is_active":false,"notes":null,"end_date":null,"owner_id":other,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(patched["is_active"], false);
    assert!(patched["notes"].is_null());
    assert!(patched["end_date"].is_null());
    assert_eq!(patched["start_date"], wire_date("2026-01-04"));
    assert_eq!(patched["generic_name"], "rust-generic");
    assert_eq!(patched["owner_id"], json!(owner));
    assert_eq!(patched["updated_at"], second["updated_at"]);
    assert_eq!(
        call(&app, "PUT", &path, as_owner, json!({})).await,
        (StatusCode::OK, patched)
    );
    assert_eq!(store.list(owner, false).await.unwrap().len(), 1);
    assert_eq!(store.list(owner, true).await.unwrap().len(), 2);
    assert_eq!(
        call(&app, "GET", &logs, as_owner, Value::Null).await,
        (StatusCode::OK, json!([]))
    );
    let adherence = "/medications/adherence/?from=2026-01-01&to=2026-02-01";
    let empty = json!({"taken":0,"total":0,"rate":0.0});
    assert_eq!(
        call(&app, "GET", adherence, as_owner, Value::Null).await.1,
        empty
    );
    for (time, status, expected) in [
        ("2026-01-05T07:00:00Z", None, "taken"),
        ("2026-01-05T18:00:00Z", Some("missed"), "missed"),
        ("2026-02-02T18:00:00Z", Some("skipped"), "skipped"),
    ] {
        let mut input = json!({"taken_at":time, "notes":"rust-log-fixture","owner_id":other});
        if let Some(status) = status {
            input["status"] = json!(status);
        }
        let (http_status, log) = call(&app, "POST", &logs_alias, as_owner, input).await;
        assert_eq!(http_status, StatusCode::CREATED);
        assert_eq!(log["status"], expected);
        assert_eq!(log["medication_id"], json!(id));
        assert_eq!(log["owner_id"], json!(owner));
    }
    let window = format!("{logs}?from=2026-01-05&to=2026-02-01");
    let (status, list) = call(&app, "GET", &window, as_owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list.as_array().unwrap().len(), 2);
    assert_eq!(list[0]["status"], "missed");
    assert_eq!(list[1]["status"], "taken");
    assert_eq!(list[0]["taken_at"], "2026-01-05T18:00:00.000Z");
    let duplicate = format!("{logs}?from=2026-03-01&from=2026-04-01");
    let (status, list) = call(&app, "GET", &duplicate, as_owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list.as_array().unwrap().len(), 3);
    assert_eq!(
        call(&app, "GET", adherence, as_owner, Value::Null).await.1,
        json!({"taken":1,"total":2,"rate":0.5})
    );
    assert_eq!(
        call(&app, "GET", adherence, as_other, Value::Null).await.1,
        empty
    );
    let bad_window = format!("{logs}?from=rust-invalid-timestamp");
    assert_eq!(
        call(&app, "GET", &bad_window, as_owner, Value::Null).await,
        (
            StatusCode::BAD_REQUEST,
            json!({"error":"Validation failed","errors":[
                {"field":"from","message":"Invalid timestamp","code":"invalid_format"}
            ]})
        )
    );
    for missing in [
        bad_window.as_str(),
        "/medications/rust-invalid-id/logs?from=rust-invalid-timestamp",
    ] {
        assert_eq!(
            call(&app, "GET", missing, as_other, Value::Null).await,
            (
                StatusCode::NOT_FOUND,
                json!({"error":"Medication not found"})
            )
        );
    }
    for (method, route, body) in [
        ("GET", &path, Value::Null),
        ("PUT", &path, json!({"notes":"rust-unowned"})),
        ("DELETE", &path, Value::Null),
        ("GET", &logs, Value::Null),
        ("POST", &logs, json!({"status":"taken"})),
    ] {
        assert_eq!(
            call(&app, method, route, as_other, body).await,
            (
                StatusCode::NOT_FOUND,
                json!({"error":"Medication not found"})
            )
        );
    }
    assert_eq!(
        call(&app, "DELETE", &path_alias, as_owner, Value::Null).await,
        (StatusCode::NO_CONTENT, Value::Null)
    );
    let stored = db
        .query(
            "SELECT COUNT(*) AS remaining FROM medication_logs WHERE medication_id=$1",
            &[Parameter::Uuid(id)],
        )
        .await
        .unwrap();
    assert_eq!(stored.rows[0]["remaining"], Cell::Integer(0));
    for user in [owner, other] {
        db.query(
            "DELETE FROM medications WHERE owner_id=$1",
            &[Parameter::Uuid(user)],
        )
        .await
        .unwrap();
        db.query(
            "DELETE FROM users WHERE id=$1",
            &[Parameter::Text(&user.to_string())],
        )
        .await
        .unwrap();
    }
    db.close().await;
}

#[tokio::test]
async fn sqlite_medications_preserve_schedules_dose_history_ownership_and_adherence() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    assert_contract(Arc::new(db)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_medications_preserve_schedules_dose_history_ownership_and_adherence() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let parsed = url::Url::parse(&url).unwrap_or_else(|_| panic!("Invalid PostgreSQL fixture URL"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    assert_contract(Arc::new(db)).await;
}

#[tokio::test]
async fn sqlite_medications_translates_errors_accepts_date_only_logs_and_mount_router() {
    use molecule_api::i18n::{I18N, TranslateOptions, Translator, Values};
    use molecule_api_medication::{LOG_STATUSES, MEDICATION_FREQUENCIES};

    struct PrefixTranslator;
    impl Translator for PrefixTranslator {
        fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
            format!("i18n:{key}")
        }
    }

    assert_eq!(MEDICATION_FREQUENCIES.len(), 8);
    assert_eq!(LOG_STATUSES, ["taken", "skipped", "late", "missed"]);

    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let seed = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        db.clone(),
        &seed,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let registry = Arc::new(Registry::default());
    registry.bond(I18N, Arc::new(PrefixTranslator));
    let store = MedicationStore::open(db.clone()).await.unwrap();
    let meds = Medications::new(store.clone(), auth.clone(), registry);
    let app = auth.router().nest("/custom-meds", meds.mount_router());

    // Unauthenticated requests on all endpoints return translated 401.
    for (method, path) in [
        ("GET", "/custom-meds"),
        ("POST", "/custom-meds"),
        ("GET", "/custom-meds/adherence"),
        ("PUT", "/custom-meds/00000000-0000-0000-0000-000000000000"),
        (
            "DELETE",
            "/custom-meds/00000000-0000-0000-0000-000000000000",
        ),
        (
            "GET",
            "/custom-meds/00000000-0000-0000-0000-000000000000/logs",
        ),
        (
            "POST",
            "/custom-meds/00000000-0000-0000-0000-000000000000/logs",
        ),
    ] {
        assert_eq!(
            call(&app, method, path, None, Value::Null).await,
            (
                StatusCode::UNAUTHORIZED,
                json!({"error": "i18n:resource.error.unauthorized"})
            )
        );
    }

    let (_owner, token) = register(&app).await;
    let as_owner = Some(token.as_str());

    // Not found returns translated medication.notFound.
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("/custom-meds/{}", Uuid::new_v4()),
            as_owner,
            Value::Null
        )
        .await,
        (
            StatusCode::NOT_FOUND,
            json!({"error": "i18n:medication.notFound"})
        )
    );

    // Create medication under mounted router.
    let (status, created) = call(
        &app,
        "POST",
        "/custom-meds",
        as_owner,
        json!({"name": "Vitamin D", "dosage": "1000 IU"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let id = created["id"].as_str().unwrap();

    // Empty body PUT succeeds as a no-op patch; empty body POST /logs logs default taken dose at now.
    let (status, noop_put) = call(
        &app,
        "PUT",
        &format!("/custom-meds/{id}"),
        as_owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(noop_put["name"], "Vitamin D");

    let (status, default_log) = call(
        &app,
        "POST",
        &format!("/custom-meds/{id}/logs"),
        as_owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(default_log["status"], "taken");
    assert!(default_log["taken_at"].as_str().is_some());

    // Date-only `taken_at` and `late` status are accepted; `late` counts in total but NOT taken.
    let (status, date_only_log) = call(
        &app,
        "POST",
        &format!("/custom-meds/{id}/logs"),
        as_owner,
        json!({"taken_at": "2026-01-05", "status": "late", "notes": null}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(date_only_log["status"], "late");
    assert_eq!(date_only_log["taken_at"], "2026-01-05T00:00:00.000Z");

    // Default 30-day adherence includes the empty-body "taken" dose logged at now.
    let (status, recent) = call(&app, "GET", "/custom-meds/adherence", as_owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(recent, json!({"taken": 1, "total": 1, "rate": 1.0}));

    // Adherence window over the `late` dose shows taken=0, total=1, rate=0.0.
    let (status, late_only) = call(
        &app,
        "GET",
        "/custom-meds/adherence?from=2026-01-01&to=2026-01-10",
        as_owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(late_only, json!({"taken": 0, "total": 1, "rate": 0.0}));

    // Duplicate `from` and invalid `to` on adherence return translated validation.failed.
    let (status, dup_err) = call(
        &app,
        "GET",
        "/custom-meds/adherence?from=2026-01-01&from=2026-01-02",
        as_owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(dup_err["error"], "i18n:validation.failed");

    let (status, bad_err) = call(
        &app,
        "GET",
        "/custom-meds/adherence?to=not-a-date",
        as_owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_err["error"], "i18n:validation.failed");

    db.close().await;
}
