use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use molecule_api::{
    agent_run::{
        Artifact, Config, Error, ExitStatus, Options, Provider, Spec, Usage, get_provider,
        has_provider, require_provider, set_provider,
    },
    bond::Registry,
    i18n::{I18N, TranslateOptions, Translator, Values},
    secrets::SecretValue,
};
use serde_json::json;

struct Fixture;

#[async_trait]
impl Provider for Fixture {
    fn name(&self) -> &str {
        "rust-agent-fixture"
    }

    async fn run(&self, spec: &Spec, options: Options) -> Result<Artifact, Error> {
        assert!(spec.repository().is_ok());
        assert_eq!(options.env["MODEL_TOKEN"].expose(), "synthetic-credential");
        assert!(options.cancellation.is_cancelled());
        Ok(Artifact {
            exit_status: ExitStatus::Cancelled,
            logs: "cancelled".into(),
            patch: String::new(),
            usage: Some(Usage {
                input_tokens: 5,
                output_tokens: 2,
                cache_read_tokens: Some(1),
                ..Usage::default()
            }),
            sandbox_id: None,
            compute_ms: Some(10),
        })
    }
}

struct Localized;

impl Translator for Localized {
    fn translate(
        &self,
        key: &str,
        _values: Option<&Values>,
        _options: TranslateOptions<'_>,
    ) -> String {
        assert_eq!(key, "agentRun.error.noProvider");
        "Localized missing runtime".into()
    }
}

#[tokio::test]
async fn agent_run_bonds_are_application_local_and_report_missing_configuration() {
    let registry = Registry::default();
    let other = Registry::default();
    assert!(!has_provider(&registry));
    assert!(get_provider(&registry).is_none());
    assert!(
        matches!(require_provider(&registry),Err(Error::NotConfigured(message)) if message.starts_with("Agent runtime provider not configured"))
    );
    registry.bond(I18N, Arc::new(Localized));
    assert!(
        matches!(require_provider(&registry),Err(Error::NotConfigured(message)) if message=="Localized missing runtime")
    );
    let provider: Arc<dyn Provider> = Arc::new(Fixture);
    set_provider(&registry, provider.clone());
    assert!(has_provider(&registry));
    assert!(Arc::ptr_eq(
        &require_provider(&registry).unwrap(),
        &provider
    ));
    assert!(Arc::ptr_eq(&get_provider(&registry).unwrap(), &provider));
    assert!(get_provider(&other).is_none());
}

#[tokio::test]
async fn agent_run_tasks_serialize_separately_from_credentials_and_artifacts() {
    let spec: Spec = serde_json::from_value(json!({
        "repoUrl":"https://github.com/example/rust-fixture","instructions":"inspect the fixture",
        "allowedHosts":["docs.example.test"]
    }))
    .unwrap();
    assert_eq!(spec.timeout(Config::default()), Duration::from_secs(600));
    assert_eq!(
        spec.timeout(Config {
            timeout_ms: Some(400)
        }),
        Duration::from_millis(400)
    );
    let task = serde_json::to_value(&spec).unwrap();
    assert_eq!(task["instructions"], "inspect the fixture");
    assert!(task.get("env").is_none());
    assert!(!format!("{spec:?}").contains("inspect the fixture"));
    let invalid = Spec {
        repo_url: "https://user@example.test/rust-fixture".into(),
        ..spec.clone()
    };
    assert_eq!(invalid.repository(), Err(Error::InvalidRepository));
    let mut options = Options::default();
    options.env.insert(
        "MODEL_TOKEN".into(),
        SecretValue::new("synthetic-credential"),
    );
    assert!(!format!("{options:?}").contains("synthetic-credential"));
    options.cancellation.cancel();
    let artifact = Fixture.run(&spec, options).await.unwrap();
    assert_eq!(
        serde_json::to_value(artifact).unwrap(),
        json!({
            "exitStatus":"cancelled","patch":"","logs":"cancelled","computeMs":10,
            "usage":{"inputTokens":5,"outputTokens":2,"cacheReadTokens":1}
        })
    );
}
