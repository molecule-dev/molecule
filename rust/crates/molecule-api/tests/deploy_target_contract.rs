use std::{collections::BTreeMap, error::Error as _, sync::Arc};

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, Registry},
    deploy_target::{
        DEPLOY_TARGET, DeployContext, DeployError, DeployTarget, DeployTargets, Hosts, Id, Origin,
        Phase, Progress, Release, Request, Routing, UnmatchedPaths,
    },
    secrets::SecretValue,
};
use tokio_util::sync::CancellationToken;

struct Target {
    name: &'static str,
    hosts: Hosts,
}

#[test]
fn deployment_routing_normalizes_base_path_without_rewriting_segments() {
    for (input, expected) in [
        (None, None),
        (Some("/"), None),
        (Some("\u{feff} /rust-docs/// \u{feff}"), Some("/rust-docs")),
        (Some("/rust-docs/plan"), Some("/rust-docs/plan")),
    ] {
        let routing: Routing = serde_json::from_value(serde_json::json!({
            "basePath": input,
            "unmatchedPaths": "serve-index",
        }))
        .unwrap();
        assert_eq!(
            routing.base_path.as_ref().map(|path| path.as_str()),
            expected
        );
        assert_eq!(routing.unmatched_paths, UnmatchedPaths::ServeIndex);
    }
    for invalid in [
        "rust-docs",
        "/rust-docs//plan",
        "/rust-docs/../plan",
        "/rust-docs/\\plan",
    ] {
        assert!(
            serde_json::from_value::<Routing>(serde_json::json!({
                "basePath": invalid,
                "unmatchedPaths": "not-found",
            }))
            .is_err()
        );
    }
}

#[async_trait]
impl DeployTarget for Target {
    fn name(&self) -> &str {
        self.name
    }

    fn hosts(&self) -> Hosts {
        self.hosts
    }

    async fn deploy(&self, request: Request<'_>) -> Result<Release, DeployError> {
        if request.cancel.is_cancelled() {
            return Err(DeployError::Cancelled);
        }
        let origin = match self.hosts {
            Hosts::StaticFiles => Origin::StaticFiles {
                files_base_url: "https://static.example.invalid/rust/".to_owned(),
                manifest_url: "https://static.example.invalid/rust/manifest.json".to_owned(),
            },
            Hosts::AppServer => Origin::HttpUpstream {
                url: "https://server.example.invalid/".to_owned(),
            },
        };
        Ok(Release {
            target: self.name.to_owned(),
            site_id: request.site_id.clone(),
            release_id: request.release_id.clone(),
            origin,
            url: None,
            routing: request.routing,
            file_count: request.files.len(),
            bytes: request
                .files
                .iter()
                .map(|file| file.body.len() as u64)
                .sum(),
        })
    }

    async fn deploy_with_context(
        &self,
        request: Request<'_>,
        context: DeployContext<'_>,
    ) -> Result<Release, DeployError> {
        if request.cancel.is_cancelled() {
            return Err(DeployError::Cancelled);
        }
        if self.hosts == Hosts::AppServer {
            context.report_phase(Phase::Building);
            let runtime = context
                .environment
                .and_then(|env| env.get("RUST_TEST_VALUE"))
                .ok_or(DeployError::InvalidRequest)?;
            context.report_log(runtime.expose());
            context.report_log("Building the application");
        }
        context.report_phase(Phase::Publishing);
        self.deploy(request).await
    }

    async fn remove(&self, _: &Id, _: &[Id]) -> Result<(), DeployError> {
        Ok(())
    }
}

#[tokio::test]
async fn deploy_targets_stay_named_and_keep_static_and_server_origins_separate() {
    let application = Registry::default();
    let other_application = Registry::default();
    let targets = DeployTargets::new(&application);
    let other = DeployTargets::new(&other_application);
    assert!(targets.list_providers().is_empty());
    assert!(application.validate_bonds().is_ok());
    assert!(!targets.has_provider("rust-unwired"));
    let missing = targets.require_provider("rust-unwired").err().unwrap();
    assert_eq!(
        missing.to_string(),
        "No deploy target is bonded as 'rust-unwired'. Bond one with setProvider('rust-unwired', provider)."
    );
    assert!(missing.source().is_some());

    let files: Arc<dyn DeployTarget> = Arc::new(Target {
        name: "rust-files",
        hosts: Hosts::StaticFiles,
    });
    let server: Arc<dyn DeployTarget> = Arc::new(Target {
        name: "rust-server",
        hosts: Hosts::AppServer,
    });
    targets.set_provider("rust-static", files.clone()).unwrap();
    targets
        .set_provider("rust-machine", server.clone())
        .unwrap();
    assert!(targets.has_provider("rust-machine"));
    assert!(other.provider("rust-machine").is_none());
    assert!(application.get(DEPLOY_TARGET).is_none());
    assert!(application.validate_bonds().is_ok());
    assert!(Arc::ptr_eq(
        &targets.require_provider("rust-static").unwrap(),
        &files
    ));
    assert_eq!(
        targets
            .list_providers()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["rust-static", "rust-machine"]
    );
    assert!(targets.require_provider("rust-unwired").is_err());
    application.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(targets.set_provider("rust-static", server).is_err());

    let site = Id::new("rust-project").unwrap();
    let release = Id::new("rust-release").unwrap();
    let request = || Request {
        site_id: &site,
        release_id: &release,
        files: &[],
        routing: Routing {
            base_path: None,
            unmatched_paths: UnmatchedPaths::NotFound,
        },
        cancel: CancellationToken::new(),
    };
    let machine = targets.require_provider("rust-machine").unwrap();
    let app = machine.deploy(request()).await.unwrap();
    assert!(matches!(app.origin, Origin::HttpUpstream { .. }));
    let environment = BTreeMap::from([(
        "RUST_TEST_VALUE".to_owned(),
        SecretValue::new("rust-synthetic-runtime-value"),
    )]);
    let (progress, mut events) = tokio::sync::mpsc::channel(3);
    let context = DeployContext {
        environment: Some(&environment),
        progress: Some(&progress),
    };
    let app = machine
        .deploy_with_context(request(), context)
        .await
        .unwrap();
    assert!(matches!(app.origin, Origin::HttpUpstream { .. }));
    assert_eq!(events.try_recv().unwrap(), Progress::Phase(Phase::Building));
    assert_eq!(
        events.try_recv().unwrap(),
        Progress::Log("Building the application".to_owned()),
    );
    assert_eq!(
        events.try_recv().unwrap(),
        Progress::Phase(Phase::Publishing)
    );
    assert!(events.try_recv().is_err());
    drop(events);
    assert!(
        machine
            .deploy_with_context(request(), context)
            .await
            .is_ok()
    );
    let assets = targets
        .require_provider("rust-static")
        .unwrap()
        .deploy(request())
        .await
        .unwrap();
    assert!(matches!(assets.origin, Origin::StaticFiles { .. }));
    let cancelled = request();
    cancelled.cancel.cancel();
    assert!(matches!(
        machine.deploy(cancelled).await,
        Err(DeployError::Cancelled)
    ));
}
