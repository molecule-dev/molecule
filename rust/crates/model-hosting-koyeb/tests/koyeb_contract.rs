use std::{
    collections::BTreeMap,
    num::{NonZeroU16, NonZeroU32},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Query, State},
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use molecule_api::model_hosting::{
    Accelerator, Access, DeployOptions, EndpointSpec, EndpointStatus, Error, Provider, Scaling,
};
use molecule_api_model_hosting_koyeb::{Config, Koyeb, to_definition};
use serde_json::{Value, json};

const NAME: &str = "rust-model";
const APP_ID: &str = "rust-app";
const SERVICE_ID: &str = "rust-service";
const OTHER_ID: &str = "rust-other-service";

#[derive(Default)]
struct Fixture {
    calls: Vec<&'static str>,
    app: bool,
    definition: Option<Value>,
    polls: usize,
    pending: bool,
    sibling: bool,
}

type Shared = Arc<Mutex<Fixture>>;

#[tokio::test]
async fn koyeb_serves_updates_scales_lists_and_deletes_only_its_app() {
    let (provider, state) = server().await;
    let spec = spec();
    let progress = Arc::new(Mutex::new(Vec::new()));
    let options = DeployOptions {
        timeout: Some(Duration::from_secs(2)),
        progress: Some(Arc::new({
            let progress = progress.clone();
            move |status| progress.lock().unwrap().push(status)
        })),
    };
    let endpoint = provider.deploy(&spec, options.clone()).await.unwrap();
    assert_eq!(endpoint.id, SERVICE_ID);
    assert_eq!(endpoint.url, "https://rust-model.example.test");
    assert_eq!(endpoint.region, "fra");
    assert_eq!(endpoint.status, EndpointStatus::Ready);
    assert_eq!(
        provider.deploy(&spec, options).await.unwrap().id,
        SERVICE_ID
    );
    assert_eq!(
        progress.lock().unwrap().as_slice(),
        [
            EndpointStatus::Deploying,
            EndpointStatus::Ready,
            EndpointStatus::Deploying,
            EndpointStatus::Ready,
        ]
    );
    assert!(
        provider
            .auth_headers(SERVICE_ID)
            .await
            .unwrap()
            .into_headers()
            .is_empty()
    );

    let inspected = provider.get(SERVICE_ID).await.unwrap().unwrap();
    assert_eq!(inspected.scaling, spec.scaling);
    assert_eq!(
        inspected.accelerator,
        Accelerator::Gpu {
            min_vram_gb: NonZeroU16::new(80).unwrap(),
            model: Some("gpu-nvidia-a100".into()),
        }
    );
    let endpoints = provider.list().await.unwrap();
    assert_eq!(endpoints.len(), 1);
    assert_eq!(endpoints[0].id, SERVICE_ID);

    let scaling = Scaling {
        min_instances: 1,
        ..spec.scaling
    };
    assert_eq!(
        provider.scale(SERVICE_ID, scaling).await.unwrap().scaling,
        scaling
    );
    let foreign = provider.scale(OTHER_ID, scaling).await.err();
    assert_eq!(foreign, Some(Error::Rejected(403)));
    assert_eq!(provider.remove(OTHER_ID).await, Err(Error::Rejected(403)));
    {
        let mut fixture = state.lock().unwrap();
        let definition = fixture.definition.as_ref().unwrap();
        assert_eq!(definition["scalings"][0]["min"], 1);
        assert!(
            definition["scalings"][0]["targets"][0]
                .get("sleep_idle_delay")
                .is_none()
        );
        assert_eq!(definition["extensions"]["providerField"], true);
        fixture.sibling = true;
    }
    assert_eq!(provider.remove(SERVICE_ID).await, Err(Error::Rejected(409)));
    state.lock().unwrap().sibling = false;
    provider.remove(SERVICE_ID).await.unwrap();
    provider.remove(SERVICE_ID).await.unwrap();
    assert!(provider.get(SERVICE_ID).await.unwrap().is_none());
    let fixture = state.lock().unwrap();
    assert!(fixture.definition.is_none() && !fixture.app);
    assert_eq!(
        fixture.calls,
        [
            "app create",
            "service create",
            "service update",
            "service page 2",
            "service update",
            "app delete"
        ]
    );
}

#[tokio::test]
async fn koyeb_validates_private_auth_before_writes_and_bounds_pending_polling() {
    let (provider, state) = server().await;
    let mut spec = spec();
    spec.server_enforces_auth = false;
    assert_eq!(
        provider.deploy(&spec, DeployOptions::default()).await.err(),
        Some(Error::MissingEndpointAuth)
    );
    assert!(state.lock().unwrap().calls.is_empty());
    spec.server_enforces_auth = true;
    spec.accelerator = Accelerator::Gpu {
        min_vram_gb: NonZeroU16::new(142).unwrap(),
        model: None,
    };
    assert_eq!(
        to_definition(&spec, "fra", "large"),
        Err(Error::UnsupportedAccelerator)
    );
    spec.accelerator = Accelerator::Cpu;
    state.lock().unwrap().pending = true;
    let endpoint = provider
        .deploy(
            &spec,
            DeployOptions {
                timeout: Some(Duration::from_millis(40)),
                ..DeployOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(endpoint.status, EndpointStatus::Failed);
    assert_eq!(
        endpoint.error.as_deref(),
        Some("model endpoint health deadline elapsed")
    );
    provider.remove(SERVICE_ID).await.unwrap();
    assert!(state.lock().unwrap().definition.is_none());
}

async fn server() -> (Koyeb, Shared) {
    let state = Arc::new(Mutex::new(Fixture::default()));
    let router = Router::new().fallback(handler).with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = Config {
        base_url: format!("http://{}", listener.local_addr().unwrap()),
        poll_interval: Duration::from_millis(5),
        request_timeout: Duration::from_secs(2),
        ..Config::default()
    };
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (Koyeb::new("rust-fixture", config).unwrap(), state)
}

async fn handler(
    State(state): State<Shared>,
    headers: HeaderMap,
    method: Method,
    uri: Uri,
    Query(query): Query<BTreeMap<String, String>>,
    body: Option<Json<Value>>,
) -> Response {
    assert_eq!(headers["authorization"], "Bearer rust-fixture");
    let mut state = state.lock().unwrap();
    let body = body.map(|Json(value)| value).unwrap_or_default();
    let result = match (method, uri.path()) {
        (Method::GET, "/v1/apps") => {
            assert_eq!(query["name"], NAME);
            json!({"apps": if state.app { vec![app()] } else { vec![] }})
        }
        (Method::POST, "/v1/apps") => {
            assert_eq!(body, json!({"name": NAME}));
            state.app = true;
            state.calls.push("app create");
            json!({"app": app()})
        }
        (Method::GET, "/v1/apps/rust-app") if state.app => json!({"app": app()}),
        (Method::GET, "/v1/apps/rust-other-app") => {
            json!({"app":{"id":"rust-other-app","name":"rust-unrelated"}})
        }
        (Method::DELETE, "/v1/apps/rust-app") => {
            assert!(!state.sibling);
            state.app = false;
            state.definition = None;
            state.calls.push("app delete");
            return StatusCode::NO_CONTENT.into_response();
        }
        (Method::GET, "/v1/services") => {
            assert_eq!(query["limit"], "100");
            let records = || {
                state
                    .definition
                    .iter()
                    .map(|_| service("HEALTHY"))
                    .collect::<Vec<_>>()
            };
            if let Some(app_id) = query.get("app_id") {
                assert_eq!(app_id, APP_ID);
                let mut records = records();
                if state.sibling {
                    records.push(json!({"id":"rust-sibling","app_id":APP_ID,"name":"rust-sibling","status":"HEALTHY"}));
                }
                json!({"services":records})
            } else if query["offset"] == "100" {
                state.calls.push("service page 2");
                json!({"services": [other()], "has_next": false})
            } else {
                assert_eq!(query["offset"], "0");
                json!({"services":records(), "has_next":true})
            }
        }
        (Method::POST, "/v1/services") => {
            assert_eq!(body["app_id"], APP_ID);
            save(&mut state, body["definition"].clone(), "service create");
            json!({"service":service("STARTING")})
        }
        (Method::PUT, "/v1/services/rust-service") => {
            save(&mut state, body["definition"].clone(), "service update");
            json!({"service":service("STARTING")})
        }
        (Method::GET, "/v1/services/rust-service") if state.definition.is_some() => {
            state.polls += 1;
            let status = if state.pending || state.polls == 1 {
                "STARTING"
            } else {
                "HEALTHY"
            };
            json!({"service":service(status)})
        }
        (Method::GET, "/v1/services/rust-other-service") => json!({"service":other()}),
        (Method::GET, "/v1/deployments/rust-deployment") => {
            json!({"deployment":{"definition":state.definition}})
        }
        (Method::GET, "/v1/services/rust-service") => return StatusCode::NOT_FOUND.into_response(),
        _ => panic!("unexpected Koyeb fixture request to {}", uri.path()),
    };
    Json(result).into_response()
}

fn save(state: &mut Fixture, mut definition: Value, action: &'static str) {
    assert!(state.app);
    assert_eq!(definition["name"], NAME);
    assert_eq!(definition["docker"]["entrypoint"], json!(["serve"]));
    assert_eq!(definition["docker"]["args"], json!(["--http"]));
    assert_eq!(
        definition["ports"],
        json!([{"port":8080,"protocol":"http"}])
    );
    assert_eq!(definition["regions"], json!(["fra"]));
    assert_eq!(definition["health_checks"][0]["http"]["path"], "/health");
    if definition["scalings"][0]["min"] == 0 {
        assert_eq!(
            definition["scalings"][0]["targets"][0]["sleep_idle_delay"]["value"],
            360
        );
        definition["extensions"] = json!({"providerField":true});
    }
    state.definition = Some(definition);
    state.polls = 0;
    state.calls.push(action);
}

fn app() -> Value {
    json!({"id":APP_ID,"name":NAME,"domains":[{"name":"rust-model.example.test"}]})
}

fn service(status: &str) -> Value {
    json!({"id":SERVICE_ID,"app_id":APP_ID,"name":NAME,"status":status,"latest_deployment_id":"rust-deployment"})
}

fn other() -> Value {
    json!({"id":OTHER_ID,"app_id":"rust-other-app","name":"rust-other-service","status":"HEALTHY"})
}

fn spec() -> EndpointSpec {
    EndpointSpec {
        name: NAME.into(),
        image: "registry.example.test/rust-model:fixture".into(),
        port: NonZeroU16::new(8080).unwrap(),
        health_path: "/health".into(),
        command: vec!["serve".into(), "--http".into()],
        env: BTreeMap::from([("MODEL".into(), "rust-fixture".into())]),
        secret_env: BTreeMap::new(),
        accelerator: Accelerator::Gpu {
            min_vram_gb: NonZeroU16::new(48).unwrap(),
            model: None,
        },
        cpu: None,
        memory_mb: None,
        region: "eu".into(),
        scaling: Scaling {
            min_instances: 0,
            max_instances: NonZeroU32::new(2).unwrap(),
            idle_timeout_seconds: 360,
            concurrency: NonZeroU32::new(8),
        },
        access: Access::Private,
        server_enforces_auth: true,
    }
}
