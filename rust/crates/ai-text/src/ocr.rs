//! Image transcription using a bonded multimodal provider.

use std::{
    num::NonZeroU32,
    sync::{Arc, Weak},
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    ai::{AiProvider, Block, Chat, Content, Message, Role},
    bond::Registry,
    http::{HttpError, ServiceError},
    ocr::{Input, OcrProvider, OcrResult, Options, Page},
};

use crate::{InBandErrors, TextError, chat_provider, collect_chat};

const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_OUTPUT_TOKENS: u32 = 32_000;
const PROMPT: &str = concat!(
    "You are an OCR engine. Transcribe EXACTLY the text visible in the image.\n",
    "- Output only recognized text: no commentary, no markdown fences, no preamble.\n",
    "- Preserve reading order (top to bottom, left to right) and original line breaks.\n",
    "- Transcribe text in its original language and script; do not translate.\n",
    "- Illegible text becomes a single \"?\" per unreadable word — never guess a plausible reading.\n",
    "- If the image contains no text, return an empty response.",
);

#[derive(Default)]
pub struct Config {
    pub provider: Option<Arc<dyn AiProvider>>,
    pub model: Option<String>,
    pub language: Option<String>,
    pub instructions: Option<String>,
    pub temperature: Option<f64>,
    pub max_output_tokens: Option<NonZeroU32>,
}

pub struct LlmOcr {
    registry: Weak<Registry>,
    config: Config,
}

impl LlmOcr {
    pub fn new(registry: &Arc<Registry>, config: Config) -> Result<Self, HttpError> {
        if config
            .temperature
            .is_some_and(|temperature| !temperature.is_finite())
            || config
                .max_output_tokens
                .is_some_and(|limit| limit.get() > MAX_OUTPUT_TOKENS)
        {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self {
            registry: Arc::downgrade(registry),
            config,
        })
    }
}

#[async_trait]
impl OcrProvider for LlmOcr {
    fn name(&self) -> &'static str {
        "llm"
    }

    async fn recognize(&self, input: Input<'_>, options: &Options) -> Result<OcrResult, HttpError> {
        self.recognize_with_details(input, options)
            .await
            .map_err(|error| error.kind)
    }

    async fn recognize_with_details(
        &self,
        input: Input<'_>,
        options: &Options,
    ) -> Result<OcrResult, ServiceError> {
        if input.data.is_empty() || !input.mime_type.starts_with("image/") {
            return Err(HttpError::InvalidRequest.into());
        }
        if input.data.len() > MAX_IMAGE_BYTES {
            return Err(HttpError::Rejected(413).into());
        }
        let provider = match &self.config.provider {
            Some(provider) => provider.clone(),
            None => {
                chat_provider(&self.registry, None).map_err(|_| HttpError::InvalidConfiguration)?
            }
        };
        let language = options
            .language
            .as_deref()
            .or(self.config.language.as_deref());
        if language
            .is_some_and(|language| language.len() > 128 || language.chars().any(char::is_control))
        {
            return Err(HttpError::InvalidRequest.into());
        }
        let max_tokens = self.config.max_output_tokens.map_or_else(
            || (input.data.len().div_ceil(2) as u32).clamp(1024, MAX_OUTPUT_TOKENS),
            NonZeroU32::get,
        );
        let chat = Chat {
            system: Some(system_prompt(self.config.instructions.as_deref())),
            stream: false,
            messages: vec![Message {
                role: Role::User,
                content: Content::Blocks(vec![
                    Block::Image {
                        media_type: input.mime_type.to_owned(),
                        data: STANDARD.encode(input.data),
                    },
                    Block::Text {
                        text: user_prompt(language),
                    },
                ]),
                reasoning: None,
            }],
            max_tokens: Some(max_tokens),
            temperature: self.config.temperature,
            model: self
                .config
                .model
                .as_ref()
                .filter(|model| !model.is_empty())
                .cloned(),
            ..Chat::default()
        };
        let (answer, _) = collect_chat(provider.as_ref(), chat, InBandErrors::PreserveKey)
            .await
            .map_err(|error| ServiceError {
                kind: HttpError::Unavailable,
                error_key: match error {
                    TextError::ModelError { error_key } => error_key,
                    _ => None,
                },
                retry_after_seconds: None,
            })?;
        let text = strip_fences(answer.trim_matches(|character: char| {
            character == '\u{feff}' || (character != '\u{85}' && character.is_whitespace())
        }))
        .to_owned();
        Ok(OcrResult {
            pages: vec![Page {
                page_number: 1,
                text: text.clone(),
                confidence: None,
            }],
            text,
        })
    }
}

/// Build the system instructions for one image transcription.
pub fn system_prompt(instructions: Option<&str>) -> String {
    match instructions.filter(|instructions| !instructions.is_empty()) {
        Some(extra) => format!("{PROMPT}\n- {extra}"),
        None => PROMPT.to_owned(),
    }
}

/// Build the instruction paired with the image, optionally with a language hint.
pub fn user_prompt(language: Option<&str>) -> String {
    const TEXT: &str = "Transcribe all text in this image.";
    match language.filter(|language| !language.is_empty()) {
        Some(language) => {
            format!(
                "{TEXT} The text is expected to be in \"{language}\" — transcribe it in that language."
            )
        }
        None => TEXT.to_owned(),
    }
}

fn strip_fences(text: &str) -> &str {
    let Some((label, body)) = text
        .strip_prefix("```")
        .and_then(|text| text.split_once('\n'))
    else {
        return text;
    };
    if label.bytes().all(|byte| byte.is_ascii_alphabetic()) {
        return body.strip_suffix("\n```").unwrap_or(text);
    }
    text
}
