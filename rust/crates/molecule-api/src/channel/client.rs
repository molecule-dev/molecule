use std::{fmt, sync::Arc};

use indexmap::IndexMap;

use super::{CHANNEL, ChannelProvider};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{Interpolation, TranslateOptions, Values, translate},
};

/// The default and named messaging channels for one application.
pub struct ChannelClient<'a>(&'a Registry);

impl<'a> ChannelClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(CHANNEL);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn ChannelProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(CHANNEL, provider).map(|_| ())
    }

    pub fn set_named_provider(
        &self,
        name: &str,
        provider: Arc<dyn ChannelProvider>,
    ) -> Result<(), AlreadyBonded> {
        self.0
            .register_named_and_default(CHANNEL, name, provider)
            .map(|_| ())
    }

    pub fn provider(&self) -> Option<Arc<dyn ChannelProvider>> {
        self.0.get(CHANNEL)
    }

    pub fn provider_by_name(&self, name: &str) -> Option<Arc<dyn ChannelProvider>> {
        self.0.get_named(CHANNEL, name)
    }

    /// Named channels in registration order.
    pub fn named_providers(&self) -> IndexMap<String, Arc<dyn ChannelProvider>> {
        self.0.named_in_order(CHANNEL).into_iter().collect()
    }

    pub fn has_provider(&self, name: Option<&str>) -> bool {
        match name.filter(|name| !name.is_empty()) {
            Some(name) => self.0.is_named_bonded(CHANNEL, name),
            None => self.0.is_bonded(CHANNEL),
        }
    }

    pub fn require_provider(&self) -> Result<Arc<dyn ChannelProvider>, MissingChannelProvider> {
        self.0
            .require(CHANNEL)
            .map_err(|source| MissingChannelProvider {
                source,
                message: translate(
                    self.0,
                    "channel.error.noProvider",
                    None,
                    TranslateOptions {
                        default_value: Some(
                            "Channel provider not configured. Bond a channel provider first.",
                        ),
                        ..TranslateOptions::default()
                    },
                ),
            })
    }

    pub fn require_named_provider(
        &self,
        name: &str,
    ) -> Result<Arc<dyn ChannelProvider>, MissingChannelProvider> {
        self.0
            .require_named(CHANNEL, name)
            .map_err(|source| MissingChannelProvider {
                source,
                message: translate(
                    self.0,
                    "channel.error.noNamedProvider",
                    Some(&Values::from([(
                        "name".to_owned(),
                        Interpolation::Text(name.to_owned()),
                    )])),
                    TranslateOptions {
                        default_value: Some(
                            "Channel provider \"{{name}}\" not configured. Bond it first.",
                        ),
                        ..TranslateOptions::default()
                    },
                ),
            })
    }
}

#[derive(Debug)]
pub struct MissingChannelProvider {
    source: MissingBond,
    message: String,
}

impl fmt::Display for MissingChannelProvider {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(&self.message)
    }
}

impl std::error::Error for MissingChannelProvider {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.source)
    }
}
