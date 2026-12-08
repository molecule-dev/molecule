use std::{fmt, sync::Arc};

use crate::{
    bond::{MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

use super::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, Properties, User};

#[derive(Debug)]
pub enum ClientError {
    MissingProvider {
        message: String,
        source: MissingBond,
    },
    GroupUnsupported {
        message: String,
    },
    Provider(AnalyticsError),
}

impl fmt::Display for ClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider { message, .. } | Self::GroupUnsupported { message } => {
                formatter.write_str(message)
            }
            Self::Provider(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for ClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
            Self::GroupUnsupported { .. } => None,
        }
    }
}

#[derive(Clone)]
pub struct AnalyticsClient(Arc<Registry>);

impl AnalyticsClient {
    pub fn new(registry: Arc<Registry>) -> Self {
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn Analytics>) {
        self.0.bond(ANALYTICS, provider);
    }

    pub fn has_provider(&self) -> bool {
        self.0.get(ANALYTICS).is_some()
    }

    pub fn provider(&self) -> Result<Arc<dyn Analytics>, ClientError> {
        self.0
            .require(ANALYTICS)
            .map_err(|source| ClientError::MissingProvider {
                message: self.message(
                    "analytics.error.noProvider",
                    "Analytics provider not configured. Call setProvider() first.",
                ),
                source,
            })
    }

    pub async fn identify(&self, user: User) -> Result<(), ClientError> {
        self.provider()?
            .identify(user)
            .await
            .map_err(ClientError::Provider)
    }

    pub async fn track(&self, event: Event) -> Result<(), ClientError> {
        self.provider()?
            .track(event)
            .await
            .map_err(ClientError::Provider)
    }

    pub async fn page(&self, view: PageView) -> Result<(), ClientError> {
        self.provider()?
            .page(view)
            .await
            .map_err(ClientError::Provider)
    }

    pub async fn group(&self, id: &str, traits: Option<Properties>) -> Result<(), ClientError> {
        self.provider()?
            .group(id, traits)
            .await
            .map_err(|error| match error {
                AnalyticsError::GroupUnsupported => ClientError::GroupUnsupported {
                    message: self.message(
                        "analytics.error.noGroupSupport",
                        "Analytics provider does not support group().",
                    ),
                },
                _ => ClientError::Provider(error),
            })
    }

    pub async fn reset(&self) -> Result<(), ClientError> {
        self.provider()?
            .reset()
            .await
            .map_err(ClientError::Provider)
    }

    pub async fn flush(&self) -> Result<(), ClientError> {
        self.provider()?
            .flush()
            .await
            .map_err(ClientError::Provider)
    }

    fn message(&self, key: &str, fallback: &str) -> String {
        translate(
            &self.0,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        )
    }
}
