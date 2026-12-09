use std::{fmt, sync::Arc};

use super::{ProbeError, ProbeResult, ProbeSpec, UPTIME, UptimeProvider, provider};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

/// Availability probes through one application's configured provider.
pub struct UptimeClient<'a>(&'a Registry);

impl<'a> UptimeClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(UPTIME);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn UptimeProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(UPTIME, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(UPTIME)
    }

    pub fn provider(&self) -> Result<Arc<dyn UptimeProvider>, UptimeClientError> {
        provider(self.0).map_err(|source| UptimeClientError::NotConfigured {
            source,
            message: translate(
                self.0,
                "uptime.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(
                        "Uptime provider not configured. Call setProvider() first.",
                    ),
                    ..TranslateOptions::default()
                },
            ),
        })
    }

    pub async fn probe(&self, spec: &ProbeSpec) -> Result<ProbeResult, UptimeClientError> {
        self.provider()?
            .probe(spec)
            .await
            .map_err(UptimeClientError::Provider)
    }
}

#[derive(Debug)]
pub enum UptimeClientError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    Provider(ProbeError),
}

impl fmt::Display for UptimeClientError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } => output.write_str(message),
            Self::Provider(error) => error.fmt(output),
        }
    }
}

impl std::error::Error for UptimeClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Provider(source) => Some(source),
        }
    }
}
