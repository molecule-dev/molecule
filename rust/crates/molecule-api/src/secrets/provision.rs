use std::{sync::Arc, time::Duration};

use async_trait::async_trait;

use super::{Definition, SecretError, SecretValues, SecretsProvider};
use crate::bond::{AlreadyBonded, Category, Registry};

pub const SERVICE_PROVISIONERS: Category<dyn ServiceProvisioner> =
    Category::new("service-provisioner");

#[derive(Clone, Copy, Default)]
pub struct ProvisionOptions<'a> {
    pub non_interactive: bool,
    pub secrets_provider: Option<&'a dyn SecretsProvider>,
    pub sandbox: bool,
}

pub struct Provisioned {
    pub secrets: SecretValues,
    pub message: Option<String>,
}

/// A provider may attach a structured failure without placing credentials in the report.
pub struct ServiceHealth {
    pub service: String,
    pub healthy: bool,
    pub latency: Option<Duration>,
    pub error: Option<SecretError>,
}

#[async_trait]
pub trait ServiceProvisioner: Send + Sync {
    fn service(&self) -> &str;
    fn display_name(&self) -> &str;
    fn secrets(&self) -> &[Definition];
    fn setup_instructions(&self) -> &str;
    async fn is_configured(&self) -> Result<bool, SecretError>;
    async fn setup(&self, options: ProvisionOptions<'_>) -> Result<Provisioned, SecretError>;
    async fn validate(&self) -> Result<ServiceHealth, SecretError>;
}

/// Optional service provisioners for the current application or CLI invocation.
pub struct Provisioners<'a>(&'a Registry);

impl<'a> Provisioners<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        Self(registry)
    }

    pub fn register(&self, provider: Arc<dyn ServiceProvisioner>) -> Result<(), AlreadyBonded> {
        let service = provider.service().to_owned();
        self.0
            .register_named(SERVICE_PROVISIONERS, service, provider)
            .map(|_| ())
    }

    /// Replace a named provisioner while preserving its position in discovery order.
    pub fn replace(
        &self,
        provider: Arc<dyn ServiceProvisioner>,
    ) -> Option<Arc<dyn ServiceProvisioner>> {
        self.0.bond_named(
            SERVICE_PROVISIONERS,
            provider.service().to_owned(),
            provider,
        )
    }

    pub fn get(&self, service: &str) -> Option<Arc<dyn ServiceProvisioner>> {
        self.0.get_named(SERVICE_PROVISIONERS, service)
    }

    pub fn all(&self) -> Vec<Arc<dyn ServiceProvisioner>> {
        self.0
            .named_in_order(SERVICE_PROVISIONERS)
            .into_iter()
            .map(|(_, provider)| provider)
            .collect()
    }

    pub fn for_secret(&self, key: &str) -> Option<Arc<dyn ServiceProvisioner>> {
        self.all().into_iter().find(|provider| {
            provider
                .secrets()
                .iter()
                .any(|definition| definition.key == key)
        })
    }
}
