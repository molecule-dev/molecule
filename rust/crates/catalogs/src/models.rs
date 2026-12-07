//! Selectable model lookup and timestamp-aware token pricing.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

use chrono::{DateTime, Datelike, NaiveDate, Timelike, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// USD per million tokens for each of the four billing categories.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
pub struct TokenRates {
    #[serde(rename = "inputPricePerMTok")]
    pub input: f64,
    #[serde(rename = "outputPricePerMTok")]
    pub output: f64,
    #[serde(rename = "cacheReadPricePerMTok")]
    pub cache_read: f64,
    #[serde(rename = "cacheWritePricePerMTok")]
    pub cache_write: f64,
}

/// Regional price overrides with cache fields that default to the input rate.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RegionRates {
    #[serde(rename = "inputPricePerMTok")]
    pub input: f64,
    #[serde(rename = "outputPricePerMTok")]
    pub output: f64,
    #[serde(
        rename = "cacheReadPricePerMTok",
        skip_serializing_if = "Option::is_none"
    )]
    pub cache_read: Option<f64>,
    #[serde(
        rename = "cacheWritePricePerMTok",
        skip_serializing_if = "Option::is_none"
    )]
    pub cache_write: Option<f64>,
}

impl From<&RegionRates> for TokenRates {
    fn from(value: &RegionRates) -> Self {
        Self {
            input: value.input,
            output: value.output,
            cache_read: value.cache_read.unwrap_or(value.input),
            cache_write: value.cache_write.unwrap_or(value.input),
        }
    }
}

/// A separate rate card for requests exceeding a prompt size.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LongContextPricing {
    pub above_input_tokens: u64,
    #[serde(flatten)]
    pub rates: TokenRates,
}

/// A half-open UTC window that may cross midnight.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub start_minute_utc: u32,
    pub end_minute_utc: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub days_of_week_utc: Option<Vec<u32>>,
}

/// Peak-hour multiplier, windows and calendar exceptions.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeakPricing {
    pub windows: Vec<Window>,
    pub multiplier: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excluded_dates_utc: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule: Option<Value>,
}

/// A planned base-rate change and optional new peak and context bands.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledPricing {
    pub effective_from: String,
    #[serde(flatten)]
    pub rates: TokenRates,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak_pricing: Option<PeakPricing>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub long_context_pricing: Option<LongContextPricing>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// Authoritative model definition with its other public catalog metadata preserved.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    pub provider: String,
    pub label: String,
    pub description: String,
    pub context_window: u32,
    pub max_output_tokens: u32,
    pub supports_thinking: bool,
    pub thinking_budget_tokens: u32,
    pub thinking_configurable: bool,
    pub supports_vision: bool,
    pub supports_prompt_caching: bool,
    pub supports_tools: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub regions: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region_pricing: Option<BTreeMap<String, RegionRates>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak_pricing: Option<PeakPricing>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub long_context_pricing: Option<LongContextPricing>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scheduled_pricing: Option<ScheduledPricing>,
    #[serde(flatten)]
    pub rates: TokenRates,
    #[serde(flatten)]
    pub metadata: Map<String, Value>,
}

static MODELS: LazyLock<Vec<Model>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../data/ai-models.json"))
        .expect("canonical AI model definitions are valid")
});

/// Return all catalog entries, including retired and superseded pricing records.
pub fn all() -> &'static [Model] {
    &MODELS
}

/// Resolve one id even when the model is no longer selectable.
pub fn get(id: &str) -> Option<&'static Model> {
    MODELS.iter().find(|model| model.id == id)
}

/// List all models from one provider, including retired entries used in billing history.
pub fn by_provider(provider: &str) -> impl Iterator<Item = &'static Model> + '_ {
    MODELS
        .iter()
        .filter(move |model| model.provider == provider)
}

/// List canonical ids that the application may offer for new requests.
pub fn selectable_ids() -> impl Iterator<Item = &'static str> {
    MODELS
        .iter()
        .filter(|model| model.is_selectable())
        .map(|model| model.id.as_str())
}

/// List models selectable through the provided named AI bonds.
pub fn available<'a>(providers: &'a BTreeSet<&str>) -> impl Iterator<Item = &'static Model> + 'a {
    MODELS
        .iter()
        .filter(|model| providers.contains(model.provider.as_str()) && model.is_selectable())
}

/// Resolve a saved id through its successor chain while preserving the original pricing record.
pub fn selectable_successor(id: &str) -> Option<&'static str> {
    let mut model = get(id)?;
    for _ in 0..=MODELS.len() {
        if model.is_selectable() {
            return Some(&model.id);
        }
        model = get(model.superseded_by.as_deref()?)?;
    }
    None
}

impl Model {
    /// Return whether new requests may select this model.
    pub fn is_selectable(&self) -> bool {
        !self.disabled.unwrap_or(false) && self.superseded_by.as_deref().is_none_or(str::is_empty)
    }

    fn schedule_at(&self, at: DateTime<Utc>) -> Option<&ScheduledPricing> {
        self.scheduled_pricing.as_ref().filter(|scheduled| {
            parse_time(&scheduled.effective_from).is_some_and(|time| at >= time)
        })
    }

    /// Active list prices for the native provider.
    pub fn base_rates(&self, at: DateTime<Utc>) -> TokenRates {
        self.schedule_at(at)
            .map_or(self.rates, |scheduled| scheduled.rates)
    }

    /// The native provider's effective peak-hour card.
    pub fn peak_at(&self, at: DateTime<Utc>) -> Option<&PeakPricing> {
        self.schedule_at(at)
            .and_then(|scheduled| scheduled.peak_pricing.as_ref())
            .or(self.peak_pricing.as_ref())
    }

    /// The native provider's effective long-context card.
    pub fn long_context_at(&self, at: DateTime<Utc>) -> Option<&LongContextPricing> {
        self.schedule_at(at)
            .and_then(|scheduled| scheduled.long_context_pricing.as_ref())
            .or(self.long_context_pricing.as_ref())
    }

    /// Project the catalog to the currently effective rates without revealing future rates.
    pub fn effective_at(&self, at: DateTime<Utc>) -> Self {
        let mut model = self.clone();
        model.rates = self.base_rates(at);
        model.peak_pricing = self.peak_at(at).cloned();
        model.long_context_pricing = self.long_context_at(at).cloned();
        model.scheduled_pricing = None;
        model
    }

    /// Resolve a requested region to a supported region or the model's default.
    pub fn region(&self, requested: Option<&str>) -> &str {
        if let Some(regions) = &self.regions {
            return regions
                .iter()
                .find(|region| Some(region.as_str()) == requested)
                .or_else(|| regions.first())
                .map_or("us", String::as_str);
        }
        "us"
    }

    fn regional_override(&self, requested: Option<&str>) -> Option<&RegionRates> {
        self.region_pricing.as_ref()?.get(self.region(requested))
    }

    /// Resolve the rates for a region, instant, and optional prompt size.
    pub fn token_rates(
        &self,
        requested: Option<&str>,
        at: DateTime<Utc>,
        prompt_tokens: Option<u64>,
    ) -> TokenRates {
        if let Some(override_rates) = self.regional_override(requested) {
            return override_rates.into();
        }
        if let Some(long) = self.long_context_at(at) {
            if prompt_tokens.is_some_and(|tokens| tokens > long.above_input_tokens) {
                return long.rates;
            }
        }
        self.base_rates(at)
    }

    /// Calculate the price multiplier at a UTC instant for an effective region.
    pub fn multiplier(&self, at: DateTime<Utc>, region: Option<&str>) -> f64 {
        if self.regional_override(region).is_some() {
            return 1.0;
        }
        let Some(peak) = self.peak_at(at) else {
            return 1.0;
        };
        let minute = at.hour() * 60 + at.minute();
        for window in &peak.windows {
            let wraps = window.start_minute_utc > window.end_minute_utc;
            let after_start = minute >= window.start_minute_utc;
            let before_end = minute < window.end_minute_utc;
            let (matches, started_yesterday) = if wraps {
                (after_start || before_end, before_end)
            } else {
                (after_start && before_end, false)
            };
            if !matches {
                continue;
            }
            let start = if started_yesterday {
                at.date_naive().pred_opt()
            } else {
                Some(at.date_naive())
            };
            let Some(start) = start else {
                continue;
            };
            if window.days_of_week_utc.as_ref().is_some_and(|days| {
                !days.is_empty() && !days.contains(&start.weekday().num_days_from_sunday())
            }) {
                continue;
            }
            if peak.excluded_dates_utc.as_ref().is_some_and(|dates| {
                dates
                    .iter()
                    .any(|date| NaiveDate::parse_from_str(date, "%Y-%m-%d").ok() == Some(start))
            }) {
                continue;
            }
            return peak.multiplier;
        }
        1.0
    }
}

fn parse_time(input: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(input)
        .ok()
        .map(|time| time.with_timezone(&Utc))
        .or_else(|| {
            Some(
                NaiveDate::parse_from_str(input, "%Y-%m-%d")
                    .ok()?
                    .and_hms_opt(0, 0, 0)?
                    .and_utc(),
            )
        })
}
