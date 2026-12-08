#![cfg(unix)]

use std::{collections::BTreeMap, path::PathBuf, process::Command};

use molecule_api::code_sandbox::{Query, SandboxError, SandboxInventory, Status};
use molecule_api_model_hosting_docker::sandbox_inventory::{Config, DockerSandboxInventory};
use uuid::Uuid;

#[tokio::test]
async fn docker_sandbox_inventory_rejects_noncanonical_container_identifiers() {
    let inventory = DockerSandboxInventory::new(Config::default()).unwrap();
    assert_eq!(
        inventory.describe("../container").await,
        Err(SandboxError::InvalidConfiguration)
    );
    assert_eq!(
        inventory.describe("").await,
        Err(SandboxError::InvalidConfiguration)
    );
}

struct Fixture {
    docker: PathBuf,
    socket: String,
    id: String,
}

impl Fixture {
    fn run(&self, arguments: &[&str]) -> bool {
        Command::new(&self.docker)
            .env_clear()
            .args(["--host", &self.socket])
            .args(arguments)
            .output()
            .is_ok_and(|output| output.status.success())
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.run(&["rm", "--force", &self.id]);
    }
}

#[tokio::test]
#[ignore = "requires an isolated Docker socket and pinned Mailpit fixture image"]
async fn docker_sandbox_inventory_reads_real_managed_container_without_mutation() {
    let docker = PathBuf::from(std::env::var_os("MOLECULE_TEST_DOCKER").unwrap());
    let socket = std::env::var_os("MOLECULE_TEST_DOCKER_SOCKET")
        .map_or_else(|| PathBuf::from("/var/run/docker.sock"), PathBuf::from);
    let address = format!("unix://{}", socket.display());
    let namespace = format!("rust-sandbox-{}", Uuid::new_v4().simple());
    let label = format!("{namespace}.managed=true");
    let project_label = format!("{namespace}.projectId={namespace}");
    let result = Command::new(&docker)
        .env_clear()
        .args([
            "--host",
            &address,
            "create",
            "--pull=never",
            "--network",
            "none",
            "--name",
            &namespace,
            "--label",
            &label,
            "--label",
            &project_label,
            "--label",
            "rust-inventory-fixture=present",
            "axllent/mailpit:v1.24.0",
        ])
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "isolated Docker fixture creation failed"
    );
    let id = String::from_utf8(result.stdout).unwrap().trim().to_owned();
    let fixture = Fixture {
        docker,
        socket: address,
        id,
    };
    let inventory = DockerSandboxInventory::new(Config {
        socket: socket.clone(),
        label_prefix: namespace.clone(),
        ..Config::default()
    })
    .unwrap();

    let stopped = inventory.describe(&fixture.id).await.unwrap().unwrap();
    assert_eq!(stopped.status, Status::Stopped);
    assert!(stopped.started_at.is_none() && stopped.created_at.is_some());
    assert_eq!(stopped.project_id.as_deref(), Some(namespace.as_str()));
    assert_eq!(
        stopped.template_ref.as_deref(),
        Some("axllent/mailpit:v1.24.0")
    );
    assert!(fixture.run(&["start", &fixture.id]));
    let result = inventory
        .find(&Query {
            labels: BTreeMap::from([("rust-inventory-fixture".into(), "present".into())]),
            statuses: Some(vec![Status::Running]),
            project_id: Some(namespace),
        })
        .await
        .unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].id, fixture.id);
    assert!(result[0].started_at.is_some());
    let separate = DockerSandboxInventory::new(Config {
        socket,
        ..Config::default()
    })
    .unwrap();
    assert!(separate.describe(&fixture.id).await.unwrap().is_none());
}
