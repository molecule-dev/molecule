use std::{
    collections::BTreeMap,
    process::Command,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use molecule_api::{
    bond::Registry,
    http::HttpError,
    logger::{Entry, LOGGER, Logger},
    secrets::{
        ConfigNotConfigured, ConfigStatus, Definition, Definitions, ProvisionOptions, Provisioned,
        Provisioners, SecretError, SecretValue, SecretValues, SecretsProvider, ServiceHealth,
        ServiceProvisioner, config_report, get_many, get_required, has_provider, is_configured,
        log_config_report, provider, replace_provider, resolve_all, resolve_all_to_command,
        set_provider, sync_to_command, validate,
    },
};
use serde_json::{Map, Value, json};

#[derive(Default)]
struct FixtureProvider {
    requests: Mutex<Vec<Vec<String>>>,
    reject: bool,
    custom_startup: bool,
}

#[async_trait]
impl SecretsProvider for FixtureProvider {
    fn name(&self) -> &'static str {
        "rust-fixture"
    }

    async fn get_many(&self, keys: &[String]) -> Result<SecretValues, SecretError> {
        self.requests.lock().unwrap().push(keys.to_vec());
        if self.reject {
            return Err(SecretError::Missing("rust-private-fixture".to_owned()));
        }
        Ok(BTreeMap::from([
            (
                "RUST_DECLARED_SECRET".to_owned(),
                Some(SecretValue::new("rust-only-synthetic-fixture")),
            ),
            (
                "RUST_UNREQUESTED_SECRET".to_owned(),
                Some(SecretValue::new("rust-other-synthetic-fixture")),
            ),
            ("PATH".to_owned(), Some(SecretValue::new(""))),
        ]))
    }

    async fn is_available(&self) -> bool {
        !self.reject
    }

    async fn child_environment(&self, keys: &[String]) -> Result<SecretValues, SecretError> {
        if !self.custom_startup {
            return self.get_many(keys).await;
        }
        Ok(BTreeMap::from([
            (
                "RUST_DECLARED_SECRET".to_owned(),
                Some(SecretValue::new("rust-startup-only-fixture")),
            ),
            (
                "RUST_UNREQUESTED_SECRET".to_owned(),
                Some(SecretValue::new("rust-other-synthetic-fixture")),
            ),
        ]))
    }
}

#[derive(Default)]
struct Log(Mutex<Vec<Map<String, Value>>>);

impl Logger for Log {
    fn emit(&self, event: Entry<'_>) {
        self.0.lock().unwrap().push(event.fields.clone());
    }
}

#[tokio::test]
async fn secrets_resolve_declared_and_explicit_keys_without_forwarding_unrequested_values() {
    let registry = Registry::default();
    let separate = Registry::default();
    let fixture = Arc::new(FixtureProvider::default());
    assert!(!has_provider(&registry));
    set_provider(&registry, fixture.clone()).unwrap();
    assert!(has_provider(&registry));
    assert_eq!(provider(&registry).unwrap().name(), "rust-fixture");
    assert!(!has_provider(&separate));

    let catalog = Definitions::default();
    catalog.register(Definition::required(
        "RUST_DECLARED_SECRET",
        "Rust scope fixture",
    ));
    let all = resolve_all(&registry, &catalog, None).await.unwrap();
    assert!(all["RUST_DECLARED_SECRET"].is_some());
    assert!(!all.contains_key("RUST_UNREQUESTED_SECRET"));
    let keys = [
        "RUST_DECLARED_SECRET".to_owned(),
        "RUST_DECLARED_SECRET".to_owned(),
        "RUST_MISSING_SECRET".to_owned(),
    ];
    let scoped = resolve_all(&registry, &catalog, Some(&keys)).await.unwrap();
    assert_eq!(scoped.len(), 2);
    assert!(scoped["RUST_DECLARED_SECRET"].is_some());
    assert!(scoped["RUST_MISSING_SECRET"].is_none());
    assert!(
        resolve_all(&registry, &catalog, Some(&[]))
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(fixture.requests.lock().unwrap().len(), 2);
    let batch = get_many(&registry, &keys).await.unwrap();
    assert_eq!(
        batch.keys().map(String::as_str).collect::<Vec<_>>(),
        ["RUST_DECLARED_SECRET", "RUST_MISSING_SECRET"]
    );
    assert!(batch["RUST_DECLARED_SECRET"].is_some());
    assert!(batch["RUST_MISSING_SECRET"].is_none());
    assert!(get_many(&registry, &[]).await.unwrap().is_empty());
    assert_eq!(fixture.requests.lock().unwrap().len(), 3);
    assert!(
        is_configured(
            &registry,
            &catalog.get_many(&["RUST_DECLARED_SECRET".to_owned()])
        )
        .await
        .unwrap()
    );

    let mut child = Command::new("rust-fixture");
    sync_to_command(&registry, &mut child, &keys).await.unwrap();
    assert_eq!(
        child
            .get_envs()
            .map(|(name, _)| name.to_str().unwrap())
            .collect::<Vec<_>>(),
        ["RUST_DECLARED_SECRET"]
    );
}

#[tokio::test]
async fn replacing_secrets_provider_updates_only_its_scoped_child_startup() {
    let registry = Registry::default();
    let separate = Registry::default();
    let original = Arc::new(FixtureProvider::default());
    set_provider(&registry, original.clone()).unwrap();
    set_provider(&separate, original.clone()).unwrap();
    let startup = Arc::new(FixtureProvider {
        custom_startup: true,
        ..FixtureProvider::default()
    });
    let previous = replace_provider(&registry, startup.clone()).unwrap();
    let original: Arc<dyn SecretsProvider> = original;
    assert!(Arc::ptr_eq(&previous, &original));
    assert!(Arc::ptr_eq(&provider(&separate).unwrap(), &original));

    let catalog = Definitions::default();
    catalog.register(Definition::required(
        "RUST_DECLARED_SECRET",
        "Rust startup fixture",
    ));
    let mut command = Command::new("rust-fixture");
    resolve_all_to_command(&registry, &catalog, &mut command, None)
        .await
        .unwrap();
    assert_eq!(command.get_envs().count(), 1);
    let (name, value) = command.get_envs().next().unwrap();
    assert_eq!(name, "RUST_DECLARED_SECRET");
    assert!(value.is_some_and(|value| value == "rust-startup-only-fixture"));
    assert!(startup.requests.lock().unwrap().is_empty());

    let mut command = Command::new("rust-fixture");
    resolve_all_to_command(&separate, &catalog, &mut command, Some(&[]))
        .await
        .unwrap();
    assert_eq!(command.get_envs().count(), 0);
}

#[tokio::test]
async fn secrets_match_published_validation_and_actionable_metadata() {
    const PRESENT: &str = "RUST_DECLARED_SECRET";
    const MISSING: &str = "RUST_MISSING_SECRET";
    const OPTIONAL: &str = "RUST_OPTIONAL_SECRET";
    let registry = Registry::default();
    set_provider(&registry, Arc::new(FixtureProvider::default())).unwrap();
    let mut valid = Definition::required(PRESENT, "Rust validation fixture");
    valid.pattern = Some(r"^(?=rust-)(r)ust-only-synthetic-fixtu\1e$".to_owned());
    let mut mismatch = valid.clone();
    mismatch.pattern = Some(r"^(?=other-).+$".to_owned());
    let mut missing = Definition::required(MISSING, "Required Rust fixture.");
    missing.help_url = Some("https://example.test/rust-fixture".to_owned());
    let mut optional = Definition::required(OPTIONAL, "Optional Rust fixture.");
    optional.required = false;
    let values = validate(
        &registry,
        &[valid.clone(), mismatch, missing.clone(), optional],
    )
    .await
    .unwrap();
    assert_eq!(
        serde_json::to_value(values).unwrap(),
        json!([
            {"key":PRESENT,"valid":true,"value":"***"},
            {"key":PRESENT,"valid":false,"value":"***","error":format!("Secret '{PRESENT}' does not match expected pattern")},
            {"key":MISSING,"valid":false,"error":format!("Required secret '{MISSING}' is not set")},
            {"key":OPTIONAL,"valid":true},
        ])
    );
    assert!(get_required(&registry, PRESENT).await.is_ok());
    assert_eq!(
        get_required(&registry, MISSING).await.unwrap_err(),
        SecretError::Missing(MISSING.to_owned())
    );
    valid.pattern = Some("(".to_owned());
    assert_eq!(
        validate(&registry, &[valid]).await.unwrap_err(),
        SecretError::Http(HttpError::InvalidConfiguration)
    );

    let catalog = Definitions::default();
    catalog.register(missing);
    let unavailable = ConfigNotConfigured::new(MISSING, Some("inventory"));
    assert_eq!(
        unavailable.describe(&catalog),
        "RUST_MISSING_SECRET is not set — inventory is disabled. Required Rust fixture. Get it at https://example.test/rust-fixture and add it to api/.env."
    );
}

#[tokio::test]
async fn secrets_default_and_dynamic_metadata_follow_the_published_registry() {
    let catalog = Definitions::default();
    assert_eq!(
        catalog
            .all()
            .iter()
            .map(|definition| definition.key.as_str())
            .collect::<Vec<_>>(),
        [
            "JWT_PRIVATE_KEY",
            "JWT_PUBLIC_KEY",
            "NODE_ENV",
            "PORT",
            "APP_URL"
        ]
    );
    let mut defaulted = Definition::required("RUST_DEFAULTED_SECRET", "Rust default fixture");
    defaulted.default = Some(SecretValue::new("rust-default-fixture"));
    let mut optional = Definition::required("RUST_OPTIONAL_SECRET", "Rust optional fixture");
    optional.required = false;
    catalog.register_many([defaulted, optional]);
    catalog.register(Definition::required(
        "RUST_DEFAULTED_SECRET",
        "Updated Rust fixture",
    ));
    let keys = [
        "RUST_OPTIONAL_SECRET",
        "RUST_UNKNOWN_SECRET",
        "RUST_DEFAULTED_SECRET",
        "RUST_OPTIONAL_SECRET",
    ]
    .map(str::to_owned);
    assert_eq!(
        catalog
            .get_many(&keys)
            .iter()
            .map(|definition| definition.key.as_str())
            .collect::<Vec<_>>(),
        [
            "RUST_OPTIONAL_SECRET",
            "RUST_DEFAULTED_SECRET",
            "RUST_OPTIONAL_SECRET"
        ],
    );
    let registry = Registry::default();
    let report = config_report(&registry, &catalog, Some(&keys)).await;
    assert!(!report.ok);
    assert_eq!(report.entries.len(), 3);
    assert_eq!(report.missing_optional.len(), 2);
    assert_eq!(report.missing_required[0].key, "RUST_DEFAULTED_SECRET");
    assert_eq!(
        report.missing_required[0].description,
        "Updated Rust fixture"
    );
}

struct FixtureProvisioner {
    service: &'static str,
    definitions: Vec<Definition>,
}

#[async_trait]
impl ServiceProvisioner for FixtureProvisioner {
    fn service(&self) -> &str {
        self.service
    }

    fn display_name(&self) -> &str {
        self.service
    }

    fn secrets(&self) -> &[Definition] {
        &self.definitions
    }

    fn setup_instructions(&self) -> &str {
        "This fixture uses an isolated sandbox."
    }

    async fn is_configured(&self) -> Result<bool, SecretError> {
        Ok(true)
    }

    async fn setup(&self, options: ProvisionOptions<'_>) -> Result<Provisioned, SecretError> {
        if !options.sandbox || !options.non_interactive {
            return Err(SecretError::Unsupported);
        }
        Ok(Provisioned {
            secrets: BTreeMap::new(),
            message: Some("rust-provisioning-fixture".to_owned()),
        })
    }

    async fn validate(&self) -> Result<ServiceHealth, SecretError> {
        Ok(ServiceHealth {
            service: self.service.to_owned(),
            healthy: true,
            latency: None,
            error: None,
        })
    }
}

#[tokio::test]
async fn service_provisioners_are_application_scoped_and_find_declared_secret_owners() {
    let registry = Registry::default();
    let provisioners = Provisioners::new(&registry);
    assert!(provisioners.all().is_empty());
    assert!(registry.validate_bonds().is_ok());
    let definitions = Definitions::default();
    let requested = Definition::required("RUST_FIXTURE_ACCOUNT", "Isolated fixture account");
    definitions.register_many([requested.clone()]);
    let first: Arc<dyn ServiceProvisioner> = Arc::new(FixtureProvisioner {
        service: "rust-messaging",
        definitions: vec![requested.clone()],
    });
    let second: Arc<dyn ServiceProvisioner> = Arc::new(FixtureProvisioner {
        service: "rust-storage",
        definitions: vec![requested],
    });
    provisioners.register(first.clone()).unwrap();
    provisioners.register(second.clone()).unwrap();
    let providers = provisioners.all();
    assert_eq!(
        providers
            .iter()
            .map(|provider| provider.service())
            .collect::<Vec<_>>(),
        ["rust-messaging", "rust-storage"]
    );
    assert!(Arc::ptr_eq(
        &provisioners.get("rust-storage").unwrap(),
        &second
    ));
    assert!(Arc::ptr_eq(
        &provisioners.for_secret("RUST_FIXTURE_ACCOUNT").unwrap(),
        &first
    ));
    assert!(provisioners.for_secret("RUST_NONEXISTENT").is_none());
    assert!(
        Provisioners::new(&Registry::default())
            .get("rust-storage")
            .is_none()
    );
    assert!(second.is_configured().await.unwrap());
    assert!(second.validate().await.unwrap().healthy);
    let result = second
        .setup(ProvisionOptions {
            sandbox: true,
            non_interactive: true,
            ..ProvisionOptions::default()
        })
        .await
        .unwrap();
    assert!(result.secrets.is_empty());

    let replacement: Arc<dyn ServiceProvisioner> = Arc::new(FixtureProvisioner {
        service: "rust-messaging",
        definitions: Vec::new(),
    });
    assert!(Arc::ptr_eq(
        &provisioners.replace(replacement.clone()).unwrap(),
        &first
    ));
    assert!(Arc::ptr_eq(&provisioners.all()[0], &replacement));
    assert!(Arc::ptr_eq(
        &provisioners.for_secret("RUST_FIXTURE_ACCOUNT").unwrap(),
        &second
    ));
}

#[tokio::test]
async fn explicitly_empty_provider_values_mask_inherited_environment_in_reports() {
    let registry = Registry::default();
    set_provider(&registry, Arc::new(FixtureProvider::default())).unwrap();
    let catalog = Definitions::default();
    assert_eq!(
        catalog.get("NODE_ENV").unwrap().example.as_deref(),
        Some("production")
    );
    let origin = catalog.get("APP_URL").unwrap();
    assert!(!origin.required);
    assert_eq!(origin.example.as_deref(), Some("https://myapp.com"));

    let key = "PATH";
    assert!(std::env::var_os(key).is_some_and(|path| !path.is_empty()));
    catalog.register(Definition::required(key, "Shell path metadata"));
    let keys = [key.to_owned()];
    let report = config_report(&registry, &catalog, Some(&keys)).await;
    assert!(!report.ok);
    assert_eq!(report.entries[0].status, ConfigStatus::Missing);
    assert_eq!(report.missing_required.len(), 1);
    assert_eq!(
        serde_json::to_value(&report.entries[0]).unwrap(),
        json!({"key":key,"required":true,"status":"missing","description":"Shell path metadata"})
    );

    let mut definition = Definition::required(key, "Shell path metadata");
    definition.default = Some(SecretValue::new("rust-fallback-fixture"));
    catalog.register(definition);
    let report = config_report(&registry, &catalog, Some(&keys)).await;
    assert!(report.ok);
    assert_eq!(report.entries[0].status, ConfigStatus::Default);
    assert!(report.missing_required.is_empty());
}

#[tokio::test]
async fn secret_presence_report_logs_only_failure_kind_for_provider_lookup_errors() {
    let registry = Registry::default();
    let log = Arc::new(Log::default());
    registry.bond(LOGGER, log.clone());
    set_provider(
        &registry,
        Arc::new(FixtureProvider {
            reject: true,
            ..FixtureProvider::default()
        }),
    )
    .unwrap();
    let catalog = Definitions::default();
    let key = "RUST_CONFIGURATION_REPORT_FIXTURE";
    catalog.register(Definition::required(key, "Rust report fixture"));
    let optional = "RUST_CONFIGURATION_REPORT_OPTIONAL";
    let mut optional_definition = Definition::required(optional, "Optional Rust report fixture");
    optional_definition.required = false;
    catalog.register(optional_definition);
    let report = config_report(
        &registry,
        &catalog,
        Some(&[key.to_owned(), optional.to_owned()]),
    )
    .await;
    assert!(!report.ok);
    assert_eq!(report.entries[0].status, ConfigStatus::Missing);
    let failure = json!({"kind":"missing"});
    {
        let captured = log.0.lock().unwrap();
        assert_eq!(captured.len(), 2);
        assert!(
            captured
                .iter()
                .all(|entry| Some(entry) == failure.as_object())
        );
    }
    let logged = log_config_report(&registry, report);
    assert!(!logged.ok);
    let captured = log.0.lock().unwrap();
    assert_eq!(
        captured[2],
        json!({"key":key,"description":"Rust report fixture"})
            .as_object()
            .unwrap()
            .clone()
    );
    assert_eq!(
        captured[4],
        json!({"configured":1,"total":2,"requiredMissing":1})
            .as_object()
            .unwrap()
            .clone()
    );
}
