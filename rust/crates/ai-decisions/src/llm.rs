use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use futures_util::StreamExt;
use indexmap::IndexMap;
use molecule_api::{
    ai::{AI, AiProvider, Block, Chat, ChatError, Content, Event, Message, Role},
    ai_decisions::{DecisionError, DecisionsProvider, Input, Outcome, Question, State, Usage},
    bond::Registry,
    http::HttpError,
};
use serde_json::Value;
use tokio::time::timeout;

use super::wire::{decode_llm, validate_options, validate_questions};

const SYSTEM: &str = "You answer typed questions about a piece of state with calibrated probabilities.\nUse ONLY the given option keys and level indexes. Probabilities within one question sum to 1.\nRespond with ONLY one JSON object mapping every question id to its answer object. No prose, no code fences.";
const MAX_PROMPT_BYTES: usize = 512 * 1024;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 128 * 1024;

#[derive(Default)]
pub enum ChatSource {
    #[default]
    Default,
    Named(String),
    Direct(Arc<dyn AiProvider>),
}

pub struct LlmOptions {
    pub source: ChatSource,
    pub model: Option<String>,
    pub temperature: Option<f64>,
    pub timeout: Duration,
}

impl Default for LlmOptions {
    fn default() -> Self {
        Self {
            source: ChatSource::Default,
            model: None,
            temperature: None,
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct Llm {
    registry: Arc<Registry>,
    options: LlmOptions,
}

impl Llm {
    pub fn new(registry: Arc<Registry>, options: LlmOptions) -> Result<Self, DecisionError> {
        if options.timeout.is_zero()
            || options
                .temperature
                .is_some_and(|value| !(0.0..=2.0).contains(&value))
        {
            return Err(DecisionError::Configuration);
        }
        validate_options(None, options.model.as_deref())?;
        Ok(Self { registry, options })
    }

    fn provider(&self) -> Result<Arc<dyn AiProvider>, DecisionError> {
        match &self.options.source {
            ChatSource::Default => self.registry.get(AI),
            ChatSource::Named(name) => self.registry.get_named(AI, name),
            ChatSource::Direct(provider) => Some(provider.clone()),
        }
        .ok_or(DecisionError::MissingProvider)
    }
}

#[async_trait]
impl DecisionsProvider for Llm {
    fn name(&self) -> &str {
        "llm"
    }

    async fn decide(&self, input: Input) -> Result<Outcome, DecisionError> {
        let model = input.model.clone().or_else(|| self.options.model.clone());
        validate_options(input.min_confidence, model.as_deref())?;
        validate_questions(&input.questions)?;
        let content = prompt(&input)?;
        let provider = self.provider()?;
        let cancellation = input.cancellation.unwrap_or_default();
        let params = Chat {
            messages: vec![Message {
                role: Role::User,
                content,
                reasoning: None,
            }],
            system: Some(SYSTEM.to_owned()),
            model,
            temperature: self.options.temperature,
            stream: false,
            cancellation: cancellation.clone(),
            ..Chat::default()
        };
        let (text, usage) = tokio::select! {
            biased;
            () = cancellation.cancelled() => return Err(DecisionError::Cancelled),
            result = timeout(self.options.timeout, complete(&*provider, params)) => result.map_err(|_| HttpError::TimedOut)??,
        };
        let raw = extract_json_object(&text).ok_or(DecisionError::InvalidAnswer)?;
        let answers: IndexMap<String, Value> =
            serde_json::from_str(raw).map_err(|_| DecisionError::InvalidAnswer)?;
        Ok(Outcome {
            answers: decode_llm(&input.questions, &answers, input.min_confidence)?,
            model: None,
            usage,
        })
    }
}

fn describe_question(id: &str, question: &Question) -> Result<String, DecisionError> {
    let quoted_id = serde_json::to_string(id).map_err(|_| DecisionError::InvalidQuestions)?;
    match question {
        Question::Choice {
            instructions,
            criteria,
        } => {
            let mut opts = Vec::with_capacity(criteria.len());
            for (key, description) in criteria {
                let quoted_key =
                    serde_json::to_string(key).map_err(|_| DecisionError::InvalidQuestions)?;
                opts.push(format!("    - {quoted_key}: {description}"));
            }
            Ok(format!(
                "- {quoted_id} (pick exactly one option): {instructions}\n  Options:\n{}\n  Answer: {{\"probabilities\": {{<every option key>: <0..1>}}}}",
                opts.join("\n")
            ))
        }
        Question::Score {
            instructions,
            criteria,
        } => {
            let levels = criteria
                .iter()
                .enumerate()
                .map(|(index, description)| format!("    {index}: {description}"))
                .collect::<Vec<_>>()
                .join("\n");
            Ok(format!(
                "- {quoted_id} (rate on an ordered scale, lowest first): {instructions}\n  Levels:\n{levels}\n  Answer: {{\"probabilities\": [<one 0..1 per level, in order>]}}"
            ))
        }
        Question::YesNo {
            instructions,
            criteria,
        } => {
            let yes = criteria
                .as_ref()
                .and_then(|c| c.yes.as_deref())
                .filter(|v| !v.is_empty())
                .map(|v| format!(" Yes means: {v}."))
                .unwrap_or_default();
            let no = criteria
                .as_ref()
                .and_then(|c| c.no.as_deref())
                .filter(|v| !v.is_empty())
                .map(|v| format!(" No means: {v}."))
                .unwrap_or_default();
            Ok(format!(
                "- {quoted_id} (how likely is this statement true): {instructions}{yes}{no}\n  Answer: {{\"probability\": <0..1>}}"
            ))
        }
    }
}

fn prompt(input: &Input) -> Result<Content, DecisionError> {
    let state = match &input.state {
        State::Text(text) => text.clone(),
        value => serde_json::to_string(value).map_err(|_| DecisionError::RequestTooLarge)?,
    };
    let described = input
        .questions
        .iter()
        .map(|(id, question)| describe_question(id, question))
        .collect::<Result<Vec<_>, _>>()?
        .join("\n");
    if state.len().saturating_add(described.len()) > MAX_PROMPT_BYTES {
        return Err(DecisionError::RequestTooLarge);
    }
    let image_note = if input.images.is_empty() {
        String::new()
    } else {
        format!(
            "\n\nThe {} attached image(s) are part of the state.",
            input.images.len()
        )
    };
    let text = format!("State:\n{state}{image_note}\n\nQuestions:\n{described}");
    if input.images.is_empty() {
        return Ok(Content::Text(text));
    }
    let total_bytes = input.images.iter().fold(0usize, |total, image| {
        total.saturating_add(image.data.len())
    });
    if total_bytes > MAX_IMAGE_BYTES || input.images.len() > 8 {
        return Err(DecisionError::RequestTooLarge);
    }
    let mut blocks = input
        .images
        .iter()
        .map(|image| Block::Image {
            media_type: image.mime_type.clone(),
            data: image.data.clone(),
        })
        .collect::<Vec<_>>();
    blocks.push(Block::Text { text });
    Ok(Content::Blocks(blocks))
}

async fn complete(
    provider: &dyn AiProvider,
    params: Chat,
) -> Result<(String, Option<Usage>), DecisionError> {
    let mut text = String::new();
    let mut usage = None;
    let mut stream = provider.chat(params);
    while let Some(event) = stream.next().await {
        match event.map_err(|error| match error {
            ChatError::Cancelled => DecisionError::Cancelled,
            ChatError::Transport(error) => DecisionError::Http(error),
        })? {
            Event::Text { content } => {
                if text.len().saturating_add(content.len()) > MAX_RESPONSE_BYTES {
                    return Err(DecisionError::InvalidAnswer);
                }
                text.push_str(&content);
            }
            Event::Done {
                usage: measured, ..
            } => {
                usage = Some(Usage {
                    input_tokens: measured.input_tokens,
                    output_tokens: measured.output_tokens,
                });
                break;
            }
            Event::Error { .. } => return Err(HttpError::Unavailable.into()),
            _ => {}
        }
    }
    Ok((text, usage))
}

/// Extract the first complete JSON object, tolerating a fenced response or trailing prose.
pub fn extract_json_object(raw: &str) -> Option<&str> {
    let candidate = raw
        .split_once("```")
        .and_then(|(_, fence)| fence.split_once("```").map(|(inside, _)| inside))
        .unwrap_or(raw);
    let candidate = &candidate[candidate.find('{')?..];
    let mut json =
        serde_json::Deserializer::from_str(candidate).into_iter::<serde_json::Map<String, Value>>();
    json.next()?.ok()?;
    candidate.get(..json.byte_offset())
}
