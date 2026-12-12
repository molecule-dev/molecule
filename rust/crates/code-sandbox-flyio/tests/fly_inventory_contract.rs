use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use axum::{
    Json, Router,
    extract::{Path, Query as HttpQuery, State},
    http::StatusCode,
    response::IntoResponse,
    routing::get,
};
use molecule_api::{
    code_sandbox::{Query, SandboxError, SandboxInventory, Status},
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_code_sandbox_flyio::{Config, FlySandbox, Scope};
use serde_json::{Value, json};

const APP: &str = "rust-sandbox-fixture";
const MACHINE: &str = "aabbccddee0011";

fn machine(id: &str, state: &str, managed: bool) -> Value {
    json!({
        "id":id,"state":state,"created_at":"2026-12-08T13:00:00Z",
        "events":[{"type":"start","timestamp":2_000_000}, {"type":"start","timestamp":1_000_000}, {"type":"stop","timestamp":5}],
        "config":{"image":"registry.fly.io/rust-inventory:stable","metadata":{
            "molecule-sandbox.managed":managed.to_string(),
            "molecule-sandbox.projectId":"rust-fly-project",
            "molecule-sandbox.volumeName":"rust-fly-volume",
            "rust-purpose":"contract"
        }}
    })
}

async fn stub() -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .route("/v1/apps", get(|HttpQuery(params): HttpQuery<BTreeMap<String,String>>| async move {
            if params.get("org_slug").is_some_and(|org| org=="rust-truncated") {
                return Json(json!({"apps":[{"name":APP}],"total_apps":2,"next_cursor":"next"}));
            }
            Json(json!({"apps":[{"name":APP},{"name":"rust-sandbox-vanished"},{"name":"rust-control-plane"}],"total_apps":3}))
        }))
        .route("/v1/apps/{app}/machines", get(
            |State(seen): State<Arc<Mutex<Vec<String>>>>, Path(app): Path<String>| async move {
                seen.lock().unwrap().push(app.clone());
                match app.as_str() {
                    APP => Json(json!([
                        machine(MACHINE,"started",true),
                        machine("aabbccddee0012","suspended",true),
                        machine("aabbccddee0013","started",false),
                    ])).into_response(),
                    "rust-sandbox-vanished" => StatusCode::NOT_FOUND.into_response(),
                    _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                }
            },
        ))
        .route("/v1/apps/{app}/machines/{id}", get(
            |Path((app,id)): Path<(String,String)>| async move {
                if app==APP && id==MACHINE { return Json(machine(&id,"started",true)).into_response(); }
                StatusCode::NOT_FOUND.into_response()
            },
        ))
        .with_state(requests.clone());
    let address = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", address.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(address, app).await.unwrap();
    });
    (endpoint, requests, task)
}

#[tokio::test]
async fn fly_sandbox_inventory_matches_owned_apps_and_maps_native_machine_state() {
    let (endpoint, requests, server) = stub().await;
    let config = Config {
        endpoint,
        scope: Scope::Organization {
            slug: "rust-fixture".into(),
            app_prefix: "rust-sandbox".into(),
        },
        ..Config::for_app(APP)
    };
    let client = FlySandbox::new(&SecretValue::new("rust-fixture-value"), config).unwrap();
    let cases = client
        .find(&Query {
            project_id: Some("rust-fly-project".into()),
            labels: BTreeMap::from([("rust-purpose".into(), "contract".into())]),
            statuses: None,
        })
        .await
        .unwrap();
    assert_eq!(cases.len(), 2);
    assert_eq!(cases[0].status, Status::Running);
    assert_eq!(cases[1].status, Status::Sleeping);
    assert_eq!(cases[0].id, format!("{APP}:{MACHINE}"));
    assert_eq!(
        cases[0].template_ref.as_deref(),
        Some("registry.fly.io/rust-inventory:stable")
    );
    assert_eq!(cases[0].volume_name.as_deref(), Some("rust-fly-volume"));
    assert_eq!(cases[0].started_at.unwrap().timestamp_millis(), 1_000_000);
    assert!(cases[0].ports.is_empty());
    assert_eq!(*requests.lock().unwrap(), [APP, "rust-sandbox-vanished"]);
    assert_eq!(
        client.describe(&cases[0].id).await.unwrap().unwrap(),
        cases[0]
    );
    assert_eq!(
        client
            .describe(&format!("rust-control-plane:{MACHINE}"))
            .await,
        Err(SandboxError::InvalidConfiguration)
    );
    server.abort();
}

#[tokio::test]
async fn fly_sandbox_inventory_refuses_truncated_app_listings_before_inspection() {
    let (endpoint, requests, server) = stub().await;
    let config = Config {
        endpoint,
        scope: Scope::Organization {
            slug: "rust-truncated".into(),
            app_prefix: "rust-sandbox".into(),
        },
        ..Config::for_app(APP)
    };
    let client = FlySandbox::new(&SecretValue::new("rust-fixture-value"), config).unwrap();
    assert_eq!(
        client.find(&Query::default()).await,
        Err(SandboxError::Transport(HttpError::InvalidResponse))
    );
    assert!(requests.lock().unwrap().is_empty());
    server.abort();
}
