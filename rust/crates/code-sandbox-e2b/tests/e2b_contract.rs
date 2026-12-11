use std::{collections::BTreeMap, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, Query as QueryParams, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
};
use molecule_api::{
    bond::Registry,
    code_sandbox::{
        EgressFilterState, Query, SANDBOX_INVENTORY, SandboxError, SandboxInventory, Status,
    },
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_code_sandbox_e2b::{
    CreateSandbox, E2b, E2bConfig, EgressProbeCodes, HOSTING_CAPABILITIES, NON_PUBLIC_IPV4_CIDRS,
    classify_egress_probe,
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};
use uuid::Uuid;

struct Call {
    target: String,
    method: Method,
    headers: HeaderMap,
    params: BTreeMap<String, String>,
    body: Value,
}

fn sandbox(id: &str, project: &str, state: &str) -> Value {
    json!({
        "sandboxID":id,"templateID":"rust-template","startedAt":"2026-01-02T03:04:05.001Z",
        "state":state,"metadata":{"projectId":project,"purpose":"rust-conformance"},
        "volumeMounts":[{"name":"rust-volume","path":"/workspace/project"}]
    })
}

async fn vendor(
    State(observed): State<mpsc::UnboundedSender<Call>>,
    OriginalUri(uri): OriginalUri,
    QueryParams(params): QueryParams<BTreeMap<String, String>>,
    method: Method,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let path = uri.path();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    let reply = match (path, &method) {
        ("/api/v2/sandboxes", &Method::POST) => Json(json!({
            "sandboxID":"rust-created","envdVersion":"1.0.0","envdAccessToken":"rust-guest-secret"
        }))
        .into_response(),
        ("/api/v2/sandboxes", &Method::GET)
            if params
                .get("metadata")
                .is_some_and(|m| m.contains("rust-stale-cursor")) =>
        {
            ([("x-next-token", "rust-stale")], Json(json!([]))).into_response()
        }
        ("/api/v2/sandboxes", &Method::GET)
            if params
                .get("nextToken")
                .is_some_and(|cursor| cursor == "rust-next+1") =>
        {
            Json(json!([sandbox(
                "rust-running",
                "rust-conformance",
                "running"
            )]))
            .into_response()
        }
        ("/api/v2/sandboxes", &Method::GET) => (
            [("x-next-token", "rust-next+1")],
            Json(json!([
                sandbox("rust-paused", "rust-conformance", "paused"),
                sandbox("rust-unrelated", "rust-other-project", "running")
            ])),
        )
            .into_response(),
        ("/api/sandboxes/rust%2Fpaused", &Method::GET) => {
            Json(sandbox("rust/paused", "rust-conformance", "paused")).into_response()
        }
        ("/api/sandboxes/rust-missing", _) => StatusCode::NOT_FOUND.into_response(),
        ("/api/sandboxes/rust-created", &Method::DELETE) => StatusCode::NO_CONTENT.into_response(),
        ("/api/sandboxes/rust-created/pause", &Method::POST) => {
            StatusCode::NO_CONTENT.into_response()
        }
        ("/api/sandboxes/rust-already-paused/pause", &Method::POST) => {
            StatusCode::CONFLICT.into_response()
        }
        ("/api/sandboxes/rust-missing/pause", &Method::POST) => {
            StatusCode::NOT_FOUND.into_response()
        }
        ("/api/sandboxes/rust-created/connect", &Method::POST) => Json(json!({
            "sandboxID": "rust-created",
            "domain": "e2b.app",
            "envdVersion": "1.0.0"
        }))
        .into_response(),
        ("/api/sandboxes/rust-missing/connect", &Method::POST) => {
            StatusCode::NOT_FOUND.into_response()
        }
        ("/api/sandboxes/rust-created/timeout", &Method::POST) => {
            StatusCode::NO_CONTENT.into_response()
        }
        ("/api/sandboxes/rust-created/network", &Method::PATCH) => {
            StatusCode::NO_CONTENT.into_response()
        }
        _ => (StatusCode::FORBIDDEN, "rust-credential-echo").into_response(),
    };
    observed
        .send(Call {
            target: path.to_owned(),
            method,
            headers,
            params,
            body,
        })
        .unwrap();
    reply
}

async fn fixture() -> (
    Arc<E2b>,
    mpsc::UnboundedReceiver<Call>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, calls) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/api/v2/sandboxes", get(vendor).post(vendor))
        .route("/api/sandboxes/{id}", get(vendor).delete(vendor))
        .route("/api/sandboxes/{id}/pause", post(vendor))
        .route("/api/sandboxes/{id}/connect", post(vendor))
        .route("/api/sandboxes/{id}/timeout", post(vendor))
        .route("/api/sandboxes/{id}/network", patch(vendor))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/api", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let provider = E2b::new(
        "rust-e2b-fixture",
        E2bConfig {
            base_url,
            ..E2bConfig::default()
        },
    )
    .unwrap();
    (Arc::new(provider), calls, server)
}

#[tokio::test]
async fn e2b_inventory_is_passive_and_exactly_scopes_all_cursor_pages() {
    let (provider, mut calls, server) = fixture().await;
    let registry = Registry::default();
    assert!(
        registry
            .bond_named(SANDBOX_INVENTORY, "e2b", provider)
            .is_none()
    );
    let provider = registry.require_named(SANDBOX_INVENTORY, "e2b").unwrap();
    let found = provider.describe("rust/paused").await.unwrap().unwrap();
    assert_eq!(found.status, Status::Sleeping);
    assert_eq!(found.created_at, found.started_at);
    assert_eq!(found.volume_name.as_deref(), Some("rust-volume"));
    assert_eq!(found.project_id.as_deref(), Some("rust-conformance"));
    assert!(found.ports.is_empty());
    assert_eq!(
        calls.try_recv().unwrap().target,
        "/api/sandboxes/rust%2Fpaused"
    );
    assert!(provider.describe("rust-missing").await.unwrap().is_none());
    assert_eq!(calls.try_recv().unwrap().method, Method::GET);
    let error = provider.describe("rust-denied").await.unwrap_err();
    assert_eq!(error, SandboxError::Transport(HttpError::Rejected(403)));
    assert!(!format!("{error:?}").contains("rust-credential-echo"));
    calls.try_recv().unwrap();
    let query = Query {
        project_id: Some("rust-conformance".to_owned()),
        statuses: Some(vec![Status::Running]),
        labels: BTreeMap::from([("purpose".to_owned(), "rust-conformance".to_owned())]),
    };
    let result = provider.find(&query).await.unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].id, "rust-running");
    let first = calls.try_recv().unwrap();
    assert_eq!(first.method, Method::GET);
    assert_eq!(first.headers["x-api-key"], "rust-e2b-fixture");
    assert_eq!(
        first.params["metadata"],
        "purpose=rust-conformance&projectId=rust-conformance"
    );
    assert!(!first.params.contains_key("nextToken"));
    let next = calls.try_recv().unwrap();
    assert_eq!(next.params["nextToken"], "rust-next+1");
    assert_eq!(next.params["metadata"], first.params["metadata"]);
    let query = Query {
        project_id: Some("rust-stale-cursor".to_owned()),
        ..Query::default()
    };
    assert_eq!(
        provider.find(&query).await.unwrap_err(),
        SandboxError::RepeatedPage
    );
    server.abort();
}

#[tokio::test]
async fn e2b_create_uses_an_idempotency_key_and_private_default_network() {
    let (provider, mut calls, server) = fixture().await;
    let mut options = CreateSandbox {
        project_id: "rust-conformance".to_owned(),
        template_id: Some("rust-template".to_owned()),
        env: BTreeMap::from([(
            "TEST_VALUE".to_owned(),
            SecretValue::new("rust-private-value"),
        )]),
        labels: BTreeMap::from([("projectId".to_owned(), "rust-overridden".to_owned())]),
        volume_name: Some("rust-volume".to_owned()),
        ..CreateSandbox::default()
    };
    assert_eq!(
        provider.create(&options, "rust-retry-1").await.unwrap_err(),
        SandboxError::MissingVolumeMount
    );
    assert!(calls.try_recv().is_err());
    options.volume_mount_path = Some("/workspace/project".to_owned());
    let created = provider.create(&options, "rust-retry-1").await.unwrap();
    assert!(!format!("{created:?}").contains("rust-guest-secret"));
    assert!(!format!("{options:?}").contains("rust-private-value"));
    assert_eq!(created.id, "rust-created");
    let call = calls.try_recv().unwrap();
    assert_eq!(call.headers["idempotency-key"], "rust-retry-1");
    assert_eq!(
        call.body,
        json!({
            "templateID":"rust-template","timeout":3600,"metadata":{"projectId":"rust-conformance"},
            "envVars":{"TEST_VALUE":"rust-private-value"},"allow_internet_access":false,
            "network":{"allowPublicTraffic":false},"autoPause":true,"autoPauseMemory":true,
            "autoResume":{"enabled":false},"volumeMounts":[{"name":"rust-volume","path":"/workspace/project"}]
        })
    );
    provider.destroy(&created.id).await.unwrap();
    assert_eq!(calls.try_recv().unwrap().method, Method::DELETE);
    provider.destroy("rust-missing").await.unwrap();
    server.abort();
}

#[tokio::test]
#[ignore = "requires an explicitly configured E2B sandbox account"]
async fn e2b_live_creates_describes_lists_and_removes_an_isolated_sandbox() {
    let key = std::env::var("E2B_API_KEY").expect("E2B sandbox credential must be configured");
    let provider = E2b::new(
        &key,
        E2bConfig {
            lifetime_seconds: 90,
            ..E2bConfig::default()
        },
    )
    .unwrap();
    let project = format!("rust-{}", Uuid::new_v4().simple());
    let query = Query {
        project_id: Some(project.clone()),
        ..Query::default()
    };
    assert!(provider.find(&query).await.unwrap().is_empty());
    let created = provider
        .create(
            &CreateSandbox {
                project_id: project.clone(),
                discard_at_timeout: true,
                ..CreateSandbox::default()
            },
            &project,
        )
        .await
        .unwrap();
    let described = provider.describe(&created.id).await;
    let mut listed = provider.find(&query).await;
    for _ in 0..10 {
        if listed.as_ref().is_err()
            || listed
                .as_ref()
                .is_ok_and(|rows| rows.iter().any(|row| row.id == created.id))
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        listed = provider.find(&query).await;
    }
    let deleted = provider.destroy(&created.id).await;
    if deleted.is_err() {
        provider.destroy(&created.id).await.unwrap();
    }
    let absent = provider.describe(&created.id).await;
    let description = described.unwrap().unwrap();
    assert_eq!(description.project_id.as_deref(), Some(project.as_str()));
    assert_eq!(description.status, Status::Running);
    assert!(listed.unwrap().iter().any(|row| row.id == created.id));
    assert!(absent.unwrap().is_none());
}

#[tokio::test]
async fn e2b_control_plane_pause_connect_timeout_network_and_egress_verdicts_match_contract() {
    let (provider, mut calls, server) = fixture().await;

    assert!(!HOSTING_CAPABILITIES.can_host_production());
    const {
        assert!(!HOSTING_CAPABILITIES.long_lived);
        assert!(!HOSTING_CAPABILITIES.routable);
    }
    assert_eq!(
        provider.preview_url("sbx-1", None, None),
        "https://5173-sbx-1.e2b.app"
    );
    assert_eq!(
        provider.preview_url("sbx-1", Some(3000), Some("custom.dev")),
        "https://3000-sbx-1.custom.dev"
    );

    // Pause: 204 -> true, 409 already paused -> false, 404 -> NotFound
    assert!(provider.pause("rust-created").await.unwrap());
    assert_eq!(
        calls.try_recv().unwrap().target,
        "/api/sandboxes/rust-created/pause"
    );
    assert!(!provider.pause("rust-already-paused").await.unwrap());
    calls.try_recv().unwrap();
    assert_eq!(
        provider.pause("rust-missing").await.unwrap_err(),
        SandboxError::NotFound
    );
    calls.try_recv().unwrap();

    // Connect with and without deadline reset
    let resumed = provider.connect("rust-created", Some(1800)).await.unwrap();
    assert_eq!(resumed.id, "rust-created");
    let call = calls.try_recv().unwrap();
    assert_eq!(call.target, "/api/sandboxes/rust-created/connect");
    assert_eq!(call.body, json!({ "timeout": 1800 }));

    provider.connect("rust-created", None).await.unwrap();
    let sweep = calls.try_recv().unwrap();
    assert_eq!(sweep.body, Value::Null);
    assert_eq!(
        provider.connect("rust-missing", None).await.unwrap_err(),
        SandboxError::NotFound
    );
    calls.try_recv().unwrap();

    // Timeout extension
    provider.set_timeout("rust-created", 900).await.unwrap();
    let timeout_call = calls.try_recv().unwrap();
    assert_eq!(timeout_call.target, "/api/sandboxes/rust-created/timeout");
    assert_eq!(timeout_call.body, json!({ "timeout": 900 }));

    // Network policy: empty non-open is a no-op, allow_out enforces deny-by-default, open denies non-public CIDRs
    provider
        .update_network("rust-created", &[], false)
        .await
        .unwrap();
    assert!(calls.try_recv().is_err());

    provider
        .update_network(
            "rust-created",
            &["github.com".into(), "*.npmjs.org".into()],
            false,
        )
        .await
        .unwrap();
    let net_deny = calls.try_recv().unwrap();
    assert_eq!(net_deny.method, Method::PATCH);
    assert_eq!(
        net_deny.body,
        json!({ "allowOut": ["github.com", "*.npmjs.org"], "denyOut": ["0.0.0.0/0"] })
    );

    provider
        .update_network("rust-created", &["ignored.example".into()], true)
        .await
        .unwrap();
    let net_open = calls.try_recv().unwrap();
    assert_eq!(net_open.body, json!({ "denyOut": NON_PUBLIC_IPV4_CIDRS }));

    // Egress verdict classification
    let filtered = classify_egress_probe(&EgressProbeCodes {
        allowed: "200".into(),
        denied_host: "000".into(),
        denied_ip: "000".into(),
    });
    assert_eq!(filtered.state, EgressFilterState::Filtered);

    let open = classify_egress_probe(&EgressProbeCodes {
        allowed: "200".into(),
        denied_host: "200".into(),
        denied_ip: "000".into(),
    });
    assert_eq!(open.state, EgressFilterState::Open);

    let open_ip = classify_egress_probe(&EgressProbeCodes {
        allowed: "200".into(),
        denied_host: "000".into(),
        denied_ip: "301".into(),
    });
    assert_eq!(open_ip.state, EgressFilterState::Open);

    let no_net = classify_egress_probe(&EgressProbeCodes {
        allowed: "000".into(),
        denied_host: "000".into(),
        denied_ip: "000".into(),
    });
    assert_eq!(no_net.state, EgressFilterState::Inconclusive);

    server.abort();
}
