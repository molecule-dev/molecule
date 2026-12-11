use std::{
    collections::{BTreeMap, HashMap},
    num::{NonZeroU16, NonZeroU32},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Form, Json, Router,
    extract::{Query, State},
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::post,
};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode};
use molecule_api::{
    model_hosting::{
        Accelerator, Access, DeployOptions, EndpointSpec, EndpointStatus, Error, Provider, Scaling,
    },
    secrets::Definitions,
};
use molecule_api_model_hosting_cloud_run::{
    CLOUD_PLATFORM_SCOPE, CLOUD_RUN_API, CloudRun, Config, GOOGLE_TOKEN_URL, service_endpoint,
    to_run_service,
};
use serde_json::{Value, json};

const PROJECT: &str = "rust-project";
const ID: &str = "projects/rust-project/locations/us-central1/services/rust-model";
const FOREIGN: &str = "projects/rust-project/locations/us-central1/services/rust-foreign";
const ENDPOINT: &str = "https://rust-model.a.run.app";
const ADMIN_PREFIX: &str = "/v2/projects/rust-project/locations/us-central1/services";

struct Credentials {
    public_key: DecodingKey,
    token_url: String,
}

#[derive(Default)]
struct Fixtures {
    document: Option<Value>,
    polls: usize,
    access_exchanges: usize,
    identity_exchanges: usize,
    writes: Vec<&'static str>,
}

struct Shared {
    credentials: Credentials,
    state: Mutex<Fixtures>,
}

#[tokio::test]
async fn cloud_run_signs_service_account_assertions_and_scopes_lifecycle_writes() {
    let (provider, shared) = server().await;
    let mut spec = spec();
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
    assert_eq!(endpoint.id, ID);
    assert_eq!(endpoint.status, EndpointStatus::Ready);
    assert_eq!(endpoint.url, ENDPOINT);
    assert_eq!(endpoint.region, "us-central1");
    assert!(!provider.capabilities().accelerators.is_empty());

    let auth = provider.auth_headers(ID).await.unwrap().into_headers();
    assert_eq!(auth["authorization"], "Bearer rust-id-fixture");
    assert!(auth["authorization"].is_sensitive());
    assert_eq!(
        provider.auth_headers(ID).await.unwrap().into_headers()["authorization"],
        "Bearer rust-id-fixture"
    );
    assert_eq!(provider.list().await.unwrap().len(), 1);

    let scaling = Scaling {
        min_instances: 1,
        max_instances: NonZeroU32::new(5).unwrap(),
        ..spec.scaling
    };
    let scaled = provider.scale(ID, scaling).await.unwrap();
    assert_eq!(scaled.scaling.min_instances, 1);
    assert_eq!(scaled.scaling.max_instances.get(), 5);
    assert_eq!(scaled.scaling.concurrency, scaling.concurrency);
    assert_eq!(provider.remove(FOREIGN).await, Err(Error::Rejected(403)));
    assert_eq!(
        provider
            .remove("projects/other/locations/us-central1/services/rust-model")
            .await,
        Err(Error::Rejected(403))
    );

    spec.access = Access::Public;
    let updated = provider.deploy(&spec, options).await.unwrap();
    assert_eq!(updated.id, ID);
    assert!(
        provider
            .auth_headers(ID)
            .await
            .unwrap()
            .into_headers()
            .is_empty()
    );
    provider.remove(ID).await.unwrap();
    provider.remove(ID).await.unwrap();
    assert!(provider.get(ID).await.unwrap().is_none());
    assert_eq!(
        progress.lock().unwrap().as_slice(),
        [
            EndpointStatus::Deploying,
            EndpointStatus::Ready,
            EndpointStatus::Deploying,
            EndpointStatus::Ready
        ]
    );
    let fixture = shared.state.lock().unwrap();
    assert_eq!(fixture.writes, ["create", "scale", "update", "remove"]);
    assert_eq!(fixture.access_exchanges, 1);
    assert_eq!(fixture.identity_exchanges, 1);
}

#[tokio::test]
async fn cloud_run_rejects_oversized_gpu_before_contacting_the_management_api() {
    let (provider, shared) = server().await;
    let mut spec = spec();
    spec.accelerator = Accelerator::Gpu {
        min_vram_gb: NonZeroU16::new(25).unwrap(),
        model: None,
    };
    assert_eq!(
        provider.deploy(&spec, DeployOptions::default()).await.err(),
        Some(Error::UnsupportedAccelerator)
    );
    let fixture = shared.state.lock().unwrap();
    assert!(fixture.writes.is_empty());
    assert_eq!(fixture.access_exchanges, 0);
}

async fn server() -> (CloudRun, Arc<Shared>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let token_url = format!("{origin}/oauth/token");
    let key = openssl::rsa::Rsa::generate(2048).unwrap();
    let private = String::from_utf8(key.private_key_to_pem().unwrap()).unwrap();
    let public = DecodingKey::from_rsa_pem(&key.public_key_to_pem().unwrap()).unwrap();
    let shared = Arc::new(Shared {
        credentials: Credentials {
            public_key: public,
            token_url: token_url.clone(),
        },
        state: Mutex::default(),
    });
    let app = Router::new()
        .route("/oauth/token", post(token))
        .fallback(admin)
        .with_state(shared.clone());
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let provider=CloudRun::new(PROJECT,&json!({
        "client_email":"rust-fixture@qa.example.test","private_key":private,"private_key_id":"rust-ephemeral"
    }).to_string(),Config {
        admin_url:origin,token_url,request_timeout:Duration::from_secs(2),
        poll_interval:Duration::from_millis(2),..Config::default()
    }).unwrap();
    (provider, shared)
}

async fn token(
    State(shared): State<Arc<Shared>>,
    Form(form): Form<HashMap<String, String>>,
) -> Json<Value> {
    assert_eq!(
        form["grant_type"],
        "urn:ietf:params:oauth:grant-type:jwt-bearer"
    );
    let mut validation = Validation::new(Algorithm::RS256);
    validation.set_issuer(&["rust-fixture@qa.example.test"]);
    validation.set_audience(&[shared.credentials.token_url.as_str()]);
    let assertion = decode::<Value>(
        &form["assertion"],
        &shared.credentials.public_key,
        &validation,
    )
    .expect("synthetic service-account JWT verified");
    assert_eq!(assertion.header.kid.as_deref(), Some("rust-ephemeral"));
    let claims = assertion.claims;
    assert_eq!(
        claims["exp"].as_u64().unwrap() - claims["iat"].as_u64().unwrap(),
        3600
    );
    let mut state = shared.state.lock().unwrap();
    if let Some(target) = claims["target_audience"].as_str() {
        assert_eq!(target, ENDPOINT);
        state.identity_exchanges += 1;
        Json(json!({"id_token":"rust-id-fixture","expires_in":3600}))
    } else {
        assert_eq!(
            claims["scope"],
            "https://www.googleapis.com/auth/cloud-platform"
        );
        state.access_exchanges += 1;
        Json(json!({"access_token":"rust-access-fixture","expires_in":3600}))
    }
}

async fn admin(
    State(shared): State<Arc<Shared>>,
    headers: HeaderMap,
    method: Method,
    uri: Uri,
    Query(query): Query<HashMap<String, String>>,
    body: Option<Json<Value>>,
) -> Response {
    assert_eq!(headers["authorization"], "Bearer rust-access-fixture");
    let mut state = shared.state.lock().unwrap();
    let body = body.map(|Json(body)| body).unwrap_or_default();
    let response = match (method, uri.path()) {
        (Method::POST, ADMIN_PREFIX) => {
            assert_eq!(query["serviceId"], "rust-model");
            assert_eq!(body["labels"]["managed-by"], "molecule-model-hosting");
            assert_eq!(body["invokerIamDisabled"], false);
            assert_eq!(body["template"]["nodeSelector"]["accelerator"], "nvidia-l4");
            assert_eq!(
                body["template"]["containers"][0]["resources"]["limits"]["memory"],
                "16384Mi"
            );
            assert_eq!(
                body["template"]["containers"][0]["startupProbe"]["httpGet"]["path"],
                "/ready"
            );
            state.document = Some(body);
            state.polls = 0;
            state.writes.push("create");
            json!({"name":"operations/rust-create"})
        }
        (Method::PATCH, "/v2/projects/rust-project/locations/us-central1/services/rust-model") => {
            if let Some(mask) = query.get("updateMask") {
                assert_eq!(
                    mask,
                    "template.scaling,template.maxInstanceRequestConcurrency"
                );
                assert_eq!(body["template"]["scaling"]["maxInstanceCount"], 5);
                state.document.as_mut().unwrap()["template"] = body["template"].clone();
                state.writes.push("scale");
            } else {
                assert_eq!(body["invokerIamDisabled"], true);
                state.document = Some(body);
                state.polls = 0;
                state.writes.push("update");
            }
            json!({"name":"operations/rust-update"})
        }
        (Method::GET, "/v2/projects/rust-project/locations/us-central1/services/rust-model") => {
            state.polls += 1;
            let Some(service) = state.document.as_ref() else {
                return StatusCode::NOT_FOUND.into_response();
            };
            service_response(service, state.polls == 1)
        }
        (Method::GET, "/v2/projects/rust-project/locations/us-central1/services/rust-foreign") => {
            json!({"name":FOREIGN,"labels":{"managed-by":"other"}})
        }
        (Method::GET, ADMIN_PREFIX) if !query.contains_key("pageToken") => {
            json!({"services":[{"name":FOREIGN}],"nextPageToken":"rust-page"})
        }
        (Method::GET, ADMIN_PREFIX) => {
            assert_eq!(query["pageToken"], "rust-page");
            json!({"services":[service_response(state.document.as_ref().unwrap(),false)]})
        }
        (Method::GET, "/v2/projects/rust-project/locations/europe-west4/services") => {
            json!({"services":[]})
        }
        (Method::DELETE, "/v2/projects/rust-project/locations/us-central1/services/rust-model") => {
            state.document = None;
            state.writes.push("remove");
            json!({"name":"operations/rust-delete"})
        }
        _ => panic!("unexpected Cloud Run fixture path {}", uri.path()),
    };
    Json(response).into_response()
}

fn service_response(body: &Value, pending: bool) -> Value {
    let mut service = body.clone();
    service["name"] = json!(ID);
    service["uri"] = json!(ENDPOINT);
    service["reconciling"] = json!(pending);
    service["terminalCondition"] =
        json!({"state":if pending {"CONDITION_PENDING"} else {"CONDITION_SUCCEEDED"}});
    service
}

fn spec() -> EndpointSpec {
    EndpointSpec {
        name: "rust-model".into(),
        image: "registry.example.test/rust-model:fixture".into(),
        port: NonZeroU16::new(8080).unwrap(),
        health_path: "/ready".into(),
        command: vec!["serve".into(), "--http".into()],
        env: BTreeMap::from([("MODEL".into(), "rust-fixture".into())]),
        secret_env: BTreeMap::new(),
        accelerator: Accelerator::Gpu {
            min_vram_gb: NonZeroU16::new(24).unwrap(),
            model: Some("nvidia-l4".into()),
        },
        cpu: None,
        memory_mb: None,
        region: "us".into(),
        scaling: Scaling {
            min_instances: 0,
            max_instances: NonZeroU32::new(3).unwrap(),
            idle_timeout_seconds: 10,
            concurrency: NonZeroU32::new(2),
        },
        access: Access::Private,
        server_enforces_auth: false,
    }
}

#[tokio::test]
async fn cloud_run_maps_cpu_and_gpu_specs_handles_failed_rollouts_pagination_and_registers_secrets()
{
    assert_eq!(CLOUD_RUN_API, "https://run.googleapis.com");
    assert_eq!(GOOGLE_TOKEN_URL, "https://oauth2.googleapis.com/token");
    assert_eq!(
        CLOUD_PLATFORM_SCOPE,
        "https://www.googleapis.com/auth/cloud-platform"
    );

    let definitions = Definitions::default();
    CloudRun::register_secrets(&definitions);
    assert!(definitions.get("GOOGLE_CLOUD_PROJECT").is_some());
    assert!(definitions.get("GOOGLE_SERVICE_ACCOUNT_JSON").is_some());

    // CPU service spec: 2 vCPU / 4096Mi defaults, request-billed (cpuIdle: true), no GPU fields, empty runtime account omitted.
    let mut cpu_spec = spec();
    cpu_spec.accelerator = Accelerator::Cpu;
    cpu_spec.command.clear();
    let cpu_body = to_run_service(&cpu_spec, Some(""));
    assert_eq!(cpu_body["invokerIamDisabled"], false);
    assert!(cpu_body["template"].get("nodeSelector").is_none());
    assert!(
        cpu_body["template"]
            .get("gpuZonalRedundancyDisabled")
            .is_none()
    );
    assert!(cpu_body["template"].get("serviceAccount").is_none());
    assert_eq!(
        cpu_body["template"]["containers"][0]["resources"]["limits"],
        json!({"cpu": "2", "memory": "4096Mi"})
    );
    assert_eq!(
        cpu_body["template"]["containers"][0]["resources"]["cpuIdle"],
        true
    );

    // GPU service spec enforces >= 4 CPU / 16384Mi, instance-billed (cpuIdle: false), runtimeServiceAccount set when non-empty.
    let mut gpu_spec = spec();
    gpu_spec.cpu = Some(2.0);
    gpu_spec.memory_mb = NonZeroU32::new(4096);
    let gpu_body = to_run_service(&gpu_spec, Some("runner@acme.iam.gserviceaccount.com"));
    assert_eq!(
        gpu_body["template"]["serviceAccount"],
        "runner@acme.iam.gserviceaccount.com"
    );
    assert_eq!(
        gpu_body["template"]["nodeSelector"],
        json!({"accelerator": "nvidia-l4"})
    );
    assert_eq!(gpu_body["template"]["gpuZonalRedundancyDisabled"], true);
    assert_eq!(
        gpu_body["template"]["containers"][0]["resources"],
        json!({
            "limits": {"cpu": "4", "memory": "16384Mi", "nvidia.com/gpu": "1"},
            "cpuIdle": false,
            "startupCpuBoost": true
        })
    );

    // service_endpoint maps CONDITION_FAILED without leaking upstream diagnostic message.
    let failed = service_endpoint(&json!({
        "name": ID,
        "uri": ENDPOINT,
        "reconciling": false,
        "terminalCondition": {"type": "Ready", "state": "CONDITION_FAILED", "message": "secret-image-path"},
        "template": {"scaling": {"minInstanceCount": 0, "maxInstanceCount": 2}}
    }))
    .unwrap();
    assert_eq!(failed.status, EndpointStatus::Failed);
    assert!(failed.error.is_some());
    assert!(!failed.error.unwrap().contains("secret-image-path"));

    // GPU in a non-L4 region fails before contacting any endpoint.
    let (base_provider, shared) = server().await;
    drop(base_provider);
    let key = openssl::rsa::Rsa::generate(2048).unwrap();
    let sa_json = json!({
        "client_email": "rust-fixture@qa.example.test",
        "private_key": String::from_utf8(key.private_key_to_pem().unwrap()).unwrap(),
        "private_key_id": ""
    })
    .to_string();
    let cpu_only_region_provider = CloudRun::new(
        PROJECT,
        &sa_json,
        Config {
            admin_url: "http://127.0.0.1:9".into(),
            token_url: "http://127.0.0.1:9/oauth/token".into(),
            us_region: "us-west1".into(),
            poll_interval: Duration::from_millis(5),
            ..Config::default()
        },
    )
    .unwrap();
    assert_eq!(
        cpu_only_region_provider
            .deploy(&spec(), DeployOptions::default())
            .await
            .err(),
        Some(Error::UnsupportedAccelerator)
    );
    assert_eq!(shared.state.lock().unwrap().access_exchanges, 0);

    // Concurrent auth_headers calls share a single ID token exchange, and cycle pagination is rejected.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let token_url = format!("{origin}/oauth/token");
    let public = DecodingKey::from_rsa_pem(&key.public_key_to_pem().unwrap()).unwrap();
    let edge_shared = Arc::new(Shared {
        credentials: Credentials {
            public_key: public,
            token_url: token_url.clone(),
        },
        state: Mutex::default(),
    });
    let app = Router::new()
        .route("/oauth/token", post(edge_token))
        .fallback(edge_admin)
        .with_state(edge_shared.clone());
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let provider = CloudRun::new(
        PROJECT,
        &sa_json,
        Config {
            admin_url: origin,
            token_url,
            request_timeout: Duration::from_secs(2),
            poll_interval: Duration::from_millis(2),
            ..Config::default()
        },
    )
    .unwrap();

    // Concurrent ID token exchanges collapse to 1 call.
    let (h1, h2) = tokio::join!(provider.auth_headers(ID), provider.auth_headers(ID));
    assert_eq!(
        h1.unwrap().into_headers()["authorization"],
        "Bearer rust-id-fixture"
    );
    assert_eq!(
        h2.unwrap().into_headers()["authorization"],
        "Bearer rust-id-fixture"
    );
    assert_eq!(edge_shared.state.lock().unwrap().identity_exchanges, 1);

    // Failed rollout surfaces EndpointStatus::Failed immediately without waiting for timeout.
    let failed_deploy = provider
        .deploy(
            &spec(),
            DeployOptions {
                timeout: Some(Duration::from_secs(2)),
                progress: None,
                ..DeployOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(failed_deploy.status, EndpointStatus::Failed);
    assert!(failed_deploy.error.is_some());

    // Pagination cycle is rejected with InvalidProviderResponse.
    assert_eq!(
        provider.list().await.err(),
        Some(Error::InvalidProviderResponse)
    );
}

async fn edge_token(
    State(shared): State<Arc<Shared>>,
    Form(form): Form<HashMap<String, String>>,
) -> Json<Value> {
    let mut validation = Validation::new(Algorithm::RS256);
    validation.set_issuer(&["rust-fixture@qa.example.test"]);
    validation.set_audience(&[shared.credentials.token_url.as_str()]);
    let assertion = decode::<Value>(
        &form["assertion"],
        &shared.credentials.public_key,
        &validation,
    )
    .unwrap();
    // Empty private_key_id must omit kid from the JWT header.
    assert_eq!(assertion.header.kid, None);
    let mut state = shared.state.lock().unwrap();
    if assertion.claims.get("target_audience").is_some() {
        state.identity_exchanges += 1;
        Json(json!({"id_token": "rust-id-fixture", "expires_in": 3600}))
    } else {
        state.access_exchanges += 1;
        Json(json!({"access_token": "rust-access-fixture", "expires_in": 3600}))
    }
}

async fn edge_admin(State(shared): State<Arc<Shared>>, method: Method, uri: Uri) -> Response {
    let mut state = shared.state.lock().unwrap();
    match (method, uri.path()) {
        (Method::GET, "/v2/projects/rust-project/locations/us-central1/services/rust-model") => {
            if state.writes.is_empty() {
                Json(json!({
                    "name": ID,
                    "uri": ENDPOINT,
                    "labels": {"managed-by": "molecule-model-hosting"},
                    "invokerIamDisabled": false,
                    "reconciling": false,
                    "terminalCondition": {"state": "CONDITION_SUCCEEDED"},
                    "template": {"scaling": {"minInstanceCount": 0, "maxInstanceCount": 3}}
                }))
                .into_response()
            } else {
                Json(json!({
                    "name": ID,
                    "uri": ENDPOINT,
                    "labels": {"managed-by": "molecule-model-hosting"},
                    "reconciling": false,
                    "terminalCondition": {"state": "CONDITION_FAILED", "message": "pull failed"},
                    "template": {"scaling": {"minInstanceCount": 0, "maxInstanceCount": 3}}
                }))
                .into_response()
            }
        }
        (Method::PATCH, "/v2/projects/rust-project/locations/us-central1/services/rust-model") => {
            state.writes.push("update");
            Json(json!({"name": "operations/update"})).into_response()
        }
        (Method::GET, ADMIN_PREFIX) => {
            Json(json!({"services": [], "nextPageToken": "loop-token"})).into_response()
        }
        (Method::GET, "/v2/projects/rust-project/locations/europe-west4/services") => {
            Json(json!({"services": []})).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}
