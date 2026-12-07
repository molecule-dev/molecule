use std::sync::Arc;

use async_trait::async_trait;
use molecule_api::bond::Registry;
use molecule_api::staging::{
    Config, Driver, Environment, Health, LogOptions, Logs, Prerequisites, STAGING, Slug,
    StagingError, Urls, branch_to_slug,
};

struct Fixture(&'static str);

#[async_trait]
impl Driver for Fixture {
    fn name(&self) -> &str {
        self.0
    }
    async fn check_prerequisites(&self) -> Result<Prerequisites, StagingError> {
        Ok(Prerequisites {
            met: true,
            missing: Vec::new(),
        })
    }
    async fn up(&self, _: &Environment, _: &Config) -> Result<Urls, StagingError> {
        Ok(Urls::default())
    }
    async fn down(&self, _: &Environment, _: &Config) -> Result<(), StagingError> {
        Ok(())
    }
    async fn health(&self, _: &Environment, _: &Config) -> Result<Health, StagingError> {
        Ok(Health {
            healthy: true,
            api: None,
            app: None,
        })
    }
    async fn logs(
        &self,
        _: &Environment,
        _: &Config,
        options: LogOptions,
    ) -> Result<Logs, StagingError> {
        Ok(Logs {
            lines: Vec::new(),
            service: options.service,
        })
    }
    async fn list(&self, _: &Config) -> Result<Vec<Environment>, StagingError> {
        Ok(Vec::new())
    }
}

#[tokio::test]
async fn staging_bonds_switch_drivers_and_branch_slugs_are_canonical() {
    let registry = Registry::default();
    assert!(registry.get(STAGING).is_none());
    registry.bond(STAGING, Arc::new(Fixture("rust-first")));
    let first = registry.require(STAGING).unwrap();
    assert!(first.check_prerequisites().await.unwrap().met);
    registry.bond(STAGING, Arc::new(Fixture("rust-second")));
    assert_eq!(registry.require(STAGING).unwrap().name(), "rust-second");
    assert_eq!(first.name(), "rust-first");

    for (branch, max, expected) in [
        ("feature/user-login", 40, "feature-user-login"),
        ("refs/heads/main", 40, "main"),
        ("fix/CAPS-and_Under", 40, "fix-caps-and-under"),
        ("feature//preview/", 40, "feature-preview"),
        ("feature/user-login", 8, "feature"),
        ("refs/heads/---", 40, ""),
        ("feature/user-login", 0, ""),
    ] {
        assert_eq!(branch_to_slug(branch, max), expected);
    }
    assert_eq!(
        Slug::from_branch("refs/heads/feature/user-login")
            .unwrap()
            .as_str(),
        "feature-user-login"
    );
    assert!(matches!(
        Slug::from_branch("---"),
        Err(StagingError::InvalidSlug)
    ));
    assert!(serde_json::from_str::<Slug>(r#""../rust-unsafe""#).is_err());
}
