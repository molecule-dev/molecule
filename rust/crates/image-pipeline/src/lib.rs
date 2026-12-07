//! Normalize image generation and optionally enhance prompts through a bonded chat provider.

use futures_util::StreamExt;
use molecule_api::ai::{AI, Chat, Content, Event, Message, Role};
use molecule_api::ai_image_generation::{Generate, IMAGE_GENERATION};
use molecule_api::bond::Registry;
use serde::Serialize;

pub const DEFAULT_ENHANCE_SYSTEM: &str = "You are an expert prompt engineer for AI image generators. Rewrite the user-supplied prompt so it produces a more striking image. Keep the subject identical; add concrete composition, lighting, lens and material direction. Respond with ONLY the rewritten prompt, no preamble.";
const MAX_PROMPT_OUTPUT_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GenerationStatus {
    Succeeded,
    Failed,
    Queued,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationOutcome {
    pub image_url: Option<String>,
    pub revised_prompt: Option<String>,
    pub status: GenerationStatus,
    pub error: Option<String>,
}

pub type ModelResolver<'a> = dyn Fn(Option<&str>, &str) -> Option<String> + Send + Sync + 'a;

#[derive(Default)]
pub struct GenerationOptions<'a> {
    pub prompt: &'a str,
    pub size: Option<&'a str>,
    pub style: Option<&'a str>,
    pub model: Option<&'a str>,
    pub provider: Option<&'a str>,
    pub style_prompt_modifier: Option<&'a str>,
    pub resolve_model: Option<&'a ModelResolver<'a>>,
}

pub fn apply_style(prompt: &str, modifier: Option<&str>) -> String {
    modifier
        .map(str::trim)
        .filter(|modifier| !modifier.is_empty())
        .map_or_else(
            || prompt.to_owned(),
            |modifier| format!("{prompt}, {modifier}"),
        )
}

pub fn default_resolve_model<'a>(model: Option<&'a str>, provider: &str) -> Option<&'a str> {
    let model = model.filter(|value| !value.is_empty())?;
    if model.starts_with("gpt-image") || model.starts_with("dall-e") {
        return Some(model);
    }
    if provider == "openai" {
        return Some(if model == "reverie-print" {
            "dall-e-3"
        } else {
            "gpt-image-1"
        });
    }
    None
}

pub async fn run_image_generation(
    registry: &Registry,
    options: GenerationOptions<'_>,
) -> GenerationOutcome {
    let Some(provider) = registry.get(IMAGE_GENERATION) else {
        return GenerationOutcome {
            image_url: None,
            revised_prompt: None,
            status: GenerationStatus::Queued,
            error: None,
        };
    };
    let prompt = apply_style(options.prompt, options.style_prompt_modifier);
    let label = options.provider.unwrap_or("openai");
    let resolved = match options.resolve_model {
        Some(resolve) => resolve(options.model, label),
        None => default_resolve_model(options.model, label).map(str::to_owned),
    };
    match provider
        .generate(Generate {
            prompt: &prompt,
            size: Some(options.size.unwrap_or("1024x1024")),
            style: Some(options.style.unwrap_or("natural")),
            model: resolved.as_deref(),
            ..Generate::default()
        })
        .await
    {
        Ok(result) => {
            let first = result.images.into_iter().next();
            let (image_url, revised_prompt) = first.map_or((None, None), |image| {
                let image_url = image.url.or_else(|| {
                    image
                        .base64
                        .filter(|value| !value.is_empty())
                        .map(|value| format!("data:image/png;base64,{value}"))
                });
                (image_url, image.revised_prompt)
            });
            let succeeded = image_url.as_ref().is_some_and(|url| !url.is_empty());
            GenerationOutcome {
                image_url,
                revised_prompt,
                status: if succeeded {
                    GenerationStatus::Succeeded
                } else {
                    GenerationStatus::Failed
                },
                error: (!succeeded).then(|| "Provider returned no image".to_owned()),
            }
        }
        Err(error) => GenerationOutcome {
            image_url: None,
            revised_prompt: None,
            status: GenerationStatus::Failed,
            error: Some(error.to_string()),
        },
    }
}

#[derive(Default)]
pub struct EnhanceOptions<'a> {
    pub prompt: &'a str,
    pub provider_name: Option<&'a str>,
    pub system: Option<&'a str>,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f64>,
}

#[derive(Serialize)]
pub struct EnhancedPrompt {
    pub text: String,
    pub enhanced: bool,
}

pub async fn enhance_prompt(registry: &Registry, options: EnhanceOptions<'_>) -> EnhancedPrompt {
    let fallback = || EnhancedPrompt {
        text: options.prompt.to_owned(),
        enhanced: false,
    };
    let provider = options
        .provider_name
        .and_then(|name| registry.get_named(AI, name))
        .or_else(|| registry.get(AI));
    let Some(provider) = provider else {
        return fallback();
    };
    let chat = Chat {
        max_tokens: Some(options.max_tokens.unwrap_or(600)),
        temperature: Some(options.temperature.unwrap_or(0.7)),
        system: Some(options.system.unwrap_or(DEFAULT_ENHANCE_SYSTEM).to_owned()),
        messages: vec![Message {
            role: Role::User,
            content: Content::Text(options.prompt.to_owned()),
            reasoning: None,
        }],
        ..Chat::default()
    };
    let cancellation = chat.cancellation.clone();
    let mut events = provider.chat(chat);
    let mut output = String::new();
    while let Some(event) = events.next().await {
        match event {
            Ok(Event::Text { content })
                if output.len().saturating_add(content.len()) <= MAX_PROMPT_OUTPUT_BYTES =>
            {
                output.push_str(&content)
            }
            Ok(Event::Error { .. } | Event::Text { .. }) | Err(_) => {
                cancellation.cancel();
                return fallback();
            }
            _ => {}
        }
    }
    let text = output.trim();
    if text.is_empty() {
        fallback()
    } else {
        EnhancedPrompt {
            text: text.to_owned(),
            enhanced: true,
        }
    }
}
