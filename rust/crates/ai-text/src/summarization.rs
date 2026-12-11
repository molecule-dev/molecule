mod cache;
pub mod hosted;

use std::{
    borrow::Cow,
    sync::{Arc, LazyLock, Weak},
};

use async_trait::async_trait;
use molecule_api::{
    ai::{AiProvider, Chat, Role, Usage},
    bond::{Category, Registry},
    middleware::validation::{is_javascript_whitespace, trim_coercion_whitespace},
};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::{
    ProviderAccess, TextError, chat_provider, complete_final, message, resolve, set_named,
};

pub use cache::{CachedSummary, SummaryCache, SummaryOutcome, summarize_cached, summary_key};

pub const SUMMARIZATION: Category<dyn Summarizer> = Category::new("ai-summarization");

pub type SummarizationConfig = serde_json::Map<String, serde_json::Value>;

pub fn providers(registry: &Registry) -> ProviderAccess<'_, dyn Summarizer> {
    ProviderAccess::new(
        registry,
        SUMMARIZATION,
        "ai-summarization.error.noProvider",
        "AI summarization provider not configured. Bond an AI summarization provider first.",
    )
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SummaryFormat {
    #[default]
    Paragraph,
    Bullets,
    Tldr,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizeInput {
    pub text: String,
    pub max_length: Option<u32>,
    pub max_words: Option<u32>,
    pub sentences: Option<usize>,
    pub attempts: Option<u16>,
    pub format: Option<SummaryFormat>,
    pub focus: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    #[serde(skip)]
    pub cancellation: CancellationToken,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizeResult {
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub within_cap: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempts: Option<u16>,
}

#[async_trait]
pub trait Summarizer: Send + Sync {
    fn name(&self) -> &str;
    async fn summarize(&self, input: SummarizeInput) -> Result<SummarizeResult, TextError>;
}

pub fn set_provider(registry: &Registry, provider: Arc<dyn Summarizer>) {
    registry.bond(SUMMARIZATION, provider);
}

pub fn set_named_provider(registry: &Registry, name: &str, provider: Arc<dyn Summarizer>) {
    set_named(registry, SUMMARIZATION, name, provider);
}

pub fn get_provider(registry: &Registry, name: Option<&str>) -> Option<Arc<dyn Summarizer>> {
    resolve(registry, SUMMARIZATION, name)
}

pub fn has_provider(registry: &Registry, name: Option<&str>) -> bool {
    get_provider(registry, name).is_some()
}

pub fn get_all_providers(
    registry: &Registry,
) -> std::collections::BTreeMap<String, Arc<dyn Summarizer>> {
    registry.named(SUMMARIZATION)
}

pub fn require_provider(registry: &Registry) -> Result<Arc<dyn Summarizer>, TextError> {
    get_provider(registry, None).ok_or(TextError::MissingProvider)
}

pub enum ChatSource {
    Instance(Arc<dyn AiProvider>),
    Named(String),
}

#[derive(Default)]
pub struct LlmConfig {
    pub ai_provider: Option<ChatSource>,
    pub model: Option<String>,
}

pub struct Llm {
    registry: Weak<Registry>,
    config: LlmConfig,
}

impl Llm {
    pub fn new(registry: &Arc<Registry>, config: LlmConfig) -> Self {
        Self {
            registry: Arc::downgrade(registry),
            config,
        }
    }
}

#[async_trait]
impl Summarizer for Llm {
    fn name(&self) -> &str {
        "llm"
    }

    async fn summarize(&self, mut input: SummarizeInput) -> Result<SummarizeResult, TextError> {
        let ai = match &self.config.ai_provider {
            Some(ChatSource::Instance(provider)) => provider.clone(),
            configuration => {
                let configured = match configuration {
                    Some(ChatSource::Named(name)) => Some(name.as_str()),
                    _ => None,
                };
                let target = input
                    .provider
                    .as_deref()
                    .or(configured)
                    .filter(|name| !name.is_empty());
                chat_provider(&self.registry, target)?
            }
        };
        input.model = input.model.or_else(|| self.config.model.clone());
        let sentences = input
            .sentences
            .or_else(|| (input.format == Some(SummaryFormat::Tldr)).then_some(1));
        let cap = input.max_words.filter(|value| *value > 0);
        if cap.is_some() || sentences.is_some_and(|value| value > 0) {
            return capped(ai.as_ref(), input, sentences.unwrap_or(1), cap).await;
        }
        let params = Chat {
            system: Some(prompt(&input)),
            messages: vec![message(Role::User, input.text)],
            model: input.model,
            cancellation: input.cancellation,
            ..Chat::default()
        };
        let (text, usage) = complete_final(ai.as_ref(), params).await?;
        Ok(SummarizeResult {
            summary: trim_coercion_whitespace(&text).to_owned(),
            usage,
            within_cap: None,
            attempts: None,
        })
    }
}

fn prompt(input: &SummarizeInput) -> String {
    let shape = match input.format.unwrap_or_default() {
        SummaryFormat::Paragraph => "a concise paragraph",
        SummaryFormat::Bullets => "a concise bulleted list",
        SummaryFormat::Tldr => "a single-sentence TL;DR",
    };
    let mut lines = vec![format!(
        "You are an expert summarizer. Produce {shape} summary of the user's text."
    )];
    if let Some(length) = input.max_length.filter(|length| *length > 0) {
        lines.push(format!("Keep it to roughly {length} words max."));
    }
    if let Some(focus) = input.focus.as_deref().filter(|focus| !focus.is_empty()) {
        lines.push(format!("Focus on: {focus}"));
    }
    lines.push("Return only the summary, with no preamble, labels, or commentary.".to_owned());
    lines.join("\n")
}

async fn capped(
    ai: &dyn AiProvider,
    input: SummarizeInput,
    max_sentences: usize,
    word_cap: Option<u32>,
) -> Result<SummarizeResult, TextError> {
    let attempts = input.attempts.unwrap_or(3).max(1);
    let shape = if max_sentences == 1 {
        "one sentence".to_owned()
    } else {
        format!("at most {max_sentences} sentences")
    };
    let target = word_cap.map_or_else(String::new, |cap| {
        let target = ((u64::from(cap) * 7 + 5) / 10).max(5);
        format!(" of about {target} words (never more than {cap})")
    });
    let maximum = word_cap.map_or_else(String::new, |cap| format!(" of at most {cap} words"));
    let mut system = format!(
        "Summarize the user's text in {shape}{target}, stating what the text does or says."
    );
    if let Some(focus) = input.focus.as_deref().filter(|focus| !focus.is_empty()) {
        system.push_str(&format!("\nFocus on: {focus}"));
    }
    system
        .push_str("\nReply with the summary only: no preamble, no label, no quotes, no markdown.");
    let mut params = Chat {
        messages: vec![message(Role::User, input.text)],
        system: Some(system),
        model: input.model,
        max_tokens: Some(word_cap.unwrap_or(60).saturating_mul(16).max(2048)),
        cancellation: input.cancellation,
        ..Chat::default()
    };
    let mut candidates = Vec::new();
    let mut usage = None;
    for attempt in 1..=attempts {
        let (text, tokens) = complete_final(ai, params.clone()).await?;
        usage = add_usage(usage, tokens);
        let cleaned = clean_summary(&text);
        let kept = first_sentences(&cleaned, max_sentences);
        if meets_cap(&kept, word_cap) {
            return Ok(result(kept.into_owned(), true, attempt, usage));
        }
        if !kept.is_empty() {
            candidates.push(kept.to_string());
        }
        let instruction = if kept.is_empty() {
            format!("Reply with the summary only, as {shape}{maximum}.")
        } else {
            format!(
                "That is {} words. Rewrite it as {shape}{maximum}, ending with a full stop. Reply with the summary only.",
                count_words(&kept)
            )
        };
        let previous = if cleaned.is_empty() {
            "(no answer)".to_owned()
        } else {
            cleaned
        };
        params.messages.push(message(Role::Assistant, previous));
        params.messages.push(message(Role::User, instruction));
    }
    for candidate in &candidates {
        let first = first_sentences(candidate, 1);
        if meets_cap(&first, word_cap) {
            return Ok(result(first.into_owned(), true, attempts, usage));
        }
    }
    let shortest = candidates
        .into_iter()
        .min_by_key(|text| count_words(text))
        .ok_or(TextError::NoSummary)?;
    Ok(result(shortest, false, attempts, usage))
}

fn result(
    summary: String,
    within_cap: bool,
    attempts: u16,
    usage: Option<Usage>,
) -> SummarizeResult {
    SummarizeResult {
        summary,
        usage,
        within_cap: Some(within_cap),
        attempts: Some(attempts),
    }
}

fn add_usage(total: Option<Usage>, next: Option<Usage>) -> Option<Usage> {
    match (total, next) {
        (Some(mut total), Some(next)) => {
            total.input_tokens = total.input_tokens.saturating_add(next.input_tokens);
            total.output_tokens = total.output_tokens.saturating_add(next.output_tokens);
            Some(total)
        }
        (left, right) => left.or(right),
    }
}

pub fn count_words(text: &str) -> usize {
    text.split(is_javascript_whitespace)
        .filter(|word| !word.is_empty())
        .count()
}

pub fn clean_summary(text: &str) -> String {
    static THINK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)<think(?:ing)?>.*?</think(?:ing)?>").unwrap());
    static LABEL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:\*\*)?(?:tl;? ?dr|summary)(?:\*\*)? *[:\-–—] *").unwrap()
    });
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"^(\*\*|__|["“'‘])+"#).unwrap());
    static SUFFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(\*\*|__|["”'’])+$"#).unwrap());
    static EMPHASIS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(^|[ (])[*_]([^*_ ][^*_]*?)[*_]").unwrap());
    static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\]]+)\]\([^)]*\)").unwrap());
    static MARKUP: LazyLock<[Regex; 3]> = LazyLock::new(|| {
        [
            Regex::new(r"`([^`]*)`").unwrap(),
            Regex::new(r"\*\*([^*]+)\*\*").unwrap(),
            Regex::new(r"__([^_]+)__").unwrap(),
        ]
    });
    let no_thought = THINK.replace_all(text, "");
    let normalized = no_thought
        .split(is_javascript_whitespace)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let unlabeled = LABEL.replace(&normalized, "");
    let unwrapped = PREFIX.replace(&unlabeled, "");
    let mut cleaned = SUFFIX.replace(&unwrapped, "").into_owned();
    for pattern in MARKUP.iter() {
        cleaned = pattern.replace_all(&cleaned, "$1").into_owned();
    }
    let emphasized = EMPHASIS.replace_all(&cleaned, |groups: &regex_lite::Captures<'_>| {
        let matched = groups.get(0).expect("the whole emphasis match");
        let tail = cleaned[matched.end()..].chars().next();
        if tail.is_none_or(|value| {
            is_javascript_whitespace(value)
                || matches!(value, ')' | '.' | ',' | ';' | ':' | '!' | '?')
        }) {
            format!("{}{}", &groups[1], &groups[2])
        } else {
            matched.as_str().to_owned()
        }
    });
    let links_removed = LINK.replace_all(&emphasized, "$1");
    let output = links_removed.replace('`', "");
    trim_coercion_whitespace(&output).to_owned()
}

/// Returns the leading run of complete sentences, up to the requested count.
pub fn first_sentences(text: &str, count: usize) -> Cow<'_, str> {
    if count == 0 {
        return Cow::Borrowed("");
    }
    let mut start = 0;
    let mut parts = Vec::new();
    for (index, character) in text.char_indices() {
        if index < start
            || !is_javascript_whitespace(character)
            || !has_terminal(&text[start..index])
        {
            continue;
        }
        let after = text[index..].trim_start_matches(is_javascript_whitespace);
        let next = after
            .strip_prefix(['"', '\'', '(', '“', '‘'])
            .unwrap_or(after)
            .chars()
            .next();
        if next.is_none_or(|value| !(value.is_ascii_uppercase() || value.is_ascii_digit())) {
            continue;
        }
        parts.push(&text[start..index]);
        start = text.len() - after.len();
        if parts.len() == count {
            break;
        }
    }
    if parts.len() < count && has_terminal(&text[start..]) {
        parts.push(&text[start..]);
    }
    match parts.as_slice() {
        [] => Cow::Borrowed(""),
        [single] => Cow::Borrowed(single),
        _ => Cow::Owned(parts.join(" ")),
    }
}

fn has_terminal(text: &str) -> bool {
    text.trim_end_matches(['"', '\'', ')', ']', '”', '’'])
        .ends_with(['.', '!', '?'])
}

pub fn meets_cap(text: &str, cap: Option<u32>) -> bool {
    const FUNCTION_WORDS: &str = "a an the and or but nor of to in on at by for with from into onto as than that which who whose whom is are was were be been its their his her our your my each every this these those so if then";
    if !has_terminal(text)
        || cap
            .filter(|cap| *cap > 0)
            .is_some_and(|cap| count_words(text) > cap as usize)
    {
        return false;
    }
    text.trim_end_matches(['.', '!', '?', '"', '\'', ')', ']', '”', '’'])
        .rsplit(is_javascript_whitespace)
        .next()
        .is_some_and(|last| {
            !last.is_empty()
                && !FUNCTION_WORDS
                    .split_ascii_whitespace()
                    .any(|word| word.eq_ignore_ascii_case(last))
        })
}
