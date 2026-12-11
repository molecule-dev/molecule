use std::{convert::Infallible, sync::Arc, time::Duration};

use axum::{
    http::{HeaderName, HeaderValue, header},
    response::{
        IntoResponse, Response,
        sse::{Event as SseEvent, KeepAlive, Sse},
    },
};
use chrono::{SecondsFormat, Utc};
use futures_util::{StreamExt, stream};
use molecule_api::{
    ai::{Block, Chat, Content, Event, Role, Usage, provider as resolve_ai_provider},
    analytics::{ANALYTICS, Event as AnalyticsEvent},
    bond::Registry,
    i18n::{TranslateOptions, translate},
};
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{ChatMessage, Conversations, ToolCall, model::SendMessage, store::Turn};

const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_TOOLS: usize = 64;
const MAX_HISTORY_BYTES: usize = 256 * 1024;

pub(crate) struct StreamTask {
    pub(crate) store: Conversations,
    pub(crate) registry: Arc<Registry>,
    pub(crate) owner: Uuid,
    pub(crate) project: Uuid,
    pub(crate) turn: Turn,
    pub(crate) input: SendMessage,
}

impl StreamTask {
    pub(crate) fn response(self) -> Response {
        let (send, receive) = mpsc::channel(8);
        tokio::spawn(self.run(send));
        let events = stream::unfold(receive, |mut receive| async {
            receive
                .recv()
                .await
                .map(|value| (Ok::<_, Infallible>(value), receive))
        });
        let mut response = Sse::new(events)
            .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
            .into_response();
        response.headers_mut().insert(
            HeaderName::from_static("x-accel-buffering"),
            HeaderValue::from_static("no"),
        );
        response
            .headers_mut()
            .insert(header::CONNECTION, HeaderValue::from_static("keep-alive"));
        response
    }

    async fn run(self, send: mpsc::Sender<SseEvent>) {
        let id = self.turn.conversation.id;
        track(
            &self.registry,
            "conversation.message_sent",
            identifiers(self.project, id),
        );
        let active = emit(&send, json!({"type":"conversation","id":id})).await;
        let mut collected = Collected::default();
        if active {
            collected = self.consume(&send).await;
        }
        if collected.errored {
            track(
                &self.registry,
                "conversation.ai_error",
                identifiers(self.project, id),
            );
        }
        if let Some(usage) = collected.usage.as_ref()
            && !send.is_closed()
            && (usage.input_tokens > 0 || usage.output_tokens > 0)
        {
            let mut properties = identifiers(self.project, id);
            properties.insert("inputTokens".to_owned(), Value::from(usage.input_tokens));
            properties.insert("outputTokens".to_owned(), Value::from(usage.output_tokens));
            properties.insert(
                "toolCallCount".to_owned(),
                Value::from(collected.tools.len()),
            );
            if let Some(model) = self
                .input
                .model
                .as_deref()
                .filter(|model| !model.is_empty())
            {
                properties.insert("model".to_owned(), Value::String(model.to_owned()));
            }
            track(&self.registry, "conversation.ai_response", properties);
        }
        let assistant = collected.assistant();
        if self
            .store
            .finish(self.owner, self.project, id, self.turn.id, assistant)
            .await
            .is_err()
        {
            send_error(
                &send,
                &self.registry,
                "conversation.error.streamError",
                "The conversation could not be saved.",
            )
            .await;
        }
        emit(&send, json!({"type":"done"})).await;
    }

    async fn consume(&self, send: &mpsc::Sender<SseEvent>) -> Collected {
        let Some(provider) = resolve_ai_provider(&self.registry, None) else {
            send_error(
                send,
                &self.registry,
                "conversation.error.aiNotConfigured",
                "AI provider is not configured.",
            )
            .await;
            return Collected::default();
        };
        let cancellation = CancellationToken::new();
        let mut messages = Vec::new();
        let mut history_bytes = 0;
        for message in self.turn.conversation.messages.iter().rev() {
            history_bytes += message.content.len();
            if history_bytes > MAX_HISTORY_BYTES || messages.len() >= 128 {
                break;
            }
            messages.push(message.provider_message());
        }
        messages.reverse();
        if !self.input.attachments.is_empty()
            && let Some(message) = messages.last_mut()
        {
            let mut blocks = vec![Block::Text {
                text: self.input.message.clone(),
            }];
            blocks.extend(
                self.input
                    .attachments
                    .iter()
                    .cloned()
                    .map(|attachment| attachment.block()),
            );
            message.content = Content::Blocks(blocks);
        }
        let chat = Chat {
            messages,
            system: self.turn.conversation.ai_context.system.clone(),
            model: self.input.model.clone().filter(|model| !model.is_empty()),
            cancellation: cancellation.clone(),
            ..Chat::default()
        };
        let mut events = provider.chat(chat);
        let mut collected = Collected::default();
        let deadline = tokio::time::sleep(Duration::from_secs(120));
        tokio::pin!(deadline);
        loop {
            let next = tokio::select! {
                biased;
                () = send.closed() => break,
                () = &mut deadline => {
                    collected.errored = true;
                    send_error(send, &self.registry, "conversation.error.streamError", "AI response timed out.").await;
                    break;
                }
                event = events.next() => event,
            };
            let Some(next) = next else { break };
            let event = match next {
                Ok(event) => event,
                Err(_) => {
                    collected.errored = true;
                    send_error(
                        send,
                        &self.registry,
                        "conversation.error.streamError",
                        "AI response could not be streamed.",
                    )
                    .await;
                    break;
                }
            };
            if matches!(&event, Event::Error { .. }) {
                collected.errored = true;
                send_error(
                    send,
                    &self.registry,
                    "conversation.error.streamError",
                    "AI response could not be streamed.",
                )
                .await;
                continue;
            }
            let wire = match collected.record(event) {
                Ok(Some(wire)) => wire,
                Ok(None) => continue,
                Err(()) => {
                    collected.errored = true;
                    send_error(
                        send,
                        &self.registry,
                        "conversation.error.streamError",
                        "AI response exceeded the allowed size.",
                    )
                    .await;
                    break;
                }
            };
            if !emit(send, wire).await {
                break;
            }
        }
        cancellation.cancel();
        collected
    }
}

#[derive(Default)]
struct Collected {
    text: String,
    tools: Vec<ToolCall>,
    usage: Option<Usage>,
    wire_size: usize,
    errored: bool,
}

impl Collected {
    fn record(&mut self, event: Event) -> Result<Option<Value>, ()> {
        if let Event::Usage { usage } = event {
            self.usage = Some(usage);
            return Ok(None);
        }
        if !matches!(
            event,
            Event::Text { .. } | Event::ToolUse { .. } | Event::Done { .. }
        ) {
            return Ok(None);
        }
        let wire = serde_json::to_value(&event).map_err(|_| ())?;
        self.wire_size = self.wire_size.saturating_add(wire.to_string().len());
        if self.wire_size > MAX_OUTPUT_BYTES {
            return Err(());
        }
        match event {
            Event::Text { content } => self.text.push_str(&content),
            Event::ToolUse {
                id, name, input, ..
            } => {
                if self.tools.len() >= MAX_TOOLS {
                    return Err(());
                }
                self.tools.push(ToolCall {
                    id,
                    name,
                    input,
                    output: None,
                });
            }
            Event::Done { usage, .. } => self.usage = Some(usage),
            _ => {}
        }
        Ok(Some(wire))
    }

    fn assistant(self) -> Option<ChatMessage> {
        if self.text.is_empty() && self.tools.is_empty() {
            return None;
        }
        Some(ChatMessage {
            role: Role::Assistant,
            content: self.text,
            attachments: None,
            tool_calls: (!self.tools.is_empty()).then_some(self.tools),
            timestamp: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        })
    }
}

async fn emit(send: &mpsc::Sender<SseEvent>, event: Value) -> bool {
    let write = send.send(SseEvent::default().data(event.to_string()));
    tokio::time::timeout(Duration::from_secs(15), write)
        .await
        .is_ok_and(|result| result.is_ok())
}

async fn send_error(
    send: &mpsc::Sender<SseEvent>,
    registry: &Registry,
    key: &'static str,
    fallback: &'static str,
) {
    let message = translate(
        registry,
        key,
        None,
        TranslateOptions {
            default_value: Some(fallback),
            ..TranslateOptions::default()
        },
    );
    emit(
        send,
        json!({"type":"error","message":message,"errorKey":key}),
    )
    .await;
}

pub(crate) fn identifiers(project: Uuid, id: Uuid) -> Map<String, Value> {
    Map::from_iter([
        ("projectId".to_owned(), Value::String(project.to_string())),
        ("conversationId".to_owned(), Value::String(id.to_string())),
    ])
}

pub(crate) fn track(registry: &Registry, name: &'static str, properties: Map<String, Value>) {
    if let Some(analytics) = registry.get(ANALYTICS) {
        tokio::spawn(async move {
            let _result = analytics
                .track(AnalyticsEvent {
                    name: name.to_owned(),
                    properties: Some(properties),
                    ..AnalyticsEvent::default()
                })
                .await;
        });
    }
}
