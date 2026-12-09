//! Structured AI moderation and educational quiz pipelines.

pub mod moderation;
pub mod quiz;

use std::{fmt, sync::LazyLock};

use futures_util::StreamExt;
use molecule_api::{
    ai::{AiProvider, Chat, Content, Event, Message, Role, provider},
    bond::Registry,
};
use regex_lite::Regex;
use serde::{Serialize, de::DeserializeOwned};

const MAX_INPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;

static FENCED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)\x60\x60\x60(?:json)?\s*(.*?)\x60\x60\x60")
        .expect("static JSON fence pattern")
});

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Error {
    MissingProvider,
    ProviderFailed,
    InvalidInput,
    InvalidOutput,
    SizeLimit,
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::MissingProvider => "AI pipeline requires a bonded chat provider",
            Self::ProviderFailed => "AI pipeline provider could not complete the request",
            Self::InvalidInput => "invalid AI pipeline input",
            Self::InvalidOutput => "AI pipeline returned malformed output",
            Self::SizeLimit => "AI pipeline input or output exceeded its size limit",
        })
    }
}

impl std::error::Error for Error {}

async fn collect_chat(
    registry: &Registry,
    prompt: String,
    model: Option<String>,
    temperature: f64,
    in_band_errors: InBandErrors,
) -> Result<String, Error> {
    if prompt.len() > MAX_INPUT_BYTES {
        return Err(Error::SizeLimit);
    }
    let provider = provider(registry, None).ok_or(Error::MissingProvider)?;
    collect_chat_from_provider(
        provider.as_ref(),
        prompt,
        model,
        temperature,
        in_band_errors,
    )
    .await
}

enum InBandErrors {
    Fail,
    Ignore,
}

async fn collect_chat_from_provider(
    provider: &dyn AiProvider,
    prompt: String,
    model: Option<String>,
    temperature: f64,
    in_band_errors: InBandErrors,
) -> Result<String, Error> {
    if prompt.len() > MAX_INPUT_BYTES {
        return Err(Error::SizeLimit);
    }
    let mut events = provider.chat(Chat {
        messages: vec![Message {
            role: Role::User,
            content: Content::Text(prompt),
            reasoning: None,
        }],
        model,
        temperature: Some(temperature),
        ..Chat::default()
    });
    let mut output = String::new();
    while let Some(event) = events.next().await {
        match event {
            Ok(Event::Text { content }) => {
                if output.len().saturating_add(content.len()) > MAX_OUTPUT_BYTES {
                    return Err(Error::SizeLimit);
                }
                output.push_str(&content);
            }
            Err(_) => return Err(Error::ProviderFailed),
            Ok(Event::Error { .. }) if matches!(in_band_errors, InBandErrors::Fail) => {
                return Err(Error::ProviderFailed);
            }
            _ => {}
        }
    }
    Ok(output)
}

fn model_json<T: DeserializeOwned>(answer: &str) -> Result<T, Error> {
    let body = FENCED
        .captures(answer)
        .and_then(|captures| captures.get(1))
        .map_or(answer, |capture| capture.as_str())
        .trim();
    if let Ok(payload) = serde_json::from_str(body) {
        return Ok(payload);
    }
    let open = body.find(['{', '[']).ok_or(Error::InvalidOutput)?;
    let close = if body.as_bytes()[open] == b'{' {
        '}'
    } else {
        ']'
    };
    let end = body
        .rfind(close)
        .filter(|end| *end > open)
        .ok_or(Error::InvalidOutput)?;
    serde_json::from_str(&body[open..=end]).map_err(|_| Error::InvalidOutput)
}
