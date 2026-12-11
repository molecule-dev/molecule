//! Classification and summarization using the application's registered chat providers.

pub mod classification;
pub mod composer;
pub mod extraction;
pub mod ocr;
pub mod summarization;
pub mod teleocr;
pub mod translation;

use std::{
    fmt,
    sync::{Arc, Weak},
};

use futures_util::StreamExt;
use molecule_api::{
    ai::{AI, AiProvider, Chat, ChatError, Content, Event, Message, Role, Usage},
    bond::{AlreadyBonded, Category, Registry},
    http::HttpError,
    i18n::{TranslateOptions, translate},
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TextError {
    MissingProvider,
    ProviderNotConfigured(String),
    MissingChatProvider,
    MissingLabels,
    InvalidScores,
    InvalidExtraction,
    Cancelled,
    ProviderFailed,
    ModelError {
        error_key: Option<String>,
    },
    OutputTooLarge,
    NoSummary,
    Cache,
    Transport(HttpError),
    Service {
        status: u16,
        error_key: Option<String>,
        retry_after_seconds: Option<u64>,
    },
}

impl fmt::Display for TextError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(match self {
            Self::MissingProvider => "AI text provider is not bonded",
            Self::ProviderNotConfigured(message) => message,
            Self::MissingChatProvider => "AI chat provider is not bonded",
            Self::MissingLabels => "Classification requires a non-empty labels array",
            Self::InvalidScores => "Could not parse a JSON scores object from the model output",
            Self::InvalidExtraction => "Document extraction requires distinct, nonempty field names and a finite temperature",
            Self::Cancelled => "AI text request cancelled",
            Self::ProviderFailed => "AI chat provider could not complete the request",
            Self::ModelError { .. } => "The AI model returned an error",
            Self::OutputTooLarge => "AI chat response exceeded the text output limit",
            Self::NoSummary => "AI chat provider returned no usable summary",
            Self::Cache => "Could not read or write the summary cache",
            Self::Transport(error) => return fmt::Display::fmt(error, output),
            Self::Service { status, .. } => {
                return write!(
                    output,
                    "Molecule hosted summarization returned HTTP {status}"
                );
            }
        })
    }
}

impl std::error::Error for TextError {}

/// Scoped access to the singleton and named providers for a text operation.
pub struct ProviderAccess<'a, T: ?Sized + 'static> {
    registry: &'a Registry,
    category: Category<T>,
    missing_key: &'static str,
    missing_message: &'static str,
}

impl<'a, T: ?Sized + Send + Sync + 'static> ProviderAccess<'a, T> {
    fn new(
        registry: &'a Registry,
        category: Category<T>,
        missing_key: &'static str,
        missing_message: &'static str,
    ) -> Self {
        registry.expect_bond(category);
        Self {
            registry,
            category,
            missing_key,
            missing_message,
        }
    }

    pub fn set_provider(&self, provider: Arc<T>) -> Result<(), AlreadyBonded> {
        self.registry.register(self.category, provider).map(|_| ())
    }

    pub fn set_named_provider(&self, name: &str, provider: Arc<T>) -> Result<(), AlreadyBonded> {
        self.registry
            .register_named(self.category, name, provider.clone())?;
        self.registry.get_or_bond(self.category, provider);
        Ok(())
    }

    pub fn provider(&self) -> Option<Arc<T>> {
        resolve(self.registry, self.category, None)
    }

    pub fn provider_by_name(&self, name: &str) -> Option<Arc<T>> {
        self.registry.get_named(self.category, name)
    }

    pub fn named_providers(&self) -> Vec<(String, Arc<T>)> {
        self.registry.named_in_order(self.category)
    }

    pub fn has_provider(&self, name: Option<&str>) -> bool {
        resolve(self.registry, self.category, name).is_some()
    }

    pub fn require_provider(&self) -> Result<Arc<T>, TextError> {
        self.provider().ok_or_else(|| {
            TextError::ProviderNotConfigured(translate(
                self.registry,
                self.missing_key,
                None,
                TranslateOptions {
                    default_value: Some(self.missing_message),
                    ..TranslateOptions::default()
                },
            ))
        })
    }
}

fn set_named<T: ?Sized + Send + Sync + 'static>(
    registry: &Registry,
    category: Category<T>,
    name: &str,
    provider: Arc<T>,
) {
    registry.bond_named(category, name, provider.clone());
    registry.get_or_bond(category, provider);
}

fn resolve<T: ?Sized + Send + Sync + 'static>(
    registry: &Registry,
    category: Category<T>,
    name: Option<&str>,
) -> Option<Arc<T>> {
    if let Some(name) = name.filter(|name| !name.is_empty()) {
        return registry.get_named(category, name);
    }
    registry.get(category).or_else(|| {
        let mut named = registry.named_in_order(category).into_iter();
        let (_, only) = named.next()?;
        named.next().is_none().then_some(only)
    })
}

fn chat_provider(
    registry: &Weak<Registry>,
    name: Option<&str>,
) -> Result<Arc<dyn AiProvider>, TextError> {
    let registry = registry.upgrade().ok_or(TextError::MissingChatProvider)?;
    resolve(&registry, AI, name).ok_or(TextError::MissingChatProvider)
}

fn message(role: Role, content: impl Into<String>) -> Message {
    Message {
        role,
        content: Content::Text(content.into()),
        reasoning: None,
    }
}

async fn complete(
    provider: &dyn AiProvider,
    mut params: Chat,
) -> Result<(String, Option<Usage>), TextError> {
    params.stream = false;
    collect_chat(provider, params, InBandErrors::Fail).await
}

async fn complete_final(
    provider: &dyn AiProvider,
    mut params: Chat,
) -> Result<(String, Option<Usage>), TextError> {
    params.stream = false;
    collect_chat_usage(
        provider,
        params,
        InBandErrors::Fail,
        UsageSelection::FinalOnly,
    )
    .await
}

enum InBandErrors {
    Fail,
    Ignore,
    PreserveKey,
}

#[derive(Clone, Copy, PartialEq)]
enum UsageSelection {
    MostComplete,
    FinalOnly,
}

async fn collect_chat(
    provider: &dyn AiProvider,
    params: Chat,
    in_band_errors: InBandErrors,
) -> Result<(String, Option<Usage>), TextError> {
    collect_chat_usage(
        provider,
        params,
        in_band_errors,
        UsageSelection::MostComplete,
    )
    .await
}

async fn collect_chat_usage(
    provider: &dyn AiProvider,
    params: Chat,
    in_band_errors: InBandErrors,
    usage_selection: UsageSelection,
) -> Result<(String, Option<Usage>), TextError> {
    const MAX_TEXT_BYTES: usize = 1024 * 1024;
    let cancel = params.cancellation.clone();
    if cancel.is_cancelled() {
        return Err(TextError::Cancelled);
    }
    let mut stream = provider.chat(params);
    let mut text = String::new();
    let mut usage: Option<Usage> = None;
    loop {
        let event = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(TextError::Cancelled),
            event = stream.next() => event,
        };
        match event {
            None => return Ok((text, usage)),
            Some(Ok(Event::Text { content })) => {
                if text.len().saturating_add(content.len()) > MAX_TEXT_BYTES {
                    return Err(TextError::OutputTooLarge);
                }
                text.push_str(&content);
            }
            Some(Ok(Event::Usage { .. })) if usage_selection == UsageSelection::FinalOnly => {}
            Some(Ok(Event::Done {
                usage: reported, ..
            })) if usage_selection == UsageSelection::FinalOnly => {
                usage = Some(reported);
            }
            Some(Ok(
                Event::Usage { usage: reported }
                | Event::Done {
                    usage: reported, ..
                },
            )) => {
                if usage
                    .as_ref()
                    .is_none_or(|current| reported.output_tokens >= current.output_tokens)
                {
                    usage = Some(reported);
                }
            }
            Some(Ok(Event::Error { error_key, .. })) => match in_band_errors {
                InBandErrors::Fail => return Err(TextError::ProviderFailed),
                InBandErrors::Ignore => {}
                InBandErrors::PreserveKey => return Err(TextError::ModelError { error_key }),
            },
            Some(Err(ChatError::Transport(_))) => {
                return Err(TextError::ProviderFailed);
            }
            Some(Err(ChatError::Cancelled)) => return Err(TextError::Cancelled),
            Some(Ok(_)) => {}
        }
    }
}

fn parse_object<T: serde::de::DeserializeOwned>(text: &str) -> Option<T> {
    if let Ok(value) = serde_json::from_str(text) {
        return Some(value);
    }
    let fenced = text
        .split_once("```")
        .and_then(|(_, remaining)| remaining.split_once("```"))
        .map(|(body, _)| body);
    for region in fenced.into_iter().chain(std::iter::once(text)) {
        for (offset, _) in region.match_indices('{').take(32) {
            if let Some(Ok(value)) = serde_json::Deserializer::from_str(&region[offset..])
                .into_iter::<T>()
                .next()
            {
                return Some(value);
            }
        }
    }
    None
}

fn parse_wrapped_object<T: serde::de::DeserializeOwned>(raw: &str) -> Option<T> {
    let fenced = raw
        .split_once("```")
        .and_then(|(_, remaining)| remaining.split_once("```"))
        .map(|(body, _)| body);
    let text = fenced.unwrap_or(raw).trim();
    let object_start = text.find('{');
    if text
        .find('[')
        .is_some_and(|array| object_start.is_none_or(|object| array < object))
    {
        return None;
    }
    let (start, end) = (object_start?, text.rfind('}')?);
    serde_json::from_str(text.get(start..=end)?).ok()
}
