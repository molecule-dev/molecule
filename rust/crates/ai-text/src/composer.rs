//! Draft an email through the application's registered chat model.

use molecule_api::{
    ai::{AI, Chat, Role},
    bond::Registry,
};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::{InBandErrors, TextError, collect_chat, message, resolve};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tone {
    #[default]
    Professional,
    Friendly,
    Concise,
    Persuasive,
    Apologetic,
    Enthusiastic,
}

impl Tone {
    fn description(self) -> &'static str {
        match self {
            Self::Professional => "professional — measured, neutral, polite",
            Self::Friendly => "friendly — warm, conversational, first names",
            Self::Concise => "concise — bullet-pointed when helpful, direct, no preamble",
            Self::Persuasive => "persuasive — lead with value, anticipate objections",
            Self::Apologetic => {
                "apologetic — acknowledges the issue early, owns it, offers remediation"
            }
            Self::Enthusiastic => "enthusiastic — energetic but not over-the-top",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Length {
    Short,
    #[default]
    Medium,
    Long,
}

impl Length {
    fn description(self) -> &'static str {
        match self {
            Self::Short => "short — 3–5 sentences, no fluff",
            Self::Medium => "medium — 1–2 short paragraphs",
            Self::Long => "long — 2–4 paragraphs, with context and a clear ask",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Reply {
    pub from: Option<String>,
    pub subject: Option<String>,
    pub body: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ComposeOptions {
    pub brief: String,
    pub tone: Tone,
    pub length: Length,
    pub audience: Option<String>,
    pub in_reply_to: Option<Reply>,
    pub sender_name: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    #[serde(skip)]
    pub cancellation: CancellationToken,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct EmailDraft {
    pub subject: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
}

pub async fn compose_email(
    registry: &Registry,
    options: ComposeOptions,
) -> Result<EmailDraft, TextError> {
    let provider =
        resolve(registry, AI, options.provider.as_deref()).ok_or(TextError::MissingChatProvider)?;
    let draft_context = prompt(&options);
    let (raw, _) = collect_chat(
        provider.as_ref(),
        Chat {
            messages: vec![message(Role::User, draft_context)],
            model: options.model,
            temperature: Some(0.4),
            cancellation: options.cancellation,
            ..Chat::default()
        },
        InBandErrors::Ignore,
    )
    .await?;
    let result = parse_draft(&raw);
    Ok(result.unwrap_or(EmailDraft {
        subject: "(draft failed)".into(),
        body: raw,
        reasoning: Some("malformed JSON".into()),
    }))
}

fn parse_draft(raw: &str) -> Option<EmailDraft> {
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

fn prompt(options: &ComposeOptions) -> String {
    let sender = options.sender_name.as_deref().unwrap_or("the user");
    let audience = options
        .audience
        .as_deref()
        .unwrap_or("a general professional audience");
    let brief = &options.brief;
    let tone = options.tone.description();
    let length = options.length.description();
    let prior = options.in_reply_to.as_ref().map_or_else(String::new, |reply| {
        let from = reply.from.as_deref().unwrap_or("(unknown)");
        let subject = reply.subject.as_deref().unwrap_or("(no subject)");
        let body = &reply.body;
        format!("\nThis is a REPLY to the following message:\nFrom: {from}\nSubject: {subject}\n{body}\n")
    });
    format!(
        concat!(
            "You are drafting an email on behalf of {sender}.\n\n",
            "Brief: {brief}\nAudience: {audience}\nTone: {tone}\nLength: {length}\n{prior}\n",
            "Respond with ONLY a JSON object:\n{{\n  \"subject\": \"...\",\n  \"body\": \"...\",\n  \"reasoning\": \"...\"\n}}\n\n",
            "Body should be the email text (no headers). Use \\n for line breaks. End with the sender's name if a sender was specified."
        ),
        sender = sender,
        brief = brief,
        audience = audience,
        tone = tone,
        length = length,
        prior = prior
    )
}
