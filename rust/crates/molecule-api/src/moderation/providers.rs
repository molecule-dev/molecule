use std::{fmt, sync::Arc};

use super::{CONTENT_CLASSIFIER, CONTENT_MODERATION, Classifier, ContentModeration};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

/// Access to the independently registered moderation and classifier providers.
pub struct ModerationProviders<'a>(&'a Registry);

impl<'a> ModerationProviders<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(CONTENT_MODERATION);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn ContentModeration>) -> Result<(), AlreadyBonded> {
        self.0.register(CONTENT_MODERATION, provider).map(|_| ())
    }

    pub fn provider(&self) -> Option<Arc<dyn ContentModeration>> {
        self.0.get(CONTENT_MODERATION)
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(CONTENT_MODERATION)
    }

    pub fn require_provider(
        &self,
    ) -> Result<Arc<dyn ContentModeration>, MissingModerationProvider> {
        self.0.require(CONTENT_MODERATION).map_err(|source| {
            self.missing(
                source,
                "contentModeration.error.noProvider",
                "Content moderation provider not configured. Bond a content-moderation provider first.",
            )
        })
    }

    pub fn set_classifier(&self, classifier: Arc<dyn Classifier>) -> Result<(), AlreadyBonded> {
        self.0.register(CONTENT_CLASSIFIER, classifier).map(|_| ())
    }

    pub fn classifier(&self) -> Option<Arc<dyn Classifier>> {
        self.0.get(CONTENT_CLASSIFIER)
    }

    pub fn has_classifier(&self) -> bool {
        self.0.is_bonded(CONTENT_CLASSIFIER)
    }

    pub fn require_classifier(&self) -> Result<Arc<dyn Classifier>, MissingModerationProvider> {
        self.0.require(CONTENT_CLASSIFIER).map_err(|source| {
            self.missing(
                source,
                "contentModeration.error.noClassifier",
                "Content classifier not configured. Bond one with setClassifier() (e.g. @molecule/api-content-moderation-openai).",
            )
        })
    }

    fn missing(&self, source: MissingBond, key: &str, fallback: &str) -> MissingModerationProvider {
        MissingModerationProvider {
            source,
            message: translate(
                self.0,
                key,
                None,
                TranslateOptions {
                    default_value: Some(fallback),
                    ..TranslateOptions::default()
                },
            ),
        }
    }
}

#[derive(Debug)]
pub struct MissingModerationProvider {
    source: MissingBond,
    message: String,
}

impl fmt::Display for MissingModerationProvider {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for MissingModerationProvider {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.source)
    }
}
