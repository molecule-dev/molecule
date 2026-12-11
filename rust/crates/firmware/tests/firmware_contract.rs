use std::{collections::HashMap, sync::Arc};

use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_firmware::{DeviceAuthorization, DeviceIdentity, Firmware, FirmwareRoutes};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

const ROOT: &str = "/firmware";
const IOT_SCHEMA: &[&str] = &[
    r#"CREATE TABLE IF NOT EXISTS iot_devices (
        id UUID PRIMARY KEY, owner_id UUID NOT NULL, firmware_version TEXT, updated_at TIMESTAMPTZ
    )"#,
    r#"CREATE TABLE IF NOT EXISTS fleets (id UUID PRIMARY KEY, owner_id UUID NOT NULL)"#,
    r#"CREATE TABLE IF NOT EXISTS fleet_memberships (
        fleet_id UUID NOT NULL, device_id UUID NOT NULL, PRIMARY KEY(fleet_id, device_id)
    )"#,
    r#"CREATE TABLE IF NOT EXISTS device_commands (
        id UUID PRIMARY KEY, device_id UUID NOT NULL, command_type TEXT NOT NULL, payload JSONB NOT NULL,
        priority TEXT NOT NULL, status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
    )"#,
];

#[tokio::test]
async fn sqlite_firmware_owner_scopes_commands_and_idempotent_reports() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing at a rust-prefixed database"]
async fn postgres_firmware_owner_scopes_commands_and_idempotent_reports() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure isolated firmware database");
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

struct Tokens(HashMap<String, DeviceIdentity>);

#[async_trait]
impl DeviceAuthorization for Tokens {
    async fn authenticate(&self, headers: &HeaderMap) -> Option<DeviceIdentity> {
        let token = headers
            .get(header::AUTHORIZATION)?
            .to_str()
            .ok()?
            .strip_prefix("Bearer ")?;
        self.0.get(token).copied()
    }
}

async fn contract(database: Arc<dyn Database>) {
    for sql in IOT_SCHEMA {
        database.query(sql, &[]).await.unwrap();
    }
    let registry = Arc::new(Registry::default());
    let firmware = Firmware::open(database.clone(), registry.clone())
        .await
        .unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let (owner, owner_token) = register(&auth.router(), "owner").await;
    let (other, other_token) = register(&auth.router(), "other").await;
    let first = seed_device(database.as_ref(), owner).await;
    let second = seed_device(database.as_ref(), owner).await;
    let third = seed_device(database.as_ref(), other).await;
    let fleet = Uuid::new_v4();
    database
        .query(
            "INSERT INTO fleets (id, owner_id) VALUES ($1,$2)",
            &[Parameter::Uuid(fleet), Parameter::Uuid(owner)],
        )
        .await
        .unwrap();
    for device in [second, third] {
        database
            .query(
                "INSERT INTO fleet_memberships (fleet_id, device_id) VALUES ($1,$2)",
                &[Parameter::Uuid(fleet), Parameter::Uuid(device)],
            )
            .await
            .unwrap();
    }
    let device_token = format!("rust-firmware-{}", Uuid::new_v4().simple());
    let second_token = format!("rust-firmware-{}", Uuid::new_v4().simple());
    let wrong_owner = format!("rust-firmware-{}", Uuid::new_v4().simple());
    let tokens = Arc::new(Tokens(HashMap::from([
        (
            device_token.clone(),
            DeviceIdentity {
                device_id: first,
                owner_id: owner,
            },
        ),
        (
            second_token.clone(),
            DeviceIdentity {
                device_id: second,
                owner_id: owner,
            },
        ),
        (
            wrong_owner.clone(),
            DeviceIdentity {
                device_id: first,
                owner_id: other,
            },
        ),
    ])));
    let app = auth
        .router()
        .merge(FirmwareRoutes::new(firmware, auth, registry, tokens).router());
    let run = tokio::spawn(exercise(Fixture {
        app,
        database: database.clone(),
        first,
        second,
        third,
        fleet,
        owner_token,
        other_token,
        device_token,
        second_token,
        wrong_owner,
    }))
    .await;
    let parameters = [
        Parameter::Uuid(first),
        Parameter::Uuid(second),
        Parameter::Uuid(third),
    ];
    database
        .query(
            "DELETE FROM device_commands WHERE device_id IN ($1,$2,$3)",
            &parameters,
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM iot_devices WHERE id IN ($1,$2,$3)",
            &parameters,
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM fleet_memberships WHERE fleet_id = $1",
            &[Parameter::Uuid(fleet)],
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM fleets WHERE id = $1",
            &[Parameter::Uuid(fleet)],
        )
        .await
        .unwrap();
    database
        .query(
            r#"DELETE FROM firmware_update_tasks WHERE rollout_id IN
        (SELECT id FROM firmware_rollouts WHERE owner_id = $1)"#,
            &[Parameter::Uuid(owner)],
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM firmware_rollouts WHERE owner_id = $1",
            &[Parameter::Uuid(owner)],
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM firmware_versions WHERE owner_id = $1",
            &[Parameter::Uuid(owner)],
        )
        .await
        .unwrap();
    run.unwrap();
}

struct Fixture {
    app: Router,
    database: Arc<dyn Database>,
    first: Uuid,
    second: Uuid,
    third: Uuid,
    fleet: Uuid,
    owner_token: String,
    other_token: String,
    device_token: String,
    second_token: String,
    wrong_owner: String,
}

async fn exercise(fixture: Fixture) {
    let Fixture {
        app,
        database,
        first,
        second,
        third,
        fleet,
        owner_token,
        other_token,
        device_token,
        second_token,
        wrong_owner,
    } = fixture;
    let owner = owner_token.as_str();
    let other = other_token.as_str();
    assert_eq!(call(&app, "GET", ROOT, None, Value::Null).await.0, 401);
    let invalid = call(
        &app,
        "POST",
        ROOT,
        Some(owner),
        json!({"version":"rust-1","device_type":"rust-sensor",
        "download_url":"javascript:void(0)"}),
    )
    .await;
    assert_eq!(invalid.0, 400);
    let (status, draft) = call(&app, "POST", ROOT, Some(owner), json!({
        "version":"rust-1.2.3","device_type":"rust-sensor","release_notes":"Rust release",
        "download_url":"https://example.test/rust-fixture.bin","checksum":"rust-checksum","file_size":"42"
    })).await;
    assert_eq!(status, 201);
    assert_eq!(draft["file_size"], 42);
    assert_eq!(draft["status"], "draft");
    let id = draft["id"].as_str().unwrap();
    let (status, listed) = call(
        &app,
        "GET",
        "/firmware?page=1e0&limit=0x1&status=draft",
        Some(owner),
        Value::Null,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["id"], id);
    let invalid_page = call(
        &app,
        "GET",
        "/firmware?limit=1&limit=2",
        Some(owner),
        Value::Null,
    )
    .await;
    assert_eq!(invalid_page.0, 400);
    assert_eq!(
        invalid_page.1["errors"][0],
        json!({
            "field": "limit", "message": "Invalid input: expected number, received NaN", "code": "invalid_type",
        })
    );
    let path = format!("{ROOT}/{id}");
    let rollouts = format!("{ROOT}/rollouts");
    let publish = format!("{path}/publish");
    let body = json!({"firmware_id":id,"device_ids":[first,first,third],"fleet_id":fleet,"strategy":"canary"});
    assert_eq!(
        call(&app, "GET", &path, Some(other), Value::Null).await.0,
        404
    );
    assert_eq!(
        call(
            &app,
            "PUT",
            &path,
            Some(other),
            json!({"release_notes":"Rust denied"})
        )
        .await
        .0,
        404
    );
    assert_eq!(
        call(&app, "POST", &rollouts, Some(other), body.clone())
            .await
            .0,
        404
    );
    assert_eq!(
        call(&app, "POST", &rollouts, Some(owner), body.clone())
            .await
            .1["error"],
        "Firmware must be published before rollout."
    );
    let published = call(&app, "POST", &publish, Some(owner), Value::Null).await;
    assert_eq!(published.1["status"], "published");
    assert!(published.1["released_at"].as_str().is_some());
    let empty = call(
        &app,
        "POST",
        &rollouts,
        Some(owner),
        json!({"firmware_id":id,"device_ids":[third]}),
    )
    .await;
    assert_eq!(empty.0, 400);
    let (status, active) = call(&app, "POST", &rollouts, Some(owner), body).await;
    assert_eq!(status, 201);
    assert_eq!(active["status"], "active");
    assert_eq!(active["target_count"], 2);
    assert_eq!(active["strategy"], "canary");
    assert_eq!(active["device_ids"], json!([first, second]));
    let rollout = active["id"].as_str().unwrap();
    let list = format!("{rollouts}/list?firmware_id={id}&page=1e0&limit=0x1");
    assert_eq!(
        call(&app, "GET", &list, Some(other), Value::Null).await.1,
        json!([])
    );
    let commands = database
        .query(
            "SELECT device_id, payload FROM device_commands WHERE device_id IN ($1,$2,$3)",
            &[
                Parameter::Uuid(first),
                Parameter::Uuid(second),
                Parameter::Uuid(third),
            ],
        )
        .await
        .unwrap();
    assert_eq!(commands.rows.len(), 2);
    for row in commands.rows {
        let payload = match &row["payload"] {
            Cell::Json(value) => value.clone(),
            Cell::Text(value) => serde_json::from_str(value).unwrap(),
            _ => panic!("invalid command payload"),
        };
        assert_eq!(payload["rollout_id"], rollout);
        assert_eq!(payload["firmware_id"], id);
    }

    let device = format!("{rollouts}/{rollout}/devices/{first}/status");
    let second_device = format!("{rollouts}/{rollout}/devices/{second}/status");
    let completed = json!({"status":"completed"});
    assert_eq!(
        call(
            &app,
            "POST",
            &device,
            Some(&device_token),
            json!({"status":"rust-invalid-state"}),
        )
        .await
        .0,
        400
    );
    assert_eq!(
        call(&app, "POST", &device, Some(owner), completed.clone())
            .await
            .0,
        401
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &device,
            Some(&second_token),
            completed.clone()
        )
        .await
        .0,
        403
    );
    assert_eq!(
        call(&app, "POST", &device, Some(&wrong_owner), completed.clone())
            .await
            .0,
        404
    );
    let (first_reply, duplicate) = tokio::join!(
        call(
            &app,
            "POST",
            &device,
            Some(&device_token),
            completed.clone()
        ),
        call(
            &app,
            "POST",
            &device,
            Some(&device_token),
            completed.clone()
        ),
    );
    assert_eq!(first_reply.1, json!({"ok":true}));
    assert_eq!(duplicate.1, json!({"ok":true}));
    let in_progress = call(&app, "GET", &list, Some(owner), Value::Null).await.1;
    assert_eq!(in_progress[0]["completed_count"], 1);
    assert_eq!(in_progress[0]["progress_percent"], 50);
    let rejected = call(
        &app,
        "POST",
        &second_device,
        Some(&second_token),
        json!({"status":"failed","error_message":"Rust fixture failure"}),
    )
    .await;
    assert_eq!(rejected.1, json!({"ok":true}));
    assert_eq!(
        call(&app, "POST", &second_device, Some(&second_token), completed)
            .await
            .0,
        200
    );
    let final_state = call(&app, "GET", &list, Some(owner), Value::Null).await.1;
    assert_eq!(final_state[0]["completed_count"], 1);
    assert_eq!(final_state[0]["failed_count"], 1);
    assert_eq!(final_state[0]["progress_percent"], 100);
    assert_eq!(final_state[0]["status"], "failed");
    let upgraded = database
        .query(
            "SELECT firmware_version FROM iot_devices WHERE id = $1",
            &[Parameter::Uuid(first)],
        )
        .await
        .unwrap();
    assert_eq!(
        upgraded.rows[0]["firmware_version"],
        Cell::Text("rust-1.2.3".to_owned())
    );
    let unchanged = database
        .query(
            "SELECT firmware_version FROM iot_devices WHERE id = $1",
            &[Parameter::Uuid(second)],
        )
        .await
        .unwrap();
    assert_eq!(unchanged.rows[0]["firmware_version"], Cell::Null);
}

async fn seed_device(database: &dyn Database, owner: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    database
        .query(
            "INSERT INTO iot_devices(id,owner_id) VALUES ($1,$2)",
            &[Parameter::Uuid(id), Parameter::Uuid(owner)],
        )
        .await
        .unwrap();
    id
}
async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-firmware-{label}-{}", Uuid::new_v4().simple());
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
    if method == "POST" && path.starts_with("/firmware/rollouts/") && path.ends_with("/status") {
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    }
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
