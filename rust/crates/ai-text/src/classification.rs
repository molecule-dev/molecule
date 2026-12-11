use std::{
    collections::BTreeMap,
    sync::{Arc, Weak},
};

use async_trait::async_trait;
use molecule_api::{
    ai::{Chat, Role, Usage},
    bond::{Category, Registry},
    middleware::validation::{coerce_number, trim_coercion_whitespace},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json::value::RawValue;
use tokio_util::sync::CancellationToken;

use crate::{
    InBandErrors, ProviderAccess, TextError, UsageSelection, chat_provider, collect_chat_usage,
    message, resolve, set_named,
};

pub const CLASSIFICATION: Category<dyn Classifier> = Category::new("ai-classification");

pub type ClassificationConfig = serde_json::Map<String, Value>;

pub fn providers(registry: &Registry) -> ProviderAccess<'_, dyn Classifier> {
    ProviderAccess::new(
        registry,
        CLASSIFICATION,
        "ai-classification.error.noProvider",
        "AI classification provider not configured. Bond an ai-classification provider first.",
    )
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifyInput {
    pub text: String,
    pub labels: Vec<String>,
    #[serde(default)]
    pub multi_label: bool,
    pub instructions: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    #[serde(skip)]
    pub cancellation: CancellationToken,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct LabelScore {
    pub label: String,
    pub score: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ClassifyResult {
    pub labels: Vec<LabelScore>,
    pub top: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
}

#[async_trait]
pub trait Classifier: Send + Sync {
    fn name(&self) -> &str;
    async fn classify(&self, input: ClassifyInput) -> Result<ClassifyResult, TextError>;
}

pub fn set_provider(registry: &Registry, provider: Arc<dyn Classifier>) {
    registry.bond(CLASSIFICATION, provider);
}

pub fn set_named_provider(registry: &Registry, name: &str, provider: Arc<dyn Classifier>) {
    set_named(registry, CLASSIFICATION, name, provider);
}

pub fn get_provider(registry: &Registry, name: Option<&str>) -> Option<Arc<dyn Classifier>> {
    resolve(registry, CLASSIFICATION, name)
}

pub fn has_provider(registry: &Registry, name: Option<&str>) -> bool {
    get_provider(registry, name).is_some()
}

pub fn get_all_providers(registry: &Registry) -> BTreeMap<String, Arc<dyn Classifier>> {
    registry.named(CLASSIFICATION)
}

pub fn require_provider(registry: &Registry) -> Result<Arc<dyn Classifier>, TextError> {
    get_provider(registry, None).ok_or(TextError::MissingProvider)
}

pub struct Llm {
    registry: Weak<Registry>,
}

impl Llm {
    pub fn new(registry: &Arc<Registry>) -> Self {
        Self {
            registry: Arc::downgrade(registry),
        }
    }
}

#[async_trait]
impl Classifier for Llm {
    fn name(&self) -> &str {
        "llm"
    }

    async fn classify(&self, input: ClassifyInput) -> Result<ClassifyResult, TextError> {
        if input.labels.is_empty() {
            return Err(TextError::MissingLabels);
        }
        let provider = chat_provider(
            &self.registry,
            input.provider.as_deref().filter(|name| !name.is_empty()),
        )?;
        let instructions = match input.multi_label {
            true => "Multiple labels may apply; score each label independently.",
            false => {
                "Exactly one label best applies; give the single best label the highest score."
            }
        };
        let mut system = vec![
            "You are a strict text classifier.".to_owned(),
            "Classify the text against ONLY the provided candidate labels — never invent new labels.".to_owned(),
            instructions.to_owned(),
        ];
        if let Some(guidance) = input.instructions.filter(|guidance| !guidance.is_empty()) {
            system.push(format!("Additional guidance: {guidance}"));
        }
        system.push(
            concat!(
                "Respond with ONLY a JSON object of the form {\"scores\": {\"<label>\": ",
                "<number between 0 and 1>, ...}} that includes EVERY candidate label. ",
                "No preamble, no explanation, no code fences.",
            )
            .to_owned(),
        );
        let labels = serde_json::to_string(&input.labels).expect("string array serializes");
        let user = format!(
            "Candidate labels: {labels}\n\nText to classify:\n{}",
            input.text
        );
        let (text, usage) = collect_chat_usage(
            provider.as_ref(),
            Chat {
                messages: vec![message(Role::User, user)],
                system: Some(system.join("\n")),
                temperature: Some(0.0),
                model: input.model,
                stream: false,
                cancellation: input.cancellation,
                ..Chat::default()
            },
            InBandErrors::Fail,
            UsageSelection::FinalOnly,
        )
        .await?;
        normalize(&text, input.labels, usage)
    }
}

fn normalize(
    source: &str,
    candidates: Vec<String>,
    usage: Option<Usage>,
) -> Result<ClassifyResult, TextError> {
    let source = fenced_payload(source).unwrap_or(source);
    let start = source.find('{').ok_or(TextError::InvalidScores)?;
    let mut parsed = serde_json::Deserializer::from_str(&source[start..])
        .into_iter::<BTreeMap<String, Box<RawValue>>>()
        .next()
        .ok_or(TextError::InvalidScores)?
        .map_err(|_| TextError::InvalidScores)?;
    let scores = parsed.remove("scores").ok_or(TextError::InvalidScores)?;
    let scores: BTreeMap<String, Box<RawValue>> =
        serde_json::from_str(scores.get()).map_err(|_| TextError::InvalidScores)?;
    let mut labels: Vec<_> = candidates
        .into_iter()
        .map(|label| {
            let score = scores
                .get(&label)
                .and_then(|value| serde_json::from_str(value.get()).ok())
                .as_ref()
                .map_or(0.0, score_value);
            LabelScore { label, score }
        })
        .collect();
    labels.sort_by(|left, right| right.score.total_cmp(&left.score));
    let top = labels[0].label.clone();
    Ok(ClassifyResult { labels, top, usage })
}

fn fenced_payload(source: &str) -> Option<&str> {
    let (_, tail) = source.split_once("```")?;
    let (payload, _) = tail.split_once("```")?;
    let payload = match payload.get(..4) {
        Some(language) if language.eq_ignore_ascii_case("json") => &payload[4..],
        _ => payload,
    };
    let payload = trim_coercion_whitespace(payload);
    (!payload.is_empty()).then_some(payload)
}

fn score_value(value: &Value) -> f64 {
    let number = coerce_number(value);
    if number.is_finite() {
        number.clamp(0.0, 1.0) + 0.0
    } else {
        0.0
    }
}
