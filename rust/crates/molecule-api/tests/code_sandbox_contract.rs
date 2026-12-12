use std::{collections::BTreeMap, sync::Arc};

use async_trait::async_trait;
use chrono::{TimeZone, Utc};
use molecule_api::{
    bond::{Configure, Registry},
    code_sandbox::{
        CODE_SANDBOX, CodeSandboxClient, CommitTemplateOptions, CpuKind, Descriptor, DirEntry,
        DirEntryType, EgressFilterState, EgressVerdict, ExecOptions, ExecResult,
        FileChangeCallback, FileChangeEvent, FileChangeType, HibernationOutcome, Port,
        ProductionHostingCapabilities, ProviderCapability, Query, RestartPolicy, Sandbox,
        SandboxCapability, SandboxCapacity, SandboxConfig, SandboxError, SandboxHeadroom,
        SandboxIdleAction, SandboxProvider, SandboxResources, SandboxTemplate, Status, VolumeInfo,
        get_provider, has_provider, require_provider, set_provider,
    },
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use serde_json::{from_value, json, to_value};

struct MinimalSandbox(String);

#[async_trait]
impl Sandbox for MinimalSandbox {
    fn id(&self) -> &str {
        &self.0
    }

    fn status(&self) -> Status {
        Status::Running
    }

    async fn start(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn stop(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn sleep(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn wake(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn exec(
        &self,
        _command: &str,
        _opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError> {
        Ok(ExecResult {
            stdout: "ok".to_owned(),
            stderr: String::new(),
            exit_code: 0,
        })
    }

    async fn read_file(&self, _path: &str) -> Result<String, SandboxError> {
        Ok(String::new())
    }

    async fn write_file(&self, _path: &str, _content: &str) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn read_dir(&self, _path: &str) -> Result<Vec<DirEntry>, SandboxError> {
        Err(SandboxError::NotFound)
    }

    async fn delete_file(&self, _path: &str) -> Result<(), SandboxError> {
        Ok(())
    }

    fn get_preview_url(&self, port: Option<u16>) -> Option<String> {
        Some(format!("http://localhost:{}", port.unwrap_or(3000)))
    }

    fn on_file_change(&self, _callback: FileChangeCallback) {}
}

struct MinimalProvider(&'static str);

#[async_trait]
impl SandboxProvider for MinimalProvider {
    fn name(&self) -> &str {
        self.0
    }

    async fn create(&self, config: SandboxConfig) -> Result<Arc<dyn Sandbox>, SandboxError> {
        Ok(Arc::new(MinimalSandbox(config.project_id)))
    }

    async fn get(&self, id: &str) -> Result<Option<Arc<dyn Sandbox>>, SandboxError> {
        Ok(Some(Arc::new(MinimalSandbox(id.to_owned()))))
    }

    async fn list(&self, _user_id: &str) -> Result<Vec<Arc<dyn Sandbox>>, SandboxError> {
        Ok(Vec::new())
    }

    async fn destroy(&self, _id: &str) -> Result<(), SandboxError> {
        Ok(())
    }
}

struct HostedProvider {
    hosting: ProductionHostingCapabilities,
}

#[async_trait]
impl SandboxProvider for HostedProvider {
    fn name(&self) -> &str {
        "production-host"
    }

    fn hosting_capabilities(&self) -> Option<ProductionHostingCapabilities> {
        Some(self.hosting)
    }

    fn default_idle_action(&self) -> Option<SandboxIdleAction> {
        Some(SandboxIdleAction::Off)
    }

    fn supports(&self, capability: ProviderCapability) -> bool {
        matches!(capability, ProviderCapability::VerifyEgress)
    }

    async fn create(&self, config: SandboxConfig) -> Result<Arc<dyn Sandbox>, SandboxError> {
        Ok(Arc::new(MinimalSandbox(config.project_id)))
    }

    async fn get(&self, _id: &str) -> Result<Option<Arc<dyn Sandbox>>, SandboxError> {
        Ok(None)
    }

    async fn list(&self, _user_id: &str) -> Result<Vec<Arc<dyn Sandbox>>, SandboxError> {
        Ok(Vec::new())
    }

    async fn destroy(&self, _id: &str) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn verify_egress(&self) -> Result<EgressVerdict, SandboxError> {
        Err(SandboxError::Timeout)
    }
}

struct Translations;

impl Translator for Translations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("translated:{key}")
    }
}

#[test]
fn code_sandbox_provider_slots_stay_isolated_and_localize_missing_errors() {
    let registry = Registry::default();
    let client = CodeSandboxClient::new(&registry);

    assert!(!has_provider(&registry, None));
    assert!(!has_provider(&registry, Some("production")));
    assert!(get_provider(&registry, None).is_none());
    assert_eq!(
        registry.validate_bonds().unwrap_err().missing,
        ["code-sandbox"]
    );

    let err = require_provider(&registry, None).err().unwrap();
    assert_eq!(
        err.to_string(),
        "Code sandbox provider not configured. Bond a code-sandbox provider first."
    );
    let named_err = require_provider(&registry, Some("production"))
        .err()
        .unwrap();
    assert_eq!(
        named_err.to_string(),
        "Code sandbox provider not configured. Bond a code-sandbox provider first. (named provider: 'production')"
    );

    // Named slot does NOT auto-promote to singleton
    client
        .set_provider(Arc::new(MinimalProvider("fly")), Some("production"))
        .unwrap();
    assert!(!client.has_provider(None));
    assert!(client.has_provider(Some("production")));
    assert_eq!(
        client.get_provider(Some("production")).unwrap().name(),
        "fly"
    );

    // Singleton does not clobber named slot, and unbonded named slot never falls back to singleton
    set_provider(&registry, Arc::new(MinimalProvider("docker")), None).unwrap();
    assert!(registry.validate_bonds().is_ok());
    assert_eq!(client.require_provider(None).unwrap().name(), "docker");
    assert_eq!(
        client.require_provider(Some("production")).unwrap().name(),
        "fly"
    );
    assert!(client.get_provider(Some("staging")).is_none());
    assert!(!client.has_provider(Some("")));

    // Replacing singleton or named slot leaves the other untouched
    set_provider(&registry, Arc::new(MinimalProvider("e2b")), None).unwrap();
    set_provider(
        &registry,
        Arc::new(MinimalProvider("sprites")),
        Some("production"),
    )
    .unwrap();
    assert_eq!(get_provider(&registry, None).unwrap().name(), "e2b");
    assert_eq!(
        get_provider(&registry, Some("production")).unwrap().name(),
        "sprites"
    );

    // Custom translator keeps slot suffix outside the translated sentence
    registry.bond(I18N, Arc::new(Translations));
    let staging_err = client.require_provider(Some("staging")).err().unwrap();
    assert_eq!(
        staging_err.to_string(),
        "translated:codeSandbox.error.noProvider (named provider: 'staging')"
    );

    // Strict mode rejects overwrite on both singleton and named slots
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(set_provider(&registry, Arc::new(MinimalProvider("blocked")), None).is_err());
    assert!(
        set_provider(
            &registry,
            Arc::new(MinimalProvider("blocked")),
            Some("production")
        )
        .is_err()
    );
    assert_eq!(CODE_SANDBOX.name(), "code-sandbox");
}

#[tokio::test]
async fn code_sandbox_distinguishes_missing_capabilities_from_operational_failures() {
    let minimal = MinimalProvider("minimal");
    assert!(minimal.hosting_capabilities().is_none());
    assert!(minimal.default_idle_action().is_none());
    assert!(!minimal.supports(ProviderCapability::VerifyEgress));
    assert_eq!(
        minimal.verify_egress().await.unwrap_err(),
        SandboxError::Unsupported
    );
    assert!(minimal.capacity().await.unwrap_err().is_unsupported());

    let sandbox = minimal
        .create(SandboxConfig {
            project_id: "proj-1".to_owned(),
            ..SandboxConfig::default()
        })
        .await
        .unwrap();
    assert!(!sandbox.supports(SandboxCapability::Hibernate));
    assert!(!sandbox.supports(SandboxCapability::ApplyNetwork));
    assert!(!sandbox.supports(SandboxCapability::KeepAlive));
    assert!(sandbox.hibernate().await.unwrap_err().is_unsupported());
    assert!(
        sandbox
            .apply_network(&["api.example.com".to_owned()])
            .await
            .unwrap_err()
            .is_unsupported()
    );
    assert!(
        sandbox
            .keep_alive(std::time::Duration::from_secs(60))
            .await
            .unwrap_err()
            .is_unsupported()
    );
    assert!(
        sandbox
            .read_file_bytes("/etc/hosts")
            .await
            .unwrap_err()
            .is_unsupported()
    );

    let partial_host = HostedProvider {
        hosting: ProductionHostingCapabilities {
            long_lived: true,
            routable: false,
        },
    };
    assert!(
        !partial_host
            .hosting_capabilities()
            .unwrap()
            .can_host_production()
    );
    assert!(partial_host.supports(ProviderCapability::VerifyEgress));
    // Supported capability failing at runtime returns operational error, not Unsupported
    assert_eq!(
        partial_host.verify_egress().await.unwrap_err(),
        SandboxError::Timeout
    );

    let full_host = HostedProvider {
        hosting: ProductionHostingCapabilities {
            long_lived: true,
            routable: true,
        },
    };
    assert!(
        full_host
            .hosting_capabilities()
            .unwrap()
            .can_host_production()
    );
    assert_eq!(
        full_host.default_idle_action(),
        Some(SandboxIdleAction::Off)
    );
}

#[test]
fn code_sandbox_query_matching_and_wire_serialization_match_typescript() {
    let ts = Utc.with_ymd_and_hms(2026, 5, 1, 12, 0, 0).unwrap();
    let descriptor = Descriptor {
        id: "sb-1".to_owned(),
        project_id: Some("proj-1".to_owned()),
        status: Status::Running,
        labels: BTreeMap::from([
            ("env".to_owned(), "dev".to_owned()),
            ("team".to_owned(), "core".to_owned()),
        ]),
        created_at: Some(ts),
        started_at: None,
        template_ref: Some("tpl:v1".to_owned()),
        volume_name: Some("vol-1".to_owned()),
        ports: vec![Port {
            sandbox_port: 3000,
            host: "127.0.0.1".to_owned(),
            port: 41000,
        }],
    };
    assert_eq!(to_value(Query::default()).unwrap(), json!({}));
    assert!(Query::default().matches(&descriptor));
    assert!(
        !Query {
            statuses: Some(vec![]),
            ..Query::default()
        }
        .matches(&descriptor)
    );
    assert!(
        Query {
            labels: BTreeMap::from([("env".to_owned(), "dev".to_owned())]),
            statuses: Some(vec![Status::Running, Status::Sleeping]),
            project_id: Some("proj-1".to_owned()),
        }
        .matches(&descriptor)
    );
    assert!(
        !Query {
            labels: BTreeMap::from([("env".to_owned(), "prod".to_owned())]),
            ..Query::default()
        }
        .matches(&descriptor)
    );

    let config = SandboxConfig {
        project_id: "proj-1".to_owned(),
        restart_policy: Some(RestartPolicy::OnFailure),
        idle_action: Some(SandboxIdleAction::Suspend),
        resources: Some(SandboxResources {
            cpu: 2.0,
            cpu_kind: Some(CpuKind::Performance),
            memory_mb: 2048,
            disk_mb: 10240,
            pids_limit: Some(256),
        }),
        ..SandboxConfig::default()
    };
    let config_json = to_value(&config).unwrap();
    assert_eq!(config_json["projectId"], "proj-1");
    assert_eq!(config_json["restartPolicy"], "on-failure");
    assert_eq!(config_json["idleAction"], "suspend");
    assert_eq!(config_json["resources"]["memoryMB"], 2048);
    assert_eq!(config_json["resources"]["diskMB"], 10240);
    assert_eq!(config_json["resources"]["cpuKind"], "performance");
    assert_eq!(from_value::<SandboxConfig>(config_json).unwrap(), config);

    let entry = DirEntry {
        name: "app".to_owned(),
        entry_type: DirEntryType::Directory,
        size: None,
        symlink_target: None,
    };
    assert_eq!(
        to_value(&entry).unwrap(),
        json!({"name": "app", "type": "directory"})
    );

    let change = FileChangeEvent {
        change_type: FileChangeType::Modify,
        path: "/workspace/src/main.rs".to_owned(),
    };
    assert_eq!(
        to_value(&change).unwrap(),
        json!({"type": "modify", "path": "/workspace/src/main.rs"})
    );

    let outcome = HibernationOutcome {
        processes_preserved: true,
        mechanism: "memory-snapshot".to_owned(),
        detail: None,
    };
    assert_eq!(
        to_value(&outcome).unwrap(),
        json!({"processesPreserved": true, "mechanism": "memory-snapshot"})
    );

    let verdict = EgressVerdict {
        state: EgressFilterState::Filtered,
        detail: "blocked".to_owned(),
        remediation: None,
    };
    assert_eq!(
        to_value(&verdict).unwrap(),
        json!({"state": "filtered", "detail": "blocked"})
    );

    let template = SandboxTemplate {
        id: "tpl-1".to_owned(),
        template_ref: "img:1".to_owned(),
        created_at: ts,
        size_bytes: None,
        label: Some("node".to_owned()),
        in_use: false,
    };
    let template_json = to_value(&template).unwrap();
    assert_eq!(template_json["ref"], "img:1");
    assert_eq!(template_json["sizeBytes"], json!(null));
    assert_eq!(template_json["createdAt"], "2026-05-01T12:00:00.000Z");

    let commit = CommitTemplateOptions {
        sandbox_id: "sb-1".to_owned(),
        template_id: "tpl-1".to_owned(),
        capture_paths: Some(vec!["/workspace".to_owned()]),
        label: None,
    };
    assert_eq!(
        to_value(&commit).unwrap(),
        json!({"sandboxId": "sb-1", "templateId": "tpl-1", "capturePaths": ["/workspace"]})
    );

    let volume = VolumeInfo {
        name: "vol-1".to_owned(),
        attached: true,
        created_at: None,
        size_bytes: Some(4096),
    };
    assert_eq!(
        to_value(&volume).unwrap(),
        json!({"name": "vol-1", "attached": true, "createdAt": null, "sizeBytes": 4096})
    );

    let capacity = SandboxCapacity {
        admits: Some(true),
        detail: "plenty of room".to_owned(),
        headroom: SandboxHeadroom {
            disk_bytes: Some(1_000_000),
            inodes: None,
            memory_bytes: Some(512_000),
        },
    };
    assert_eq!(
        to_value(&capacity).unwrap(),
        json!({"admits": true, "detail": "plenty of room", "headroom": {"diskBytes": 1_000_000, "memoryBytes": 512_000}})
    );
}
