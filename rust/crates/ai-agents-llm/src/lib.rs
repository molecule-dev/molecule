//! Stream a bounded text conversation through the application's bonded AI provider.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use futures_util::StreamExt;
use molecule_api::{
    ai::{self, Chat, Content, Event, Message, Role, Usage},
    ai_agents::{Conversation, Progress, Provider, RunFailure, RunInput, RunResult},
    bond::Registry,
};
use tokio::time::{Instant, sleep_until};

const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

pub struct LlmAgent {
    registry: Arc<Registry>,
    timeout: Duration,
}

impl LlmAgent {
    pub fn new(registry: Arc<Registry>, timeout: Duration) -> Option<Self> {
        (!timeout.is_zero()).then_some(Self { registry, timeout })
    }
}

#[async_trait]
impl Provider for LlmAgent {
    fn name(&self) -> &str {
        "llm"
    }

    async fn run(&self, input: RunInput) -> Result<RunResult, RunFailure> {
        if input.cancellation.is_cancelled() {
            return Err(failure("Agent run was cancelled", None));
        }
        if !input.tools.is_empty() {
            return Err(failure("This provider accepts text conversations", None));
        }
        if input.max_steps == Some(0) {
            return Err(failure("Agent step budget is exhausted", None));
        }
        let messages = match input.conversation {
            Conversation::Task(task) if !task.trim().is_empty() => vec![Message {
                role: Role::User,
                content: Content::Text(task),
                reasoning: None,
            }],
            Conversation::Messages(messages) if !messages.is_empty() => messages,
            _ => {
                return Err(failure(
                    "Agent run requires a task or a nonempty conversation",
                    None,
                ));
            }
        };
        let provider = ai::provider(&self.registry, input.provider.as_deref())
            .ok_or_else(|| failure("AI chat provider is not bonded", None))?;
        let deadline = Instant::now()
            .checked_add(self.timeout)
            .ok_or_else(|| failure("Agent run timeout is too large", None))?;
        let mut stream = provider.chat(Chat {
            messages,
            system: input.system,
            model: input.model,
            max_tokens: input.max_tokens,
            temperature: input.temperature,
            cancellation: input.cancellation.clone(),
            ..Chat::default()
        });
        let deadline = sleep_until(deadline);
        tokio::pin!(deadline);
        let mut output = String::new();
        let mut snapshot = None;
        let mut final_usage = None;
        let mut problem = None;
        loop {
            let entry = tokio::select! {
                biased;
                _ = input.cancellation.cancelled() => return Err(failure("Agent run was cancelled", final_usage.or(snapshot))),
                _ = &mut deadline => return Err(failure("Agent run timed out", final_usage.or(snapshot))),
                next = stream.next() => next,
            };
            let Some(entry) = entry else {
                break;
            };
            let event = match entry {
                Ok(event) => event,
                Err(_) => {
                    return Err(failure(
                        "AI provider failed during agent run",
                        final_usage.or(snapshot),
                    ));
                }
            };
            if let Some(observe) = &input.on_event {
                observe(&event);
            }
            match event {
                Event::Text { content }
                    if output.len().saturating_add(content.len()) <= MAX_RESPONSE_BYTES =>
                {
                    output.push_str(&content);
                }
                Event::Text { .. } => {
                    problem.get_or_insert("AI response exceeded the text budget");
                }
                Event::Usage { usage } => snapshot = Some(usage),
                Event::Done { usage, .. } => final_usage = Some(usage),
                Event::Error { .. } => {
                    problem.get_or_insert("AI provider failed during agent run");
                }
                Event::ToolUseStart { .. }
                | Event::ToolUse { .. }
                | Event::ToolInputDelta { .. } => {
                    problem.get_or_insert(
                        "AI provider returned a tool request for a text conversation",
                    );
                }
                Event::Thinking { .. } | Event::KeepAlive => {}
            }
        }
        if let Some(problem) = problem {
            return Err(failure(problem, final_usage.or(snapshot)));
        }
        let Some(usage) = final_usage else {
            return Err(failure(
                "AI provider stream ended before completing the turn",
                snapshot,
            ));
        };
        Ok(RunResult {
            output,
            steps: Vec::new(),
            usage,
        })
    }
}

fn failure(message: &str, usage: Option<Usage>) -> RunFailure {
    RunFailure {
        message: message.into(),
        progress: Box::new(Progress {
            steps: Vec::new(),
            usage: usage.unwrap_or_default(),
        }),
    }
}
