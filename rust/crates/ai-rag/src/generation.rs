use std::{fmt::Write, sync::Arc};

use futures_util::StreamExt;
use molecule_api::{
    ai::{self, AiProvider, Chat, ChatError, Content, Event, Message, Role, Usage},
    bond::Registry,
    rag::Error,
};

const MAX_TEXT_BYTES: usize = 1024 * 1024;

pub(crate) fn provider(
    registry: &Registry,
    name: Option<&str>,
) -> Result<Arc<dyn AiProvider>, Error> {
    ai::provider(registry, name.filter(|name| !name.is_empty())).ok_or(Error::MissingChat)
}

pub(crate) fn numbered_context<'a>(texts: impl Iterator<Item = &'a str>) -> Result<String, Error> {
    let mut context = String::new();
    for (index, text) in texts.enumerate() {
        if context.len().saturating_add(text.len()).saturating_add(32) > MAX_TEXT_BYTES {
            return Err(Error::SizeLimit);
        }
        if index > 0 {
            context.push_str("\n\n");
        }
        write!(context, "[{}] {text}", index + 1).expect("writing to a string is infallible");
    }
    Ok(context)
}

pub(crate) fn user(text: String) -> Message {
    Message {
        role: Role::User,
        content: Content::Text(text),
        reasoning: None,
    }
}

pub(crate) enum InBandErrors {
    Ignore,
    Fail,
}

pub(crate) async fn complete(
    provider: &dyn AiProvider,
    chat: Chat,
    in_band_errors: InBandErrors,
) -> Result<(String, Option<Usage>), Error> {
    let cancellation = chat.cancellation.clone();
    if cancellation.is_cancelled() {
        return Err(Error::Cancelled);
    }
    let mut output = provider.chat(chat);
    let mut answer = String::new();
    let mut usage = None;
    loop {
        let event = tokio::select! {
            biased;
            () = cancellation.cancelled() => return Err(Error::Cancelled),
            event = output.next() => event,
        };
        let Some(event) = event else {
            break;
        };
        match event {
            Ok(Event::Text { content }) => {
                if answer.len().saturating_add(content.len()) > MAX_TEXT_BYTES {
                    return Err(Error::SizeLimit);
                }
                answer.push_str(&content);
            }
            Ok(Event::Usage { usage: counts } | Event::Done { usage: counts, .. }) => {
                usage = Some(counts)
            }
            Err(ChatError::Cancelled) => return Err(Error::Cancelled),
            Ok(Event::Error { .. }) if matches!(in_band_errors, InBandErrors::Fail) => {
                return Err(Error::GenerationFailed);
            }
            Err(_) => return Err(Error::GenerationFailed),
            Ok(_) => {}
        }
    }
    Ok((answer, usage))
}
