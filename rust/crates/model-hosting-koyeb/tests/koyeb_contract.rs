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
        ..DeployOptions::default()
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

#[tokio::test]
async fn koyeb_instance_selection_status_mapping_unhealthy_deploy_and_empty_page_stop() {
    use molecule_api::secrets::Definitions;
    use molecule_api_model_hosting_koyeb::{
        KOYEB_API, KOYEB_GPUS, instance_type_for, register_secrets, status,
    };

    assert_eq!(KOYEB_API, "https://app.koyeb.com");
    assert_eq!(KOYEB_GPUS.len(), 4);
    let definitions = Definitions::default();
    register_secrets(&definitions);
    assert!(definitions.get("KOYEB_API_TOKEN").unwrap().required);

    // Instance selection parity: CPU, min_vram_gb, explicit model override, unsupported VRAM.
    let mut s = spec();
    s.accelerator = Accelerator::Cpu;
    assert_eq!(instance_type_for(&s, "large"), Ok("large"));
    s.accelerator = Accelerator::Gpu {
        min_vram_gb: NonZeroU16::new(16).unwrap(),
        model: None,
    };
    assert_eq!(instance_type_for(&s, "large"), Ok("gpu-nvidia-l4"));
    s.accelerator = Accelerator::Gpu {
        min_vram_gb: NonZeroU16::new(40).unwrap(),
        model: None,
    };
    assert_eq!(instance_type_for(&s, "large"), Ok("gpu-nvidia-a100"));
    s.accelerator = Accelerator::Gpu {
        min_vram_gb: NonZeroU16::new(16).unwrap(),
        model: Some("gpu-nvidia-rtx-4000-sff-ada".into()),
    };
    assert_eq!(
        instance_type_for(&s, "large"),
        Ok("gpu-nvidia-rtx-4000-sff-ada")
    );

    // Status mapping parity.
    assert_eq!(status("HEALTHY"), EndpointStatus::Ready);
    assert_eq!(status("STARTING"), EndpointStatus::Deploying);
    assert_eq!(status("DEGRADED"), EndpointStatus::Deploying);
    assert_eq!(status("PAUSED"), EndpointStatus::ScaledToZero);
    assert_eq!(status("UNHEALTHY"), EndpointStatus::Failed);
    assert_eq!(status("DELETING"), EndpointStatus::Removed);
    assert_eq!(status("DELETED"), EndpointStatus::Removed);
    assert_eq!(status(""), EndpointStatus::Deploying);

    // Env merging: secret_env overrides env; empty command omits entrypoint/args.
    s.command.clear();
    s.env = BTreeMap::from([("A".into(), "1".into()), ("SHARED".into(), "plain".into())]);
    s.secret_env = BTreeMap::from([("SHARED".into(), "secret".into())]);
    let def = to_definition(&s, "was", "large").unwrap();
    assert!(def["docker"].get("entrypoint").is_none());
    assert!(def["docker"].get("args").is_none());
    assert_eq!(
        def["env"],
        json!([{"key":"A","value":"1"},{"key":"SHARED","value":"secret"}])
    );

    // Empty token rejected cleanly.
    assert!(Koyeb::new("   ", Config::default()).is_err());

    // Stub server: PAUSED during rollout keeps polling until UNHEALTHY; missing status on remove; empty page with has_next terminates.
    let polls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let polls_r = polls.clone();
    let app = Router::new().fallback(
        move |method: Method, uri: Uri, Query(query): Query<BTreeMap<String, String>>| {
            let polls = polls_r.clone();
            async move {
                let payload = match (method, uri.path()) {
                    (Method::GET, "/v1/apps") => json!({"apps": []}),
                    (Method::POST, "/v1/apps") => json!({"app": {"id": "a1", "name": "us-ep", "domains": [{"name": "us-ep.koyeb.app"}]}}),
                    (Method::GET, "/v1/apps/a1") => json!({"app": {"id": "a1", "name": "us-ep", "domains": [{"name": "us-ep.koyeb.app"}]}}),
                    (Method::DELETE, "/v1/apps/a1") => return StatusCode::NO_CONTENT.into_response(),
                    (Method::GET, "/v1/services") if query.contains_key("app_id") => {
                        json!({"services": [], "has_next": true})
                    }
                    (Method::GET, "/v1/services") => json!({"services": [], "has_next": true}),
                    (Method::POST, "/v1/services") => {
                        json!({"service": {"id": "s1", "app_id": "a1", "name": "us-ep", "status": "PAUSED"}})
                    }
                    (Method::GET, "/v1/services/s1") => {
                        let n = polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if n == 0 {
                            json!({"service": {"id": "s1", "app_id": "a1", "name": "us-ep", "status": "PAUSED"}})
                        } else if n == 1 {
                            json!({"service": {"id": "s1", "app_id": "a1", "name": "us-ep", "status": "UNHEALTHY"}})
                        } else {
                            // Omit `status` field entirely (matching Koyeb remove response in TS tests).
                            json!({"service": {"id": "s1", "app_id": "a1", "name": "us-ep"}})
                        }
                    }
                    _ => return StatusCode::NOT_FOUND.into_response(),
                };
                Json(payload).into_response()
            }
        },
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let koyeb = Koyeb::new(
        "tok",
        Config {
            base_url,
            poll_interval: Duration::from_millis(5),
            request_timeout: Duration::from_secs(2),
            ..Config::default()
        },
    )
    .unwrap();

    // Empty page with has_next=true stops cleanly without looping 100 times.
    assert!(koyeb.list().await.unwrap().is_empty());

    // Deploy maps "us" -> "was", keeps polling past PAUSED, stops on UNHEALTHY with Failed status + error.
    let mut us_spec = spec();
    us_spec.name = "us-ep".into();
    us_spec.region = "us".into();
    us_spec.accelerator = Accelerator::Cpu;
    let failed = koyeb
        .deploy(
            &us_spec,
            DeployOptions {
                timeout: Some(Duration::from_secs(2)),
                progress: None,
                ..DeployOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(failed.region, "was");
    assert_eq!(failed.status, EndpointStatus::Failed);
    assert!(failed.error.is_some());
    assert_eq!(polls.load(std::sync::atomic::Ordering::SeqCst), 2);

    // Service payload omitting `status` still deserializes and removes cleanly.
    koyeb.remove("s1").await.unwrap();

    server.abort();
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
