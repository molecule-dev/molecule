//! Sitemap, RSS, and Atom generation through a typed provider bond.

mod client;

pub use client::{MissingSitemapProvider, SitemapClient};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::bond::Category;

pub const SITEMAP: Category<dyn SitemapProvider> = Category::new("sitemap");

/// Retain an ISO string as supplied, or format a typed timestamp in UTC.
#[derive(Clone, Debug)]
pub enum FeedDate {
    Iso(String),
    Timestamp(DateTime<Utc>),
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ChangeFrequency {
    Always,
    Hourly,
    Daily,
    Weekly,
    Monthly,
    Yearly,
    Never,
}

impl ChangeFrequency {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Always => "always",
            Self::Hourly => "hourly",
            Self::Daily => "daily",
            Self::Weekly => "weekly",
            Self::Monthly => "monthly",
            Self::Yearly => "yearly",
            Self::Never => "never",
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct SitemapUrl {
    pub loc: String,
    pub lastmod: Option<FeedDate>,
    pub changefreq: Option<ChangeFrequency>,
    pub priority: Option<f64>,
    pub alternates: Vec<SitemapAlternate>,
    pub images: Vec<SitemapImage>,
}

#[derive(Clone, Debug)]
pub struct SitemapAlternate {
    pub hreflang: String,
    pub href: String,
}

#[derive(Clone, Debug, Default)]
pub struct SitemapImage {
    pub loc: String,
    pub caption: Option<String>,
    pub title: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct RssFeed {
    pub title: String,
    pub description: String,
    pub link: String,
    pub language: Option<String>,
    pub items: Vec<RssItem>,
}

#[derive(Clone, Debug, Default)]
pub struct RssItem {
    pub title: String,
    pub description: String,
    pub link: String,
    pub pub_date: Option<FeedDate>,
    pub guid: Option<String>,
    pub author: Option<String>,
    pub categories: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub struct AtomFeed {
    pub title: String,
    pub subtitle: Option<String>,
    pub link: String,
    pub id: String,
    pub updated: Option<FeedDate>,
    pub author: Option<AtomAuthor>,
    pub entries: Vec<AtomEntry>,
}

#[derive(Clone, Debug, Default)]
pub struct AtomAuthor {
    pub name: String,
    pub email: Option<String>,
    pub uri: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct AtomEntry {
    pub title: String,
    pub link: String,
    pub id: Option<String>,
    pub updated: Option<FeedDate>,
    pub summary: Option<String>,
    pub content: Option<String>,
    pub author: Option<AtomAuthor>,
    pub categories: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub struct SitemapConfig {
    pub base_url: Option<String>,
    pub pretty: bool,
}

#[async_trait]
pub trait SitemapProvider: Send + Sync {
    fn add_url(&self, url: SitemapUrl);
    async fn generate(&self) -> String;
    async fn generate_index(&self, sitemaps: &[String]) -> String;
    async fn rss(&self, feed: &RssFeed) -> String;
    async fn atom(&self, feed: &AtomFeed) -> String;
}
