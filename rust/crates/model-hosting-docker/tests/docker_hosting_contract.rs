#![cfg(unix)]

use std::{num::NonZeroU32, path::Path, sync::Arc, time::Duration};

use molecule_api::model_hosting::{
    DeployOptions, EndpointSpec, EndpointStatus, Error, Provider, Scaling,
};
use molecule_api_model_hosting_docker::{Config, Docker, PullPolicy, split_image};
use serde_json::{Value, json};
use uuid::Uuid;

const IMAGE: &str = "axllent/mailpit:v1.24.0";

#[test]
fn docker_model_hosting_parses_registry_ports_tags_and_digests() {
    assert_eq!(
        split_image("registry.example.test:5000/rust-model:v1"),
        ("registry.example.test:5000/rust-model", Some("v1"))
    );
    assert_eq!(
        split_image("registry.example.test:5000/rust-model"),
        ("registry.example.test:5000/rust-model", Some("latest"))
    );
    let digest = "registry.example.test:5000/rust-model@sha256:sample";
    assert_eq!(split_image(digest), (digest, None));
}

#[tokio::test]
#[ignore = "requires the isolated Docker socket and the preloaded mailpit fixture image"]
async fn docker_model_hosting_live_deploys_scales_rolls_back_and_removes_scoped_container() {
    let run = format!("rust-model-{}", Uuid::new_v4().simple());
    let id = format!("molecule-model-{run}");
    let scope = format!("rust-{}", Uuid::new_v4().simple());
    let provider = Arc::new(make(&scope));
    let outcome = tokio::spawn({
        let provider = provider.clone();
        let id = id.clone();
        let run = run.clone();
        let scope = scope.clone();
        async move { exercise(provider, &id, &run, &scope).await }
    })
    .await;
    provider.remove(&id).await.unwrap();
    assert!(provider.get(&id).await.unwrap().is_none());
    assert!(provider.list().await.unwrap().is_empty());
    let native = outcome.expect("isolated Docker model hosting contract passed");
    if let Some(module) = std::env::var_os("MOLECULE_TEST_DOCKER_HOSTING_JS_MODULE") {
        let result = tokio::time::timeout(
            Duration::from_secs(60),
            tokio::process::Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .kill_on_drop(true)
                .arg(
                    Path::new(env!("CARGO_MANIFEST_DIR"))
                        .join("tests/docker-hosting-reference.mjs"),
                )
                .arg(module)
                .arg(docker_socket())
                .arg(format!("{run}-node"))
                .arg(IMAGE)
                .output(),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(result.status.success(), "published Docker fixture failed");
        assert_eq!(
            native,
            serde_json::from_slice::<Value>(&result.stdout).unwrap()
        );
    }
}

fn docker_socket() -> std::path::PathBuf {
    std::env::var_os("MOLECULE_TEST_DOCKER_SOCKET")
        .map_or_else(|| "/var/run/docker.sock".into(), Into::into)
}

fn make(scope: &str) -> Docker {
    Docker::new(Config {
        scope: scope.to_owned(),
        pull: PullPolicy::IfMissing,
        health_interval: Duration::from_millis(50),
        timeout: Duration::from_secs(10),
        socket: docker_socket(),
        ..Config::default()
    })
    .unwrap()
}

async fn exercise(provider: Arc<Docker>, id: &str, name: &str, scope: &str) -> Value {
    let mut spec: EndpointSpec = serde_json::from_value(json!({
        "name":name,"image":IMAGE,"port":8025,"healthPath":"/livez","accelerator":{"kind":"cpu"},
        "access":"public","region":"local","scaling":{"minInstances":1,"maxInstances":1,"idleTimeoutSeconds":0},
    })).unwrap();
    let options = DeployOptions {
        timeout: Some(Duration::from_secs(15)),
        ..DeployOptions::default()
    };
    let first = provider.deploy(&spec, options.clone()).await.unwrap();
    assert_eq!(first.id, id);
    assert_eq!(first.status, EndpointStatus::Ready);
    assert!(first.url.starts_with("http://127.0.0.1:"));
    assert_eq!(provider.list().await.unwrap().len(), 1);
    let foreign = make(&format!("{scope}-other"));
    assert_eq!(foreign.remove(id).await, Err(Error::Rejected(403)));
    assert!(foreign.list().await.unwrap().is_empty());
    let stopped = provider.scale(id, scaling(0)).await.unwrap();
    assert_eq!(stopped.status, EndpointStatus::ScaledToZero);
    let started = provider.scale(id, scaling(1)).await.unwrap();
    assert_eq!(started.status, EndpointStatus::Ready);
    spec.health_path = "/rust-missing-health".into();
    let rejected = provider
        .deploy(
            &spec,
            DeployOptions {
                timeout: Some(Duration::from_millis(300)),
                ..DeployOptions::default()
            },
        )
        .await;
    assert_eq!(rejected.err(), Some(Error::TimedOut));
    let surviving = provider.get(id).await.unwrap().unwrap();
    assert_eq!(surviving.status, EndpointStatus::Ready);
    assert_eq!(surviving.url, started.url);
    spec.health_path = "/readyz".into();
    let replaced = provider.deploy(&spec, options).await.unwrap();
    assert_eq!(replaced.id, id);
    assert_eq!(replaced.status, EndpointStatus::Ready);
    assert_eq!(provider.list().await.unwrap().len(), 1);
    assert!(
        provider
            .auth_headers(id)
            .await
            .unwrap()
            .into_headers()
            .is_empty()
    );
    json!({
        "provider":provider.name(), "platformAuth":provider.capabilities().platform_auth,
        "scaleToZero":provider.capabilities().scale_to_zero, "accelerator":first.accelerator,
        "region":first.region, "states":[first.status, stopped.status, started.status],
        "listed":true, "authHeadersEmpty":true,
    })
}

fn scaling(min_instances: u32) -> Scaling {
    Scaling {
        min_instances,
        max_instances: NonZeroU32::MIN,
        idle_timeout_seconds: 0,
        concurrency: None,
    }
}
