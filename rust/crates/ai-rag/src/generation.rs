use std::{fmt::Write, sync::Arc};

use futures_util::StreamExt;
use molecule_api::{
    ai::{AI, AiProvider, Chat, ChatError, Content, Event, Message, Role, Usage},
    bond::Registry,
    rag::Error,
};

const MAX_TEXT_BYTES: usize = 1024 * 1024;

pub(crate) fn provider(
    registry: &Registry,
    name: Option<&str>,
) -> Result<Arc<dyn AiProvider>, Error> {
    if let Some(name) = name.filter(|name| !name.is_empty()) {
        return registry.get_named(AI, name).ok_or(Error::MissingChat);
    }
    registry
        .get(AI)
        .or_else(|| {
            let mut named = registry.named_in_order(AI).into_iter();
            let (_, only) = named.next()?;
            named.next().is_none().then_some(only)
        })
        .ok_or(Error::MissingChat)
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

pub(crate) async fn complete(
    provider: &dyn AiProvider,
    chat: Chat,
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
            Err(_) | Ok(Event::Error { .. }) => return Err(Error::GenerationFailed),
            Ok(_) => {}
        }
    }
    Ok((answer, usage))
}
