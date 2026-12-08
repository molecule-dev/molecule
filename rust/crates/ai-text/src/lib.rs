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
    bond::{Category, Registry},
    http::HttpError,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TextError {
    MissingProvider,
    MissingChatProvider,
    MissingLabels,
    InvalidScores,
    InvalidExtraction,
    Cancelled,
    ProviderFailed,
    OutputTooLarge,
    NoSummary,
    Cache,
    Transport(HttpError),
    Service {
        status: u16,
        error_key: Option<String>,
    },
}

impl fmt::Display for TextError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(match self {
            Self::MissingProvider => "AI text provider is not bonded",
            Self::MissingChatProvider => "AI chat provider is not bonded",
            Self::MissingLabels => "Classification requires a non-empty labels array",
            Self::InvalidScores => "Could not parse a JSON scores object from the model output",
            Self::InvalidExtraction => "Document extraction requires distinct, nonempty field names and a finite temperature",
            Self::Cancelled => "AI text request cancelled",
            Self::ProviderFailed => "AI chat provider could not complete the request",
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
    const MAX_TEXT_BYTES: usize = 1024 * 1024;
    params.stream = false;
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
            Some(Ok(Event::Error { .. }) | Err(ChatError::Transport(_))) => {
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
