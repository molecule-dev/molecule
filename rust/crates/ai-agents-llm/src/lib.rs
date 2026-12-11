//! LLM-backed AI agents provider: a bounded multi-turn tool-calling loop over the bonded AI chat provider.

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use async_trait::async_trait;
use futures_util::StreamExt;
pub use molecule_api::ai_agents::CancellationToken;
use molecule_api::{
    ai::{self, Block, CacheTtl, Chat, Content, Event, Message, Role, Thinking, Tool, Usage},
    ai_agents::{
        AgentTool, Conversation, Progress, Provider, RunFailure, RunInput, RunResult, Step,
        ToolCall,
    },
    bond::Registry,
    i18n::{Interpolation, TranslateOptions, translate},
};
use serde_json::Value;
use tokio::time::{Instant, sleep_until};

const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const DEFAULT_MAX_STEPS: u32 = 10;

/// Tool interface matching TypeScript `AITool.execute(input)` without requiring callers to import `tokio-util`.
#[async_trait]
pub trait LlmTool: Send + Sync {
    fn definition(&self) -> Tool;
    async fn execute(&self, input: Value) -> Result<Value, String>;
}

/// Additional LLM-agent options corresponding to `@molecule/api-ai-agents-llm` `AgentRunInput` augmentations.
#[derive(Clone)]
pub struct LlmRunOptions {
    pub thinking: Option<Thinking>,
    pub stream: bool,
    pub cache_ttl: Option<CacheTtl>,
    pub max_tool_result_chars: Option<usize>,
    pub final_synthesis_on_budget_exhaustion: bool,
    pub extra_tools: Vec<Arc<dyn LlmTool>>,
}

impl Default for LlmRunOptions {
    fn default() -> Self {
        Self {
            thinking: None,
            stream: true,
            cache_ttl: None,
            max_tool_result_chars: None,
            final_synthesis_on_budget_exhaustion: false,
            extra_tools: Vec::new(),
        }
    }
}

pub struct LlmAgent {
    registry: Arc<Registry>,
    timeout: Duration,
    default_options: LlmRunOptions,
}

impl LlmAgent {
    pub fn new(registry: Arc<Registry>, timeout: Duration) -> Option<Self> {
        Self::with_options(registry, timeout, LlmRunOptions::default())
    }

    pub fn with_options(
        registry: Arc<Registry>,
        timeout: Duration,
        default_options: LlmRunOptions,
    ) -> Option<Self> {
        (!timeout.is_zero()).then_some(Self {
            registry,
            timeout,
            default_options,
        })
    }

    /// Execute an agent run with explicit LLM-specific options (thinking, stream, cache TTL, tool result cap, final synthesis).
    pub async fn run_with_options(
        &self,
        input: RunInput,
        options: LlmRunOptions,
    ) -> Result<RunResult, RunFailure> {
        if input.cancellation.is_cancelled() {
            return Err(failure(
                "Agent run was cancelled",
                Vec::new(),
                Usage::default(),
            ));
        }
        if let Some(limit) = options.max_tool_result_chars
            && limit < 1
        {
            let message = translate(
                &self.registry,
                "ai-agents.error.invalidMaxToolResultChars",
                Some(&BTreeMap::from([(
                    "value".to_owned(),
                    Interpolation::Text(limit.to_string()),
                )])),
                TranslateOptions {
                    default_value: Some(
                        "`maxToolResultChars` must be a finite number of at least 1 character (received {{value}}; fractional values are floored).",
                    ),
                    ..Default::default()
                },
            );
            return Err(failure(&message, Vec::new(), Usage::default()));
        }

        let mut messages = match input.conversation {
            Conversation::Task(task) if !task.trim().is_empty() => vec![Message {
                role: Role::User,
                content: Content::Text(task),
                reasoning: None,
            }],
            Conversation::Messages(messages) if !messages.is_empty() => messages,
            _ => {
                let message = translate(
                    &self.registry,
                    "ai-agents.error.noTaskOrMessages",
                    None,
                    TranslateOptions {
                        default_value: Some(
                            "AgentRunInput requires a `task` string or a non-empty `messages` array.",
                        ),
                        ..Default::default()
                    },
                );
                return Err(failure(&message, Vec::new(), Usage::default()));
            }
        };

        let provider_name = input.provider.as_deref().filter(|name| !name.is_empty());
        let provider = match provider_name {
            Some(name) => match ai::provider(&self.registry, Some(name)) {
                Some(provider) => provider,
                None => {
                    let message = translate(
                        &self.registry,
                        "ai-agents.error.aiProviderNotFound",
                        Some(&BTreeMap::from([(
                            "name".to_owned(),
                            Interpolation::Text(name.to_owned()),
                        )])),
                        TranslateOptions {
                            default_value: Some("AI provider \"{{name}}\" is not bonded."),
                            ..Default::default()
                        },
                    );
                    return Err(failure(&message, Vec::new(), Usage::default()));
                }
            },
            None => match ai::require_provider(&self.registry) {
                Ok(provider) => provider,
                Err(error) => {
                    return Err(failure(&error.to_string(), Vec::new(), Usage::default()));
                }
            },
        };

        let deadline = Instant::now().checked_add(self.timeout).ok_or_else(|| {
            failure(
                "Agent run timeout is too large",
                Vec::new(),
                Usage::default(),
            )
        })?;

        let max_steps = input.max_steps.unwrap_or(DEFAULT_MAX_STEPS);
        let mut tool_definitions: Vec<Tool> =
            input.tools.iter().map(|tool| tool.definition()).collect();
        tool_definitions.extend(options.extra_tools.iter().map(|tool| tool.definition()));

        let mut steps = Vec::new();
        let mut usage = Usage::default();
        let mut last_text = String::new();

        for _step in 0..max_steps {
            if input.cancellation.is_cancelled() {
                return Err(failure("Agent run was cancelled", steps, usage));
            }
            if Instant::now() >= deadline {
                return Err(failure("Agent run timed out", steps, usage));
            }
            let chat = Chat {
                messages: messages.clone(),
                tools: tool_definitions.clone(),
                system: input.system.clone(),
                stream: options.stream,
                max_tokens: input.max_tokens,
                temperature: input.temperature,
                model: input.model.clone(),
                thinking: options.thinking.clone(),
                cache_ttl: options.cache_ttl,
                cancellation: input.cancellation.clone(),
                ..Chat::default()
            };
            let turn = match drain_turn(
                provider.as_ref(),
                chat,
                input.on_event.as_ref(),
                deadline,
                &mut usage,
            )
            .await
            {
                Ok(turn) => turn,
                Err(message) => return Err(failure(message, steps, usage)),
            };

            if !turn.text.is_empty() {
                last_text.clone_from(&turn.text);
            }

            let mut assistant_blocks = Vec::new();
            if !turn.text.is_empty() {
                assistant_blocks.push(Block::Text {
                    text: turn.text.clone(),
                });
            }
            for tu in &turn.tool_uses {
                assistant_blocks.push(Block::ToolUse {
                    id: tu.id.clone(),
                    name: tu.name.clone(),
                    input: tu.input.clone(),
                    signature: tu.signature.clone(),
                });
            }
            messages.push(Message {
                role: Role::Assistant,
                content: Content::Blocks(assistant_blocks),
                reasoning: turn.reasoning,
            });

            if turn.tool_uses.is_empty() {
                return Ok(RunResult {
                    output: turn.text,
                    steps,
                    usage,
                });
            }

            let mut result_blocks = Vec::with_capacity(turn.tool_uses.len());
            let mut tool_calls = Vec::with_capacity(turn.tool_uses.len());

            for tu in turn.tool_uses {
                if input.cancellation.is_cancelled() {
                    let message = translate(
                        &self.registry,
                        "ai-agents.error.aborted",
                        None,
                        TranslateOptions {
                            default_value: Some(
                                "Agent run aborted before tool execution completed.",
                            ),
                            ..Default::default()
                        },
                    );
                    return Err(failure(&message, steps, usage));
                }
                if Instant::now() >= deadline {
                    return Err(failure("Agent run timed out", steps, usage));
                }

                let outcome = match resolve_tool(&input.tools, &options.extra_tools, &tu.name) {
                    None => Ok((
                        Value::String(format!("Error: unknown tool \"{}\".", tu.name)),
                        true,
                    )),
                    Some(ResolvedTool::Agent(tool)) => {
                        let sleep = sleep_until(deadline);
                        tokio::pin!(sleep);
                        let exec = tool.execute(tu.input.clone(), input.cancellation.clone());
                        tokio::pin!(exec);
                        tokio::select! {
                            biased;
                            _ = input.cancellation.cancelled() => Err(ToolInterrupt::Cancelled),
                            _ = &mut sleep => Err(ToolInterrupt::TimedOut),
                            result = &mut exec => Ok(match result {
                                Ok(value) => (value, false),
                                Err(error) => (Value::String(format!("Error: {error}")), true),
                            }),
                        }
                    }
                    Some(ResolvedTool::Simple(tool)) => {
                        let sleep = sleep_until(deadline);
                        tokio::pin!(sleep);
                        let exec = tool.execute(tu.input.clone());
                        tokio::pin!(exec);
                        tokio::select! {
                            biased;
                            _ = input.cancellation.cancelled() => Err(ToolInterrupt::Cancelled),
                            _ = &mut sleep => Err(ToolInterrupt::TimedOut),
                            result = &mut exec => Ok(match result {
                                Ok(value) => (value, false),
                                Err(error) => (Value::String(format!("Error: {error}")), true),
                            }),
                        }
                    }
                };

                let (result, is_error) = match outcome {
                    Ok(pair) => pair,
                    Err(ToolInterrupt::Cancelled) => {
                        let message = translate(
                            &self.registry,
                            "ai-agents.error.aborted",
                            None,
                            TranslateOptions {
                                default_value: Some(
                                    "Agent run aborted before tool execution completed.",
                                ),
                                ..Default::default()
                            },
                        );
                        return Err(failure(&message, steps, usage));
                    }
                    Err(ToolInterrupt::TimedOut) => {
                        return Err(failure("Agent run timed out", steps, usage));
                    }
                };

                let serialized = stringify_result(&result);
                let bounded =
                    bound_tool_result(&self.registry, &serialized, options.max_tool_result_chars);
                tool_calls.push(ToolCall {
                    id: tu.id.clone(),
                    name: tu.name,
                    input: tu.input,
                    result,
                    is_error: Some(is_error),
                });
                result_blocks.push(Block::ToolResult {
                    tool_use_id: tu.id,
                    content: Value::String(bounded),
                });
            }

            messages.push(Message {
                role: Role::User,
                content: Content::Blocks(result_blocks),
                reasoning: None,
            });
            steps.push(Step {
                text: (!turn.text.is_empty()).then_some(turn.text),
                tool_calls,
            });
        }

        if options.final_synthesis_on_budget_exhaustion {
            if input.cancellation.is_cancelled() {
                return Err(failure("Agent run was cancelled", steps, usage));
            }
            if Instant::now() >= deadline {
                return Err(failure("Agent run timed out", steps, usage));
            }
            let mut synthesis_messages = messages;
            synthesis_messages.push(Message {
                role: Role::User,
                content: Content::Text(final_synthesis_instruction(&self.registry)),
                reasoning: None,
            });
            let chat = Chat {
                messages: synthesis_messages,
                tools: Vec::new(),
                system: input.system,
                stream: options.stream,
                max_tokens: input.max_tokens,
                temperature: input.temperature,
                model: input.model,
                thinking: options.thinking,
                cache_ttl: options.cache_ttl,
                cancellation: input.cancellation,
                ..Chat::default()
            };
            let final_turn = match drain_turn(
                provider.as_ref(),
                chat,
                input.on_event.as_ref(),
                deadline,
                &mut usage,
            )
            .await
            {
                Ok(turn) => turn,
                Err(message) => return Err(failure(message, steps, usage)),
            };

            if !final_turn.tool_uses.is_empty() {
                let message = translate(
                    &self.registry,
                    "ai-agents.error.finalSynthesisToolRequest",
                    None,
                    TranslateOptions {
                        default_value: Some(
                            "Agent step budget exhausted and the final synthesis turn requested another tool instead of answering; no further tool calls are allowed.",
                        ),
                        ..Default::default()
                    },
                );
                return Err(failure(&message, steps, usage));
            }
            if final_turn.text.trim().is_empty() {
                let message = if final_turn
                    .reasoning
                    .as_deref()
                    .is_some_and(|reasoning| !reasoning.trim().is_empty())
                {
                    translate(
                        &self.registry,
                        "ai-agents.error.finalSynthesisEmptyReasoningOnly",
                        None,
                        TranslateOptions {
                            default_value: Some(
                                "Agent step budget exhausted and the final synthesis turn returned only reasoning text and no answer.",
                            ),
                            ..Default::default()
                        },
                    )
                } else {
                    translate(
                        &self.registry,
                        "ai-agents.error.finalSynthesisEmpty",
                        None,
                        TranslateOptions {
                            default_value: Some(
                                "Agent step budget exhausted and the final synthesis turn produced no answer.",
                            ),
                            ..Default::default()
                        },
                    )
                };
                return Err(failure(&message, steps, usage));
            }
            return Ok(RunResult {
                output: final_turn.text,
                steps,
                usage,
            });
        }

        let output = if !last_text.is_empty() {
            last_text
        } else {
            translate(
                &self.registry,
                "ai-agents.stepBudgetExhausted",
                None,
                TranslateOptions {
                    default_value: Some(
                        "Agent stopped: step budget exhausted before a final answer.",
                    ),
                    ..Default::default()
                },
            )
        };
        Ok(RunResult {
            output,
            steps,
            usage,
        })
    }
}

#[async_trait]
impl Provider for LlmAgent {
    fn name(&self) -> &str {
        "llm"
    }

    async fn run(&self, input: RunInput) -> Result<RunResult, RunFailure> {
        let mut options = self.default_options.clone();
        if input.thinking.is_some() {
            options.thinking = input.thinking.clone();
        }
        if let Some(stream) = input.stream {
            options.stream = stream;
        }
        if input.cache_ttl.is_some() {
            options.cache_ttl = input.cache_ttl;
        }
        if input.max_tool_result_chars.is_some() {
            options.max_tool_result_chars = input.max_tool_result_chars;
        }
        if input.final_synthesis_on_budget_exhaustion {
            options.final_synthesis_on_budget_exhaustion = true;
        }
        self.run_with_options(input, options).await
    }
}

enum ToolInterrupt {
    Cancelled,
    TimedOut,
}

enum ResolvedTool<'a> {
    Agent(&'a Arc<dyn AgentTool>),
    Simple(&'a Arc<dyn LlmTool>),
}

fn resolve_tool<'a>(
    agent_tools: &'a [Arc<dyn AgentTool>],
    extra_tools: &'a [Arc<dyn LlmTool>],
    name: &str,
) -> Option<ResolvedTool<'a>> {
    if let Some(tool) = agent_tools
        .iter()
        .find(|candidate| candidate.definition().name == name)
    {
        return Some(ResolvedTool::Agent(tool));
    }
    extra_tools
        .iter()
        .find(|candidate| candidate.definition().name == name)
        .map(ResolvedTool::Simple)
}

struct ToolUseRequest {
    id: String,
    name: String,
    input: Value,
    signature: Option<String>,
}

struct DrainedTurn {
    text: String,
    reasoning: Option<String>,
    tool_uses: Vec<ToolUseRequest>,
}

async fn drain_turn(
    provider: &dyn ai::AiProvider,
    chat: Chat,
    on_event: Option<&molecule_api::ai_agents::EventObserver>,
    deadline: Instant,
    usage: &mut Usage,
) -> Result<DrainedTurn, &'static str> {
    let cancellation = chat.cancellation.clone();
    let mut stream = provider.chat(chat);
    let sleep = sleep_until(deadline);
    tokio::pin!(sleep);

    let mut text = String::new();
    let mut reasoning: Option<String> = None;
    let mut tool_uses = Vec::new();
    let mut snapshot: Option<Usage> = None;
    let mut saw_done = false;
    let mut problem: Option<&'static str> = None;

    loop {
        let entry = tokio::select! {
            biased;
            _ = cancellation.cancelled() => {
                if !saw_done && let Some(snap) = snapshot.take() {
                    add_usage(usage, &snap);
                }
                return Err("Agent run was cancelled");
            }
            _ = &mut sleep => {
                if !saw_done && let Some(snap) = snapshot.take() {
                    add_usage(usage, &snap);
                }
                return Err("Agent run timed out");
            }
            next = stream.next() => next,
        };
        let Some(entry) = entry else {
            break;
        };
        let event = match entry {
            Ok(event) => event,
            Err(_) => {
                if !saw_done && let Some(snap) = snapshot.take() {
                    add_usage(usage, &snap);
                }
                return Err("AI provider failed during agent run");
            }
        };
        if let Some(observe) = on_event {
            observe(&event);
        }
        match event {
            Event::Text { content }
                if text.len().saturating_add(content.len()) <= MAX_RESPONSE_BYTES =>
            {
                text.push_str(&content);
            }
            Event::Text { .. } => {
                problem.get_or_insert("AI response exceeded the text budget");
            }
            Event::Thinking { content } => {
                reasoning.get_or_insert_with(String::new).push_str(&content);
            }
            Event::ToolUse {
                id,
                name,
                input,
                signature,
            } => {
                tool_uses.push(ToolUseRequest {
                    id,
                    name,
                    input,
                    signature,
                });
            }
            Event::Usage { usage: snap } => snapshot = Some(snap),
            Event::Done {
                usage: done_usage, ..
            } => {
                saw_done = true;
                add_usage(usage, &done_usage);
            }
            Event::Error { .. } => {
                problem.get_or_insert("AI provider failed during agent run");
            }
            Event::ToolUseStart { .. } | Event::ToolInputDelta { .. } | Event::KeepAlive => {}
        }
    }

    if !saw_done && let Some(snap) = snapshot {
        add_usage(usage, &snap);
    }

    if let Some(problem) = problem {
        return Err(problem);
    }

    Ok(DrainedTurn {
        text,
        reasoning,
        tool_uses,
    })
}

fn add_usage(total: &mut Usage, delta: &Usage) {
    total.input_tokens = total.input_tokens.saturating_add(delta.input_tokens);
    total.output_tokens = total.output_tokens.saturating_add(delta.output_tokens);
    add_optional_u64(
        &mut total.reasoning_output_tokens,
        delta.reasoning_output_tokens,
    );
    add_optional_u64(
        &mut total.metered_output_tokens,
        delta.metered_output_tokens,
    );
    add_optional_u64(
        &mut total.cache_creation_input_tokens,
        delta.cache_creation_input_tokens,
    );
    add_optional_u64(
        &mut total.cache_read_input_tokens,
        delta.cache_read_input_tokens,
    );
    add_optional_u64(&mut total.web_search_requests, delta.web_search_requests);
    if delta.speed.is_some() {
        total.speed = delta.speed;
    }
}

fn add_optional_u64(target: &mut Option<u64>, delta: Option<u64>) {
    if let Some(value) = delta {
        *target = Some(target.unwrap_or(0).saturating_add(value));
    }
}

fn stringify_result(result: &Value) -> String {
    match result {
        Value::String(text) => text.clone(),
        other => serde_json::to_string(other).unwrap_or_else(|_| other.to_string()),
    }
}

fn bound_tool_result(registry: &Registry, serialized: &str, max_chars: Option<usize>) -> String {
    let Some(max_chars) = max_chars else {
        return serialized.to_owned();
    };
    let total_units: usize = serialized.encode_utf16().count();
    if total_units <= max_chars {
        return serialized.to_owned();
    }
    let mut prefix = String::new();
    let mut shown_units = 0usize;
    for ch in serialized.chars() {
        let units = ch.len_utf16();
        if shown_units + units > max_chars {
            break;
        }
        shown_units += units;
        prefix.push(ch);
    }
    let note = translate(
        registry,
        "ai-agents.toolResultTruncated",
        Some(&BTreeMap::from([
            (
                "shown".to_owned(),
                Interpolation::Number(shown_units as f64),
            ),
            (
                "total".to_owned(),
                Interpolation::Number(total_units as f64),
            ),
        ])),
        TranslateOptions {
            default_value: Some(
                "\n\n[Truncated: {{shown}} of {{total}} characters shown. The complete result is retained outside this conversation; call the tool again with a narrower range or smaller scope to read the rest.]",
            ),
            ..Default::default()
        },
    );
    prefix.push_str(&note);
    prefix
}

fn final_synthesis_instruction(registry: &Registry) -> String {
    translate(
        registry,
        "ai-agents.finalSynthesisInstruction",
        None,
        TranslateOptions {
            default_value: Some(
                "The step budget is exhausted and no further tool calls are allowed. Do not request more tools. Answer now, using only the evidence already gathered in this conversation, and briefly state anything you had to leave unchecked.",
            ),
            ..Default::default()
        },
    )
}

fn failure(message: &str, steps: Vec<Step>, usage: Usage) -> RunFailure {
    RunFailure {
        message: message.into(),
        progress: Box::new(Progress { steps, usage }),
    }
}
