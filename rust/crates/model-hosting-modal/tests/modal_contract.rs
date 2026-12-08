use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    model_hosting::{Currency, EndpointSpec, Error, ExpectedLoad, Provider},
    secrets::SecretValue,
};
use molecule_api_model_hosting_modal::{Cli, Config, Credentials, Modal, Runner, estimate};
use serde_json::json;

#[derive(Default)]
struct Stub(Mutex<Vec<Vec<String>>>);

#[async_trait]
impl Runner for Stub {
    async fn run(&self, args: &[&str]) -> Result<Vec<u8>, Error> {
        self.0
            .lock()
            .unwrap()
            .push(args.iter().map(|value| (*value).into()).collect());
        match args {
            ["app","list","--json"] => Ok(serde_json::to_vec(&json!([
                {"description":"rust-modal-fixture","state":"deployed","created_at":"2026-12-08T00:00:00Z"},
                {"description":"rust-stopped","state":"stopped"},
                {"Description":"separate-app","State":"deployed"},
            ])).unwrap()),
            ["app","stop","rust-modal-fixture"] => Ok(Vec::new()),
            _=>Err(Error::Unavailable),
        }
    }
}

fn credentials() -> Credentials {
    Credentials {
        id: SecretValue::new("rust-id-fixture"),
        secret: SecretValue::new("rust-secret-fixture"),
    }
}

#[tokio::test]
async fn modal_lists_deployed_apps_and_only_stops_within_the_configured_prefix() {
    let stub = Arc::new(Stub::default());
    let modal = Modal::new(
        stub.clone(),
        Config {
            workspace: "rust-workspace".into(),
            environment_suffix: Some("rust-stage".into()),
            stop_prefix: Some("rust-modal-".into()),
            proxy: Some(credentials()),
        },
    )
    .unwrap();
    let endpoints = modal.list().await.unwrap();
    assert_eq!(endpoints.len(), 2);
    assert_eq!(
        endpoints[0].url,
        "https://rust-workspace-rust-stage--rust-modal-fixture.modal.run"
    );
    assert_eq!(
        endpoints[0].created_at.as_deref(),
        Some("2026-12-08T00:00:00Z")
    );
    assert!(modal.capabilities().scale_to_zero);
    assert!(modal.get("rust-stopped").await.unwrap().is_none());
    let headers = modal
        .auth_headers("rust-modal-fixture")
        .await
        .unwrap()
        .into_headers();
    assert!(headers["modal-key"].is_sensitive() && headers["modal-secret"].is_sensitive());
    assert_eq!(modal.remove("separate-app").await, Err(Error::InvalidName));
    modal.remove("rust-modal-fixture").await.unwrap();
    let requests = stub.0.lock().unwrap();
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[3], ["app", "stop", "rust-modal-fixture"]);
}

#[test]
fn modal_prices_the_documented_gpu_cpu_memory_and_region_contract() {
    let mut spec: EndpointSpec = serde_json::from_value(json!({
        "name":"rust-model","image":"rust-fixture:stable","port":8000,"healthPath":"/health",
        "accelerator":{"kind":"cpu"},"region":"us","access":"public",
        "scaling":{"minInstances":1,"maxInstances":1,"idleTimeoutSeconds":60},
    }))
    .unwrap();
    let load = ExpectedLoad {
        requests_per_day: 1000,
        busy_ms_per_request: 300,
    };
    let cpu = estimate(&spec, load).unwrap();
    assert_eq!(cpu.currency, Currency::Usd);
    assert_eq!(cpu.monthly, 78.10);
    assert_eq!(cpu.basis.len(), 3);
    spec.accelerator =
        serde_json::from_value(json!({"kind":"gpu","minVramGb":24,"model":"L4"})).unwrap();
    spec.scaling.min_instances = 0;
    let gpu = estimate(&spec, load).unwrap();
    assert_eq!(gpu.basis[0].item, "GPU L4");
    assert_eq!(gpu.monthly, 2.3);
    spec.accelerator =
        serde_json::from_value(json!({"kind":"gpu","minVramGb":80,"model":"H100"})).unwrap();
    assert_eq!(estimate(&spec, load), Err(Error::UnsupportedAccelerator));
}

#[cfg(unix)]
#[tokio::test]
async fn modal_cli_runs_the_documented_application_listing_arguments_without_a_shell() {
    let cli = Cli::new(
        PathBuf::from("/bin/echo"),
        Duration::from_secs(2),
        credentials(),
        None,
    )
    .unwrap();
    assert_eq!(
        cli.run(&["app", "list", "--json"]).await.unwrap(),
        b"app list --json\n"
    );
}
