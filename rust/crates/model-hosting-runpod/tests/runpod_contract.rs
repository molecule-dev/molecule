use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::model_hosting::{
    Accelerator, DeployOptions, EndpointSpec, EndpointStatus, Error, Provider, Scaling,
};
use molecule_api_model_hosting_runpod::{Config, Runpod, gpu_ids};
use serde_json::{Value, json};

const ID: &str = "rust-endpoint";
const TEMPLATE: &str = "rust-template";

#[derive(Default)]
struct Observed {
    template: bool,
    endpoint: bool,
    health_calls: usize,
    calls: Vec<&'static str>,
    scaling: Option<Value>,
}

type Shared = Arc<Mutex<Observed>>;

#[tokio::test]
async fn runpod_creates_updates_scales_and_removes_a_scoped_fixture() {
    let (provider, state) = service().await;
    let progress = Arc::new(Mutex::new(Vec::new()));
    let options = DeployOptions {
        progress: Some(Arc::new({
            let progress = progress.clone();
            move |status| progress.lock().unwrap().push(status)
        })),
        timeout: Some(Duration::from_secs(1)),
        ..DeployOptions::default()
    };
    let spec = spec();
    assert_eq!(gpu_ids(&spec.accelerator).unwrap(), "AMPERE_24,ADA_24");
    let endpoint = provider.deploy(&spec, options.clone()).await.unwrap();
    assert_eq!(endpoint.status, EndpointStatus::Ready);
    assert_eq!(endpoint.id, ID);
    assert_eq!(endpoint.region, "eu");
    assert_eq!(
        progress.lock().unwrap().as_slice(),
        [EndpointStatus::Deploying, EndpointStatus::Ready]
    );
    assert!(
        provider.auth_headers(ID).await.unwrap().into_headers()["authorization"].is_sensitive()
    );
    assert_eq!(provider.deploy(&spec, options).await.unwrap().id, ID);
    assert_eq!(provider.list().await.unwrap().len(), 1);
    let mut scaling: Scaling = spec.scaling;
    scaling.min_instances = 1;
    scaling.idle_timeout_seconds = 10_000;
    let scaled = provider.scale(ID, scaling).await.unwrap();
    assert_eq!(scaled.scaling.idle_timeout_seconds, 3600);
    assert_eq!(scaled.scaling.min_instances, 1);
    assert!(provider.get(ID).await.unwrap().is_some());
    provider.remove(ID).await.unwrap();
    provider.remove(ID).await.unwrap();
    assert!(provider.get(ID).await.unwrap().is_none());
    let observed = state.lock().unwrap();
    assert_eq!(
        observed.calls,
        [
            "template create",
            "endpoint create",
            "template update",
            "endpoint update",
            "endpoint update",
            "endpoint drain",
            "endpoint delete",
            "template delete"
        ]
    );
    assert_eq!(observed.health_calls, 3);
    assert!(!observed.template && !observed.endpoint);
}

#[tokio::test]
async fn runpod_rejects_unsupported_hardware_before_mutating_a_template() {
    let (provider, state) = service().await;
    let mut spec = spec();
    spec.accelerator = Accelerator::Cpu;
    assert_eq!(
        provider.deploy(&spec, DeployOptions::default()).await.err(),
        Some(Error::UnsupportedAccelerator)
    );
    assert!(state.lock().unwrap().calls.is_empty());
    let invalid = Config {
        endpoint_template: "http://{id}.public.example.test".into(),
        ..Config::default()
    };
    assert!(Runpod::new("rust-fixture", invalid).is_err());
}

async fn service() -> (Runpod, Shared) {
    let observed = Arc::new(Mutex::new(Observed::default()));
    let router = Router::new()
        .route("/v1/templates", get(templates).post(create_template))
        .route(
            "/v1/templates/{id}",
            axum::routing::patch(update_template).delete(delete_template),
        )
        .route("/v1/endpoints", get(endpoints))
        .route(
            "/v1/endpoints/{id}",
            get(endpoint).patch(update_endpoint).delete(delete_endpoint),
        )
        .route("/graphql", post(graphql))
        .route("/gateway/{id}/health", get(health))
        .with_state(observed.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let config = Config {
        rest_url: format!("{origin}/v1"),
        graphql_url: format!("{origin}/graphql"),
        endpoint_template: format!("{origin}/gateway/{{id}}"),
        health_interval: Duration::from_millis(2),
        request_timeout: Duration::from_secs(2),
        ..Config::default()
    };
    (Runpod::new("rust-fixture", config).unwrap(), observed)
}

async fn templates(State(state): State<Shared>, headers: HeaderMap) -> Json<Value> {
    authorize(&headers);
    Json(if state.lock().unwrap().template {
        json!([template_record()])
    } else {
        json!([])
    })
}

async fn create_template(
    State(state): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    authorize(&headers);
    verify_template(&body);
    let mut state = state.lock().unwrap();
    state.template = true;
    state.calls.push("template create");
    Json(template_record())
}

async fn update_template(
    State(state): State<Shared>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    authorize(&headers);
    assert_eq!(id, TEMPLATE);
    verify_template(&body);
    state.lock().unwrap().calls.push("template update");
    Json(template_record())
}

async fn delete_template(
    State(state): State<Shared>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> StatusCode {
    authorize(&headers);
    assert_eq!(id, TEMPLATE);
    let mut state = state.lock().unwrap();
    assert!(!state.endpoint);
    state.template = false;
    state.calls.push("template delete");
    StatusCode::NO_CONTENT
}

async fn endpoints(State(state): State<Shared>, headers: HeaderMap) -> Json<Value> {
    authorize(&headers);
    let observed = state.lock().unwrap();
    Json(if observed.endpoint {
        json!([record(&observed)])
    } else {
        json!([])
    })
}

async fn endpoint(
    State(state): State<Shared>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    authorize(&headers);
    assert_eq!(id, ID);
    let observed = state.lock().unwrap();
    if observed.endpoint {
        Json(record(&observed)).into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    }
}

async fn update_endpoint(
    State(state): State<Shared>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    authorize(&headers);
    assert_eq!(id, ID);
    let mut observed = state.lock().unwrap();
    if body["workersMax"] == 0 {
        assert_eq!(body["workersMin"], 0);
        observed.calls.push("endpoint drain");
    } else {
        assert_eq!(body["workersMax"], 2);
        observed.calls.push("endpoint update");
    }
    observed.scaling = Some(body);
    Json(record(&observed))
}

async fn delete_endpoint(
    State(state): State<Shared>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> StatusCode {
    authorize(&headers);
    assert_eq!(id, ID);
    let mut observed = state.lock().unwrap();
    observed.endpoint = false;
    observed.calls.push("endpoint delete");
    StatusCode::NO_CONTENT
}

async fn graphql(
    State(state): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    authorize(&headers);
    let query = body["query"].as_str().unwrap();
    for part in [
        "saveEndpoint",
        "type: \"LB\"",
        "gpuIds: \"AMPERE_24,ADA_24\"",
        "locations: \"CZ,FR,GB,NO,RO\"",
        "templateId: \"rust-template\"",
    ] {
        assert!(query.contains(part));
    }
    let mut state = state.lock().unwrap();
    assert!(state.template);
    state.endpoint = true;
    state.calls.push("endpoint create");
    Json(json!({"data":{"saveEndpoint":{"id":ID,"name":"rust-model"}}}))
}

async fn health(
    State(state): State<Shared>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> StatusCode {
    authorize(&headers);
    assert_eq!(id, ID);
    let mut observed = state.lock().unwrap();
    observed.health_calls += 1;
    if observed.health_calls == 1 {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::OK
    }
}

fn verify_template(body: &Value) {
    assert_eq!(body["ports"], json!(["8080/http"]));
    assert_eq!(body["env"]["PORT_HEALTH"], "8080");
    assert_eq!(body["env"]["HEALTH_CHECK_PATH"], "/health");
    assert_eq!(body["env"]["RUST_FIXTURE"], "rust-isolated");
    assert_eq!(body["dockerStartCmd"], json!(["serve", "model"]));
}

fn record(observed: &Observed) -> Value {
    let scaling = observed.scaling.as_ref();
    json!({"id":ID, "name":"rust-model", "templateId":TEMPLATE,
           "workersMin":scaling.map_or(json!(0), |body| body["workersMin"].clone()),
           "workersMax":scaling.map_or(json!(2), |body| body["workersMax"].clone()),
           "idleTimeout":scaling.and_then(|body| body.get("idleTimeout")).cloned().unwrap_or(json!(5)),
           "workers":[],"gpuTypeIds":["AMPERE_24"],"dataCenterIds":["CZ"]})
}

fn template_record() -> Value {
    json!({"id":TEMPLATE,"name":"rust-model-template"})
}

fn authorize(headers: &HeaderMap) {
    assert_eq!(headers["authorization"], "Bearer rust-fixture");
}

fn spec() -> EndpointSpec {
    serde_json::from_value(json!({
        "name":"rust-model", "image":"ghcr.io/example/rust-model:1", "port":8080, "healthPath":"/health",
        "command":["serve","model"], "env":{"RUST_FIXTURE":"rust-isolated"},
        "accelerator":{"kind":"gpu","minVramGb":24}, "region":"eu",
        "scaling":{"minInstances":0,"maxInstances":2,"idleTimeoutSeconds":5,"concurrency":1},
    })).unwrap()
}

#[tokio::test]
async fn runpod_helpers_secrets_health_timeout_and_graphql_errors_match_contract() {
    use std::num::NonZeroU16;

    use molecule_api::secrets::Definitions;
    use molecule_api_model_hosting_runpod::{
        RUNPOD_GPU_POOLS, RUNPOD_GRAPHQL, RUNPOD_REST, to_graphql_literal, to_template,
    };

    assert_eq!(RUNPOD_REST, "https://rest.runpod.io/v1");
    assert_eq!(RUNPOD_GRAPHQL, "https://api.runpod.io/graphql");
    assert_eq!(RUNPOD_GPU_POOLS.len(), 7);

    // Secret registration
    let definitions = Definitions::default();
    Runpod::register_secrets(&definitions);
    let key_def = definitions
        .get("RUNPOD_API_KEY")
        .expect("RUNPOD_API_KEY registered");
    assert!(key_def.required);
    assert_eq!(
        key_def.help_url.as_deref(),
        Some("https://www.console.runpod.io/user/settings")
    );

    // GPU pool selection
    assert_eq!(
        gpu_ids(&Accelerator::Gpu {
            min_vram_gb: NonZeroU16::new(16).unwrap(),
            model: None
        })
        .unwrap(),
        "AMPERE_16"
    );
    assert_eq!(
        gpu_ids(&Accelerator::Gpu {
            min_vram_gb: NonZeroU16::new(20).unwrap(),
            model: None
        })
        .unwrap(),
        "AMPERE_24,ADA_24"
    );
    assert_eq!(
        gpu_ids(&Accelerator::Gpu {
            min_vram_gb: NonZeroU16::new(16).unwrap(),
            model: Some("ADA_24".into())
        })
        .unwrap(),
        "ADA_24"
    );
    assert_eq!(
        gpu_ids(&Accelerator::Gpu {
            min_vram_gb: NonZeroU16::new(160).unwrap(),
            model: None
        }),
        Err(Error::UnsupportedAccelerator)
    );

    // GraphQL literal serialization + field name validation
    let literal =
        to_graphql_literal(&json!({ "flag": true, "name": "a \"b\"", "workersMin": 0 })).unwrap();
    assert_eq!(literal, r#"{ flag: true, name: "a \"b\"", workersMin: 0 }"#);
    assert_eq!(
        to_graphql_literal(&json!({ "bad-key": 1 })),
        Err(Error::InvalidName)
    );

    // Template builder
    let s = spec();
    let tpl = to_template(&s, 20);
    assert_eq!(tpl["name"], "rust-model-template");
    assert_eq!(tpl["isServerless"], true);
    assert_eq!(tpl["containerDiskInGb"], 20);
    assert_eq!(tpl["ports"], json!(["8080/http"]));
    assert_eq!(tpl["env"]["PORT"], "8080");
    assert_eq!(tpl["env"]["PORT_HEALTH"], "8080");
    assert_eq!(tpl["env"]["HEALTH_CHECK_PATH"], "/health");

    // Stub server returning GraphQL errors cleans up newly created template, and health timeout returns Failed
    let deleted_templates = Arc::new(Mutex::new(Vec::<String>::new()));
    let del_srv = Arc::clone(&deleted_templates);
    let fail_gql = Arc::new(Mutex::new(true));
    let fail_gql_srv = Arc::clone(&fail_gql);
    let router = Router::new()
        .route("/v1/templates", get(|| async { Json(json!([])) }).post(|| async {
            Json(json!({ "id": "tpl-cleanup", "name": "rust-model-template" }))
        }))
        .route(
            "/v1/templates/{id}",
            axum::routing::delete(move |Path(id): Path<String>| {
                let del_srv = Arc::clone(&del_srv);
                async move {
                    del_srv.lock().unwrap().push(id);
                    StatusCode::NO_CONTENT
                }
            }),
        )
        .route("/v1/endpoints", get(|| async { Json(json!([])) }))
        .route(
            "/graphql",
            post(move || {
                let fail_gql_srv = Arc::clone(&fail_gql_srv);
                async move {
                    if *fail_gql_srv.lock().unwrap() {
                        (StatusCode::BAD_REQUEST, Json(json!({ "errors": [{ "message": "denied" }] }))).into_response()
                    } else {
                        Json(json!({ "data": { "saveEndpoint": { "id": "ep-slow", "name": "rust-model" } } })).into_response()
                    }
                }
            }),
        )
        .route("/gateway/{id}/health", get(|| async { StatusCode::SERVICE_UNAVAILABLE }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let srv = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let provider = Runpod::new(
        "rust-fixture",
        Config {
            rest_url: format!("{origin}/v1"),
            graphql_url: format!("{origin}/graphql"),
            endpoint_template: format!("{origin}/gateway/{{id}}"),
            health_interval: Duration::from_millis(5),
            request_timeout: Duration::from_secs(2),
            ..Config::default()
        },
    )
    .unwrap();

    // 400 on GraphQL rolls back newly created template
    assert_eq!(
        provider.deploy(&s, DeployOptions::default()).await.err(),
        Some(Error::Rejected(400))
    );
    assert_eq!(
        *deleted_templates.lock().unwrap(),
        vec!["tpl-cleanup".to_owned()]
    );

    // Health timeout yields Ok(Endpoint { status: Failed, error: Some(...) })
    *fail_gql.lock().unwrap() = false;
    let timed_out = provider
        .deploy(
            &s,
            DeployOptions {
                timeout: Some(Duration::from_millis(30)),
                ..DeployOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(timed_out.status, EndpointStatus::Failed);
    assert!(timed_out.error.is_some());
    srv.abort();
}
