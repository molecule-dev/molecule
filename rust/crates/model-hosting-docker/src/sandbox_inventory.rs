//! Passive inventory of managed sandbox containers on a local Docker daemon.

use std::{
    collections::BTreeMap, collections::HashSet, net::IpAddr, path::PathBuf, time::Duration,
};

use async_trait::async_trait;
use http::Method;
use molecule_api::{
    code_sandbox::{
        Descriptor, ListVolumesOptions, Port, Query, SandboxError, SandboxInventory,
        SandboxResourcesPatch, Status, VolumeInfo,
    },
    http::HttpError,
    model_hosting::Error,
};
use serde::Deserialize;

use crate::engine::Engine;

pub struct Config {
    pub socket: PathBuf,
    pub api_version: String,
    pub label_prefix: String,
    pub advertised_host: IpAddr,
    pub timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            socket: "/var/run/docker.sock".into(),
            api_version: "v1.47".into(),
            label_prefix: "molecule-sandbox".into(),
            advertised_host: std::net::Ipv4Addr::LOCALHOST.into(),
            timeout: Duration::from_secs(10),
        }
    }
}

pub struct DockerSandboxInventory {
    docker: Engine,
    owned: String,
    project_label: String,
    volume_label: String,
    advertised_host: IpAddr,
}

impl DockerSandboxInventory {
    pub fn new(config: Config) -> Result<Self, SandboxError> {
        if config.label_prefix.is_empty()
            || config.label_prefix.len() > 128
            || !config
                .label_prefix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        let docker = Engine::new(&config.socket, config.api_version, config.timeout)
            .map_err(|_| SandboxError::InvalidConfiguration)?;
        Ok(Self {
            docker,
            owned: format!("{}.managed", config.label_prefix),
            project_label: format!("{}.projectId", config.label_prefix),
            volume_label: format!("{}.volumeName", config.label_prefix),
            advertised_host: config.advertised_host,
        })
    }

    fn describe_record(&self, info: Inspection) -> Option<Descriptor> {
        let labels = info.config.labels.unwrap_or_default();
        if labels.get(&self.owned).is_none_or(|label| label != "true") {
            return None;
        }
        let mut ports = Vec::new();
        for (spec, bindings) in info.network_settings.ports.unwrap_or_default() {
            let Some((port, _protocol)) = spec.split_once('/') else {
                continue;
            };
            let Ok(sandbox_port) = port.parse::<u16>() else {
                continue;
            };
            for binding in bindings.into_iter().flatten() {
                let Ok(port) = binding.host_port.parse::<u16>() else {
                    continue;
                };
                if port == 0 || sandbox_port == 0 {
                    continue;
                }
                let host = match binding.host_ip.parse::<IpAddr>() {
                    Ok(host) if !host.is_unspecified() => host,
                    _ => self.advertised_host,
                };
                ports.push(Port {
                    sandbox_port,
                    host: host.to_string(),
                    port,
                });
            }
        }
        let volume_name = labels.get(&self.volume_label).cloned().or_else(|| {
            info.mounts
                .into_iter()
                .find(|mount| mount.kind == "volume")
                .and_then(|mount| mount.name)
        });
        Some(Descriptor {
            id: info.id,
            project_id: labels.get(&self.project_label).cloned(),
            status: if info.state.running {
                Status::Running
            } else {
                Status::Stopped
            },
            labels,
            created_at: info.created.and_then(|time| time.parse().ok()),
            started_at: info
                .state
                .started_at
                .filter(|time| !time.starts_with("0001-01-01T00:00:00"))
                .and_then(|time| time.parse().ok()),
            template_ref: info.config.image.or(info.image),
            volume_name,
            ports,
        })
    }

    /// Enumerate Docker named volumes with fail-safe attachment checks (if the
    /// dangling query fails, every volume is reported as attached so nothing is reclaimed).
    pub async fn list_volumes(
        &self,
        options: Option<&ListVolumesOptions>,
    ) -> Result<Vec<VolumeInfo>, SandboxError> {
        let listed: VolumeListResponse = self
            .docker
            .fetch(&["volumes"], &[])
            .await
            .map_err(transport)?
            .ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;

        let dangling_filter = serde_json::json!({ "dangling": ["true"] }).to_string();
        let unattached: Option<HashSet<String>> = self
            .docker
            .fetch::<VolumeListResponse>(&["volumes"], &[("filters", &dangling_filter)])
            .await
            .ok()
            .flatten()
            .map(|resp| {
                resp.volumes
                    .unwrap_or_default()
                    .into_iter()
                    .map(|volume| volume.name)
                    .collect()
            });

        let mut out = Vec::new();
        for volume in listed.volumes.unwrap_or_default() {
            if let Some(prefix) = options.and_then(|opts| opts.name_prefix.as_deref())
                && !volume.name.starts_with(prefix)
            {
                continue;
            }
            let attached = match &unattached {
                None => true,
                Some(unattached_names) => !unattached_names.contains(&volume.name),
            };
            if let Some(want_attached) = options.and_then(|opts| opts.attached)
                && attached != want_attached
            {
                continue;
            }
            let size_bytes = volume
                .usage_data
                .and_then(|usage| usage.size)
                .filter(|&size| size >= 0)
                .map(|size| size as u64);
            out.push(VolumeInfo {
                name: volume.name,
                attached,
                created_at: volume.created_at.and_then(|ts| ts.parse().ok()),
                size_bytes,
            });
        }
        Ok(out)
    }

    /// Update live CPU/memory/PIDs ceilings for a container; refuses `disk_mb` as unsupported
    /// and always pairs `Memory` with `MemorySwap = 2 * Memory`.
    pub async fn update_resources(
        &self,
        container_id: &str,
        resources: &SandboxResourcesPatch,
    ) -> Result<(), SandboxError> {
        validate_container_id(container_id)?;
        if resources.disk_mb.is_some() {
            return Err(SandboxError::Unsupported);
        }
        let mut update = serde_json::Map::new();
        if let Some(cpu) = resources.cpu {
            if !cpu.is_finite() || cpu <= 0.0 {
                return Err(SandboxError::InvalidConfiguration);
            }
            update.insert(
                "NanoCPUs".to_owned(),
                serde_json::json!((cpu * 1e9).round() as u64),
            );
        }
        if let Some(memory_mb) = resources.memory_mb {
            let memory_bytes = memory_mb.saturating_mul(1024 * 1024);
            update.insert("Memory".to_owned(), serde_json::json!(memory_bytes));
            update.insert(
                "MemorySwap".to_owned(),
                serde_json::json!(memory_bytes.saturating_mul(2)),
            );
        }
        if let Some(pids_limit) = resources.pids_limit {
            update.insert("PidsLimit".to_owned(), serde_json::json!(pids_limit));
        }
        if update.is_empty() {
            return Ok(());
        }
        self.docker
            .mutate(
                Method::POST,
                &["containers", container_id, "update"],
                &[],
                Some(&serde_json::Value::Object(update)),
            )
            .await
            .map_err(transport)
    }
}

fn validate_container_id(id: &str) -> Result<(), SandboxError> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_alphanumeric())
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return Err(SandboxError::InvalidConfiguration);
    }
    Ok(())
}

#[async_trait]
impl SandboxInventory for DockerSandboxInventory {
    fn name(&self) -> &'static str {
        "docker"
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        validate_container_id(id)?;
        let record: Option<Inspection> = self
            .docker
            .fetch(&["containers", id, "json"], &[])
            .await
            .map_err(transport)?;
        Ok(record.and_then(|info| self.describe_record(info)))
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        let mut labels = vec![format!("{}=true", self.owned)];
        labels.extend(
            query
                .labels
                .iter()
                .map(|(name, value)| format!("{name}={value}")),
        );
        if let Some(project) = &query.project_id {
            labels.push(format!("{}={project}", self.project_label));
        }
        let filters = serde_json::json!({"label": labels}).to_string();
        let listings: Option<Vec<Listing>> = self
            .docker
            .fetch(
                &["containers", "json"],
                &[("all", "true"), ("filters", &filters)],
            )
            .await
            .map_err(transport)?;
        let listings = listings.ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
        let mut result = Vec::new();
        for listing in listings {
            if let Some(descriptor) = self
                .describe(&listing.id)
                .await?
                .filter(|item| query.matches(item))
            {
                result.push(descriptor);
            }
        }
        Ok(result)
    }
}

fn transport(error: Error) -> SandboxError {
    SandboxError::Transport(match error {
        Error::TimedOut => HttpError::TimedOut,
        Error::Rejected(status) => HttpError::Rejected(status),
        Error::InvalidProviderResponse => HttpError::InvalidResponse,
        _ => HttpError::Unavailable,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Listing {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Inspection {
    id: String,
    created: Option<String>,
    image: Option<String>,
    #[serde(default)]
    config: ContainerConfig,
    #[serde(default)]
    state: ContainerState,
    #[serde(default)]
    mounts: Vec<Mount>,
    #[serde(default)]
    network_settings: Network,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ContainerConfig {
    labels: Option<BTreeMap<String, String>>,
    image: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ContainerState {
    #[serde(default)]
    running: bool,
    started_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Mount {
    #[serde(rename = "Type")]
    kind: String,
    name: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Network {
    ports: Option<BTreeMap<String, Option<Vec<Binding>>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Binding {
    #[serde(default)]
    host_ip: String,
    #[serde(default)]
    host_port: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct VolumeListResponse {
    volumes: Option<Vec<DockerVolume>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct DockerVolume {
    name: String,
    created_at: Option<String>,
    usage_data: Option<VolumeUsageData>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct VolumeUsageData {
    size: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docker_sandbox_inventory_normalizes_ports_owned_labels_and_never_started() {
        let inventory = DockerSandboxInventory::new(Config::default()).unwrap();
        let report = serde_json::from_value(serde_json::json!({
            "Id":"rust-sandbox-01",
            "Created":"2026-12-08T13:10:10.123456Z",
            "Image":"sha256:rust-fixture",
            "Config":{
                "Labels":{"molecule-sandbox.managed":"true","molecule-sandbox.projectId":"rust-fixture"},
                "Image":"rust-fixture:stable"
            },
            "State":{"Running":false,"StartedAt":"0001-01-01T00:00:00Z"},
            "Mounts":[{"Type":"bind", "Name":"wrong"}, {"Type":"volume", "Name":"rust-fs"}],
            "NetworkSettings":{"Ports":{"8080/tcp":[{"HostIp":"::","HostPort":"40001"}],"9999/tcp":null}}
        })).unwrap();
        let sandbox = inventory.describe_record(report).unwrap();
        assert_eq!(sandbox.project_id.as_deref(), Some("rust-fixture"));
        assert_eq!(sandbox.volume_name.as_deref(), Some("rust-fs"));
        assert_eq!(sandbox.template_ref.as_deref(), Some("rust-fixture:stable"));
        assert_eq!(
            sandbox.ports,
            [Port {
                sandbox_port: 8080,
                host: "127.0.0.1".into(),
                port: 40001
            }]
        );
        assert_eq!(sandbox.status, Status::Stopped);
        assert!(sandbox.started_at.is_none() && sandbox.created_at.is_some());
        let unmanaged = serde_json::from_value(serde_json::json!({"Id":"rust-unmanaged"})).unwrap();
        assert!(inventory.describe_record(unmanaged).is_none());
    }
}
