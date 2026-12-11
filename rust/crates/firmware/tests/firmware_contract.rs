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

#[tokio::test]
async fn sqlite_firmware_updates_realtime_rate_limit_and_rollout_states() {
    use std::{
        num::NonZeroU32,
        sync::{
            Mutex,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
    };

    use chrono::Utc;
    use molecule_api::rate_limit::{
        Decision, Limiter, Options as RateLimitOptions, Override as RateLimitOverride, RATE_LIMIT,
        RateLimitError,
    };
    use molecule_api_firmware::is_uuid;
    use molecule_api_realtime::{
        ConnectionHandler, DisconnectionHandler, MessageHandler, Presence, Provider, REALTIME,
        RealtimeError, Room, RoomOptions,
    };

    // 1. is_uuid parity.
    assert!(is_uuid("11111111-1111-1111-1111-111111111111"));
    assert!(is_uuid("aBcDeF12-3456-7890-abcd-ef1234567890"));
    assert!(!is_uuid("not-a-uuid"));
    assert!(!is_uuid("11111111111111111111111111111111"));
    assert!(!is_uuid(""));

    // 2. Setup SQLite + recording/failing Realtime + ToggleLimiter + counting DeviceAuthorization.
    struct RecordingRealtime {
        events: Mutex<Vec<(String, String, Value)>>,
        fail: AtomicBool,
    }
    #[async_trait]
    impl Provider for RecordingRealtime {
        async fn create_room(
            &self,
            name: String,
            _options: RoomOptions,
        ) -> Result<Room, RealtimeError> {
            Ok(Room {
                id: name.clone(),
                name,
                clients: vec![],
                metadata: None,
            })
        }
        async fn join_room(&self, _room: &str, _client: &str) -> Result<(), RealtimeError> {
            Ok(())
        }
        async fn leave_room(&self, _room: &str, _client: &str) -> Result<(), RealtimeError> {
            Ok(())
        }
        async fn broadcast(
            &self,
            room: &str,
            event: &str,
            data: Value,
        ) -> Result<(), RealtimeError> {
            self.events
                .lock()
                .unwrap()
                .push((room.to_owned(), event.to_owned(), data));
            if self.fail.load(Ordering::Relaxed) {
                return Err(RealtimeError::Closed);
            }
            Ok(())
        }
        async fn send_to(
            &self,
            _client: &str,
            _event: &str,
            _data: Value,
        ) -> Result<(), RealtimeError> {
            Ok(())
        }
        fn on_message(&self, _hook: MessageHandler) {}
        fn on_connection(&self, _hook: ConnectionHandler) {}
        fn on_disconnection(&self, _hook: DisconnectionHandler) {}
        async fn get_presence(&self, _room: &str) -> Result<Vec<Presence>, RealtimeError> {
            Ok(vec![])
        }
        async fn get_rooms(&self) -> Result<Vec<Room>, RealtimeError> {
            Ok(vec![])
        }
        async fn close(&self) {}
    }

    struct ToggleLimiter(AtomicBool);
    #[async_trait]
    impl Limiter for ToggleLimiter {
        async fn check(&self, _key: &str) -> Result<Decision, RateLimitError> {
            Ok(Decision {
                allowed: self.0.load(Ordering::Relaxed),
                remaining: 1,
                total: 1,
                reset_at: Utc::now(),
                retry_after: Some(60),
            })
        }
        async fn consume(
            &self,
            _key: &str,
            _cost: NonZeroU32,
            _overrides: RateLimitOverride,
        ) -> Result<Decision, RateLimitError> {
            let allowed = self.0.load(Ordering::Relaxed);
            Ok(Decision {
                allowed,
                remaining: u32::from(allowed),
                total: 1,
                reset_at: Utc::now(),
                retry_after: (!allowed).then_some(60),
            })
        }
        async fn reset(&self, _key: &str) -> Result<(), RateLimitError> {
            Ok(())
        }
        async fn refund(&self, _key: &str, _cost: u32) -> Result<(), RateLimitError> {
            Ok(())
        }
        fn configure(&self, _options: RateLimitOptions) {}
    }

    struct CountingTokens {
        inner: Tokens,
        calls: AtomicUsize,
    }
    #[async_trait]
    impl DeviceAuthorization for CountingTokens {
        async fn authenticate(&self, headers: &HeaderMap) -> Option<DeviceIdentity> {
            self.calls.fetch_add(1, Ordering::Relaxed);
            self.inner.authenticate(headers).await
        }
    }

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    for sql in IOT_SCHEMA {
        database.query(sql, &[]).await.unwrap();
    }
    let registry = Arc::new(Registry::default());
    let realtime = Arc::new(RecordingRealtime {
        events: Mutex::new(Vec::new()),
        fail: AtomicBool::new(false),
    });
    let limiter = Arc::new(ToggleLimiter(AtomicBool::new(true)));
    registry.bond(REALTIME, realtime.clone());
    registry.bond(RATE_LIMIT, limiter.clone());

    let firmware = Firmware::open(database.clone(), registry.clone())
        .await
        .unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let (owner, owner_token) = register(&auth.router(), "updates").await;
    let d1 = seed_device(database.as_ref(), owner).await;
    let d2 = seed_device(database.as_ref(), owner).await;
    let dev_token = format!("rust-fw-{}", Uuid::new_v4().simple());
    let counting_auth = Arc::new(CountingTokens {
        inner: Tokens(HashMap::from([(
            dev_token.clone(),
            DeviceIdentity {
                device_id: d1,
                owner_id: owner,
            },
        )])),
        calls: AtomicUsize::new(0),
    });
    let app = auth.router().merge(
        FirmwareRoutes::new(firmware, auth, registry, counting_auth.clone())
            .router_at("/api/firmware"),
    );

    // 3. Create, GET by id, PUT update (including clearing nullable download_url to null and deprecating).
    let (st, created) = call(
        &app,
        "POST",
        "/api/firmware",
        Some(&owner_token),
        json!({
            "version": "2.0.0",
            "device_type": "gateway",
            "download_url": "https://cdn.example.test/gw-2.0.0.bin",
            "checksum": "sha256:aaa",
            "file_size": 100
        }),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let fw_id = created["id"].as_str().unwrap();

    let (st, fetched) = call(
        &app,
        "GET",
        &format!("/api/firmware/{fw_id}"),
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(fetched["version"], "2.0.0");
    assert_eq!(
        call(
            &app,
            "GET",
            "/api/firmware/not-a-uuid",
            Some(&owner_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    // PUT clears nullable download_url & updates notes/checksum/size/status.
    let (st, updated) = call(
        &app,
        "PUT",
        &format!("/api/firmware/{fw_id}"),
        Some(&owner_token),
        json!({
            "release_notes": "Updated notes",
            "download_url": null,
            "checksum": null,
            "file_size": 256,
            "status": "deprecated"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(updated["release_notes"], "Updated notes");
    assert!(updated["download_url"].is_null());
    assert!(updated["checksum"].is_null());
    assert_eq!(updated["file_size"], 256);
    assert_eq!(updated["status"], "deprecated");

    // Publish and start rollout -> emits both `firmware:{d}` and `commands:{d}` realtime broadcasts.
    let (st, _) = call(
        &app,
        "POST",
        &format!("/api/firmware/{fw_id}/publish"),
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, rollout) = call(
        &app,
        "POST",
        "/api/firmware/rollouts",
        Some(&owner_token),
        json!({"firmware_id": fw_id, "device_ids": [d1, d2], "strategy": "gradual"}),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(rollout["strategy"], "gradual");
    let rollout_id = rollout["id"].as_str().unwrap();
    {
        let events = realtime.events.lock().unwrap();
        assert_eq!(events.len(), 4);
        assert!(
            events
                .iter()
                .any(|(r, e, _)| r == &format!("firmware:{d1}") && e == "rollout")
        );
        assert!(
            events
                .iter()
                .any(|(r, e, _)| r == &format!("commands:{d1}") && e == "command")
        );
    }

    // Best-effort realtime: failing realtime provider must not fail rollout creation.
    realtime.fail.store(true, Ordering::Relaxed);
    let (st, second_rollout) = call(
        &app,
        "POST",
        "/api/firmware/rollouts",
        Some(&owner_token),
        json!({"firmware_id": fw_id, "device_ids": [d1]}),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let second_rollout_id = second_rollout["id"].as_str().unwrap();

    // Non-UUID firmware_id filter on rollouts/list returns empty array (200).
    let (st, empty_list) = call(
        &app,
        "GET",
        "/api/firmware/rollouts/list?firmware_id=not-a-uuid",
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(empty_list, json!([]));

    // 4. Rate limit runs BEFORE device token verification (429 with Cache-Control: no-store, 0 auth calls).
    limiter.0.store(false, Ordering::Relaxed);
    let status_url = format!("/api/firmware/rollouts/{rollout_id}/devices/{d1}/status");
    let resp = app
        .clone()
        .oneshot(
            Request::post(&status_url)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({"status": "in_progress"}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(counting_auth.calls.load(Ordering::Relaxed), 0);

    // Re-enable limiter: invalid body returns 400 even with non-UUID rollout_id.
    limiter.0.store(true, Ordering::Relaxed);
    let bad_body = call(
        &app,
        "POST",
        &format!("/api/firmware/rollouts/not-a-uuid/devices/{d1}/status"),
        Some(&dev_token),
        json!({"status": "bogus"}),
    )
    .await;
    assert_eq!(bad_body.0, StatusCode::BAD_REQUEST);
    assert_eq!(counting_auth.calls.load(Ordering::Relaxed), 1);

    // Intermediate `in_progress` report leaves rollout active; canceled rollout stays canceled on completion.
    let in_prog = call(
        &app,
        "POST",
        &status_url,
        Some(&dev_token),
        json!({"status": "in_progress"}),
    )
    .await;
    assert_eq!(in_prog.0, StatusCode::OK);
    let (_, rollouts_active) = call(
        &app,
        "GET",
        &format!("/api/firmware/rollouts/list?firmware_id={fw_id}&status=active"),
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(rollouts_active.as_array().unwrap().len(), 2);

    // Mark second rollout canceled directly in DB; reporting completed preserves canceled status.
    database
        .query(
            "UPDATE firmware_rollouts SET status = 'canceled' WHERE id = $1",
            &[Parameter::Uuid(second_rollout_id.parse().unwrap())],
        )
        .await
        .unwrap();
    let canceled_rep = call(
        &app,
        "POST",
        &format!("/api/firmware/rollouts/{second_rollout_id}/devices/{d1}/status"),
        Some(&dev_token),
        json!({"status": "completed"}),
    )
    .await;
    assert_eq!(canceled_rep.0, StatusCode::OK);
    let (_, rollouts_canceled) = call(
        &app,
        "GET",
        &format!("/api/firmware/rollouts/list?firmware_id={fw_id}&status=canceled"),
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(rollouts_canceled.as_array().unwrap().len(), 1);
    assert_eq!(rollouts_canceled[0]["status"], "canceled");
}
