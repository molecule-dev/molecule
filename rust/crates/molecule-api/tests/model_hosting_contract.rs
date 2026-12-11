use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use async_trait::async_trait;
use http::{HeaderValue, header};
use molecule_api::{
    bond::Registry,
    model_hosting::{
        self, Accelerator, AuthHeaders, Capabilities, DeployOptions, Endpoint, EndpointSpec,
        EndpointStatus, Error, MODEL_HOSTING, Provider, Scaling,
    },
};
use serde_json::json;

#[test]
fn model_hosting_checks_names_scaling_hardware_and_private_endpoint_access() {
    let provider = fixture("cpu-provider", false);
    let mut spec = specification();
    assert_eq!(
        model_hosting::assert_deployable(&spec, provider.capabilities()),
        Err(Error::MissingEndpointAuth)
    );
    spec.server_enforces_auth = true;
    assert!(model_hosting::assert_deployable(&spec, provider.capabilities()).is_ok());
    let json = serde_json::to_value(&spec).unwrap();
    assert_eq!(json["access"], "private");
    assert_eq!(json["healthPath"], "/health");
    assert_eq!(json["scaling"]["idleTimeoutSeconds"], 30);
    assert_eq!(json["accelerator"], json!({"kind":"cpu"}));
    let gpu: Accelerator =
        serde_json::from_value(json!({"kind":"gpu","minVramGb":16,"model":"rust-gpu"})).unwrap();
    assert_eq!(
        serde_json::to_value(&gpu).unwrap(),
        json!({"kind":"gpu","minVramGb":16,"model":"rust-gpu"})
    );
    assert!(!format!("{spec:?}").contains("rust-confidential-fixture"));
    let mut invalid = spec.clone();
    invalid.name = "Rust-ENDPOINT".into();
    assert_eq!(
        model_hosting::assert_deployable(&invalid, provider.capabilities()),
        Err(Error::InvalidName)
    );
    let mut invalid = spec.clone();
    invalid.health_path = "//rust-unrelated.test".into();
    assert_eq!(
        model_hosting::assert_deployable(&invalid, provider.capabilities()),
        Err(Error::InvalidHealthPath)
    );
    let mut invalid = spec.clone();
    invalid.scaling.min_instances = 0;
    assert_eq!(
        model_hosting::assert_deployable(&invalid, provider.capabilities()),
        Err(Error::InvalidScaling)
    );
    invalid.scaling = spec.scaling;
    invalid.accelerator = gpu;
    assert_eq!(
        model_hosting::assert_deployable(&invalid, provider.capabilities()),
        Err(Error::UnsupportedAccelerator)
    );
    invalid.accelerator = Accelerator::Cpu;
    invalid
        .secret_env
        .insert("INVALID=NAME".into(), "fixture".into());
    assert_eq!(
        model_hosting::assert_deployable(&invalid, provider.capabilities()),
        Err(Error::InvalidEnvironment)
    );
}

#[tokio::test]
async fn model_hosting_registry_keeps_named_providers_and_validates_before_deployment() {
    let registry = Registry::default();
    assert_eq!(
        model_hosting::provider(&registry, None).err().unwrap(),
        Error::MissingProvider
    );
    let first = Arc::new(fixture("rust-first", false));
    let second = Arc::new(fixture("rust-second", true));
    registry.bond_named(MODEL_HOSTING, "rust-first", first.clone());
    assert_eq!(
        model_hosting::provider(&registry, None).unwrap().name(),
        "rust-first"
    );
    registry.bond_named(MODEL_HOSTING, "rust-second", second.clone());
    assert_eq!(
        model_hosting::provider(&registry, None).err().unwrap(),
        Error::MissingProvider
    );
    model_hosting::bond_named(&registry, "rust-first", first.clone());
    model_hosting::bond_named(&registry, "rust-second", second.clone());
    let spec = specification();
    assert_eq!(
        model_hosting::deploy(&registry, None, &spec, DeployOptions::default())
            .await
            .err(),
        Some(Error::MissingEndpointAuth)
    );
    assert_eq!(first.deployed.load(Ordering::SeqCst), 0);
    let result = model_hosting::deploy(
        &registry,
        Some("rust-second"),
        &spec,
        DeployOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(result.status, EndpointStatus::Ready);
    assert_eq!(result.provider, "rust-second");
    assert_eq!(second.deployed.load(Ordering::SeqCst), 1);
    assert!(format!("{result:?}").contains("rust-model-id"));
    assert_eq!(result, result.clone());
    assert!(
        second
            .auth_headers(&result.id)
            .await
            .unwrap()
            .into_headers()[header::AUTHORIZATION]
            .is_sensitive()
    );
}

#[test]
fn model_hosting_supports_fractional_cpu_and_deploy_log_callbacks() {
    let mut spec: EndpointSpec = serde_json::from_value(json!({
        "name": "fractional-cpu",
        "image": "ghcr.io/example/model:1",
        "port": 8080,
        "healthPath": "/health",
        "accelerator": {"kind": "cpu"},
        "region": "eu",
        "cpu": 0.5,
        "scaling": {"minInstances": 1, "maxInstances": 2, "idleTimeoutSeconds": 30},
        "serverEnforcesAuth": true
    }))
    .unwrap();
    assert_eq!(spec.cpu, Some(0.5));
    assert_eq!(spec.cpu_cores(), Some(0.5));

    // Non-positive CPU fails serde deserialization and assert_deployable
    assert!(
        serde_json::from_value::<EndpointSpec>(json!({
            "name": "bad-cpu",
            "image": "ghcr.io/example/model:1",
            "port": 8080,
            "healthPath": "/health",
            "accelerator": {"kind": "cpu"},
            "region": "eu",
            "cpu": 0.0,
            "scaling": {"minInstances": 1, "maxInstances": 2, "idleTimeoutSeconds": 30},
            "serverEnforcesAuth": true
        }))
        .is_err()
    );
    spec.cpu = Some(-1.0);
    assert_eq!(spec.cpu_cores(), None);

    let logged = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let sink = Arc::clone(&logged);
    let options = DeployOptions {
        log: Some(Arc::new(move |line: &str| {
            sink.lock().unwrap().push(line.to_owned());
        })),
        ..DeployOptions::default()
    };
    options.emit_log("pulling image");
    options.emit_log("endpoint ready");
    assert_eq!(
        *logged.lock().unwrap(),
        vec!["pulling image", "endpoint ready"]
    );
}

fn specification() -> EndpointSpec {
    serde_json::from_value(json!({
        "name":"rust-model", "image":"ghcr.io/example/rust-model:latest", "port":8080,
        "healthPath":"/health", "accelerator":{"kind":"cpu"}, "region":"eu",
        "scaling":{"minInstances":1,"maxInstances":2,"idleTimeoutSeconds":30},
        "secretEnv":{"AUTH_VALUE":"rust-confidential-fixture"},
    }))
    .unwrap()
}

struct Fixture {
    name: &'static str,
    capabilities: Capabilities,
    deployed: AtomicUsize,
}

fn fixture(name: &'static str, auth: bool) -> Fixture {
    Fixture {
        name,
        capabilities: Capabilities {
            accelerators: vec!["cpu".into()],
            regions: vec!["eu".into()],
            scale_to_zero: false,
            idle_timeout_range: (1, 60),
            platform_auth: auth,
            cold_start_hint: None,
        },
        deployed: AtomicUsize::new(0),
    }
}

#[async_trait]
impl Provider for Fixture {
    fn name(&self) -> &str {
        self.name
    }
    fn capabilities(&self) -> &Capabilities {
        &self.capabilities
    }
    async fn deploy(&self, spec: &EndpointSpec, _: DeployOptions) -> Result<Endpoint, Error> {
        self.deployed.fetch_add(1, Ordering::SeqCst);
        Ok(Endpoint {
            id: "rust-model-id".into(),
            name: spec.name.clone(),
            provider: self.name.into(),
            url: "https://model.fixture.test".into(),
            status: EndpointStatus::Ready,
            region: spec.region.clone(),
            accelerator: spec.accelerator.clone(),
            scaling: spec.scaling,
            created_at: None,
            error: None,
        })
    }
    async fn get(&self, _: &str) -> Result<Option<Endpoint>, Error> {
        Ok(None)
    }
    async fn list(&self) -> Result<Vec<Endpoint>, Error> {
        Ok(Vec::new())
    }
    async fn scale(&self, _: &str, _: Scaling) -> Result<Endpoint, Error> {
        Err(Error::Unavailable)
    }
    async fn remove(&self, _: &str) -> Result<(), Error> {
        Ok(())
    }
    async fn auth_headers(&self, _: &str) -> Result<AuthHeaders, Error> {
        let mut headers = AuthHeaders::default();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer rust-fixture"),
        );
        Ok(headers)
    }
}
