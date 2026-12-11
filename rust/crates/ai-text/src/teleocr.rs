//! TeleOCR's fixed text task and structured-output helpers.

mod output;

use std::{
    fmt,
    num::NonZeroU32,
    sync::{Arc, Weak},
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    ai::{AiProvider, Block, Chat, Content, Message, Role},
    bond::Registry,
    http::{HttpError, ServiceError},
    middleware::validation::trim_coercion_whitespace,
    ocr::{Input, OcrProvider, OcrResult, Options, Page},
};

use crate::{InBandErrors, TextError, chat_provider, collect_chat};

pub use output::{OTSL_TOKENS, convert_otsl_to_html, format_formula};

pub const DEFAULT_TELEOCR_MODEL: &str = "StarDoc-AI/TeleOCR";
pub const DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS: u32 = 4096;
pub const TELEOCR_LAYOUT_IMAGE_SIZE: u32 = 1036;
pub const TELEOCR_SYSTEM_PROMPT: &str = "You are a helpful assistant.";
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Copy)]
pub enum Task {
    Text,
    Table,
    Formula,
    Code,
    Layout,
    DistortedLayout,
    ScientificFigure,
}

impl Task {
    pub const fn prompt(self) -> &'static str {
        match self {
            Self::Text => "Please output the text content from the image.",
            Self::Table => "This is the image of a table. Please output the table in OTSL format.",
            Self::Formula => {
                "Please write out the expression of the formula in the image using LaTeX format."
            }
            Self::Code => "The image contains a code snippet, please output the parsing result.",
            Self::Layout => "Analyze the image layout.",
            Self::DistortedLayout => "\nMulti-point Layout Segmentation Analysis.",
            Self::ScientificFigure => {
                "This is a scientific figure. Please extract the table implied by this figure."
            }
        }
    }
}

#[derive(Default)]
pub struct Config {
    pub provider: Option<Arc<dyn AiProvider>>,
    pub model: Option<String>,
    pub max_output_tokens: Option<NonZeroU32>,
}

pub enum Error {
    Transport(HttpError),
    Model {
        error_key: Option<String>,
    },
    Truncated {
        partial_text: String,
        max_output_tokens: u32,
    },
}

impl fmt::Debug for Error {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, output)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Transport(error) => error.fmt(output),
            Self::Model { .. } => output.write_str("The TeleOCR model returned an error"),
            Self::Truncated {
                max_output_tokens, ..
            } => {
                write!(
                    output,
                    "TeleOCR output reached the {max_output_tokens}-token limit; the transcription is truncated."
                )
            }
        }
    }
}

impl std::error::Error for Error {}

impl From<HttpError> for Error {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

pub struct TeleOcr {
    registry: Weak<Registry>,
    config: Config,
}

impl TeleOcr {
    pub fn new(registry: &Arc<Registry>, config: Config) -> Self {
        Self {
            registry: Arc::downgrade(registry),
            config,
        }
    }

    pub async fn recognize_text(&self, input: Input<'_>) -> Result<OcrResult, Error> {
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
        let model = self
            .config
            .model
            .clone()
            .or_else(|| {
                std::env::var("TELEOCR_MODEL")
                    .ok()
                    .filter(|name| !name.is_empty())
            })
            .unwrap_or_else(|| DEFAULT_TELEOCR_MODEL.to_owned());
        let max_tokens = self
            .config
            .max_output_tokens
            .map_or(DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS, NonZeroU32::get);
        let request = Chat {
            model: Some(model),
            temperature: Some(0.0),
            max_tokens: Some(max_tokens),
            system: Some(TELEOCR_SYSTEM_PROMPT.to_owned()),
            messages: vec![Message {
                role: Role::User,
                content: Content::Blocks(vec![
                    Block::Image {
                        media_type: input.mime_type.to_owned(),
                        data: STANDARD.encode(input.data),
                    },
                    Block::Text {
                        text: Task::Text.prompt().to_owned(),
                    },
                ]),
                reasoning: None,
            }],
            ..Chat::default()
        };
        let (text, usage) = collect_chat(provider.as_ref(), request, InBandErrors::PreserveKey)
            .await
            .map_err(|error| match error {
                TextError::ModelError { error_key } => Error::Model { error_key },
                _ => Error::Transport(HttpError::Unavailable),
            })?;
        let text = trim_coercion_whitespace(&text).to_owned();
        if usage.is_some_and(|usage| usage.output_tokens >= u64::from(max_tokens)) {
            return Err(Error::Truncated {
                partial_text: text,
                max_output_tokens: max_tokens,
            });
        }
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

#[async_trait]
impl OcrProvider for TeleOcr {
    fn name(&self) -> &'static str {
        "teleocr"
    }

    async fn recognize(&self, input: Input<'_>, options: &Options) -> Result<OcrResult, HttpError> {
        self.recognize_with_details(input, options)
            .await
            .map_err(|error| error.kind)
    }

    async fn recognize_with_details(
        &self,
        input: Input<'_>,
        _options: &Options,
    ) -> Result<OcrResult, ServiceError> {
        self.recognize_text(input)
            .await
            .map_err(|error| match error {
                Error::Transport(error) => error.into(),
                Error::Model { error_key } => ServiceError {
                    kind: HttpError::Unavailable,
                    error_key,
                    retry_after_seconds: None,
                },
                Error::Truncated { .. } => HttpError::InvalidResponse.into(),
            })
    }
}
