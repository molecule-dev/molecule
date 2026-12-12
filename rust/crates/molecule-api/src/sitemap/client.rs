use std::{fmt, sync::Arc};

use super::{AtomFeed, RssFeed, SITEMAP, SitemapProvider, SitemapUrl};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

/// Sitemap and feed operations through one application's selected provider.
pub struct SitemapClient<'a>(&'a Registry);

impl<'a> SitemapClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(SITEMAP);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn SitemapProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(SITEMAP, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(SITEMAP)
    }

    pub fn provider(&self) -> Result<Arc<dyn SitemapProvider>, MissingSitemapProvider> {
        self.0.require(SITEMAP).map_err(|source| MissingSitemapProvider {
            source,
            message: translate(
                self.0,
                "sitemap.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(
                        "Sitemap provider not configured. Bond one first using bond('sitemap', provider).",
                    ),
                    ..TranslateOptions::default()
                },
            ),
        })
    }

    pub fn add_url(&self, url: SitemapUrl) -> Result<(), MissingSitemapProvider> {
        self.provider()?.add_url(url);
        Ok(())
    }

    pub async fn generate(&self) -> Result<String, MissingSitemapProvider> {
        Ok(self.provider()?.generate().await)
    }

    pub async fn generate_index(
        &self,
        sitemaps: &[String],
    ) -> Result<String, MissingSitemapProvider> {
        Ok(self.provider()?.generate_index(sitemaps).await)
    }

    pub async fn rss(&self, feed: &RssFeed) -> Result<String, MissingSitemapProvider> {
        Ok(self.provider()?.rss(feed).await)
    }

    pub async fn atom(&self, feed: &AtomFeed) -> Result<String, MissingSitemapProvider> {
        Ok(self.provider()?.atom(feed).await)
    }
}

#[derive(Debug)]
pub struct MissingSitemapProvider {
    source: MissingBond,
    message: String,
}

impl fmt::Display for MissingSitemapProvider {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(&self.message)
    }
}

impl std::error::Error for MissingSitemapProvider {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.source)
    }
}
