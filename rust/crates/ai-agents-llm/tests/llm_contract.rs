use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use futures_util::stream;
use molecule_api::{
    ai::{AI, AiProvider, Chat, ChatStream, Event, Usage},
    ai_agents::{Conversation, Provider, RunInput},
    bond::Registry,
};
use molecule_api_ai_agents_llm::LlmAgent;
use molecule_api_ai_anthropic::{Anthropic, Options};

struct Fixture {
    fail: bool,
    captures: Arc<Mutex<Vec<String>>>,
}

impl AiProvider for Fixture {
    fn name(&self) -> &str {
        "rust-fixture"
    }

    fn chat(&self, request: Chat) -> ChatStream<'_> {
        assert!(request.tools.is_empty() && request.server_tools.is_empty());
        assert!(request.stream);
        assert_eq!(request.messages.len(), 1);
        self.captures
            .lock()
            .unwrap()
            .push(request.model.unwrap_or_default());
        let usage = Usage {
            input_tokens: 11,
            output_tokens: 9,
            cache_read_input_tokens: Some(4),
            ..Usage::default()
        };
        let finish = if self.fail {
            Event::Error {
                message: "upstream message is private".into(),
                error_key: None,
            }
        } else {
            Event::Done {
                usage: usage.clone(),
                provider: None,
            }
        };
        Box::pin(stream::iter([
            Ok(Event::Text {
                content: "rust-".into(),
            }),
            Ok(Event::Text {
                content: "result".into(),
            }),
            Ok(Event::Usage { usage }),
            Ok(finish),
        ]))
    }
}

#[tokio::test]
async fn llm_agent_streams_text_and_preserves_usage_from_a_failed_provider_turn() {
    let registry = Arc::new(Registry::default());
    let captures = Arc::new(Mutex::new(Vec::new()));
    for (label, fail) in [("rust-healthy", false), ("rust-failing", true)] {
        registry
            .register_named(
                AI,
                label,
                Arc::new(Fixture {
                    fail,
                    captures: captures.clone(),
                }),
            )
            .unwrap();
    }
    let agent = LlmAgent::new(registry, Duration::from_secs(2)).unwrap();
    assert_eq!(agent.name(), "llm");
    let updates = Arc::new(Mutex::new(0usize));
    let next = updates.clone();
    let mut input = RunInput::new(Conversation::Task("Rust synthetic prompt".into()));
    input.provider = Some("rust-healthy".into());
    input.model = Some("rust-model".into());
    input.on_event = Some(Arc::new(move |_| *next.lock().unwrap() += 1));
    let success = agent.run(input.clone()).await.unwrap();
    assert_eq!(success.output, "rust-result");
    assert_eq!(success.usage.cache_read_input_tokens, Some(4));
    assert!(success.steps.is_empty());
    assert_eq!(*updates.lock().unwrap(), 4);

    input.provider = Some("rust-failing".into());
    let failed = agent.run(input.clone()).await.unwrap_err();
    assert_eq!(failed.progress.usage.output_tokens, 9);
    assert!(!failed.message.contains("private"));
    input.cancellation.cancel();
    assert_eq!(
        agent.run(input).await.unwrap_err().message,
        "Agent run was cancelled"
    );
    assert_eq!(*captures.lock().unwrap(), ["rust-model", "rust-model"]);
}

#[tokio::test]
#[ignore = "requires an Anthropic sandbox binding"]
async fn llm_agent_completes_a_live_anthropic_text_turn_and_reports_billed_usage() {
    let key = std::env::var("ANTHROPIC_API_KEY").expect("configure the Anthropic sandbox binding");
    let client =
        Anthropic::new(Some(&key), Options::default()).expect("configured Anthropic client");
    let registry = Arc::new(Registry::default());
    registry.register(AI, Arc::new(client)).unwrap();
    let agent = LlmAgent::new(registry, Duration::from_secs(40)).unwrap();
    let mut input = RunInput::new(Conversation::Task(
        "Reply with exactly this synthetic test string: rust-llm-agent-ok".into(),
    ));
    input.model = Some("claude-haiku-4-5-20251001".into());
    input.max_tokens = Some(32);
    let output = agent
        .run(input)
        .await
        .expect("the live Anthropic text turn should complete");
    assert!(output.output.contains("rust-llm-agent-ok"));
    assert!(output.usage.input_tokens > 0 && output.usage.output_tokens > 0);
    assert!(output.steps.is_empty());
}

struct ScriptedAi {
    scripts: Vec<Vec<Event>>,
    calls: Arc<Mutex<Vec<Chat>>>,
}

impl ScriptedAi {
    fn new(scripts: Vec<Vec<Event>>) -> (Arc<Self>, Arc<Mutex<Vec<Chat>>>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        (
            Arc::new(Self {
                scripts,
                calls: calls.clone(),
            }),
            calls,
        )
    }
}

impl AiProvider for ScriptedAi {
    fn name(&self) -> &str {
        "scripted"
    }

    fn chat(&self, request: Chat) -> ChatStream<'_> {
        let mut calls = self.calls.lock().unwrap();
        let index = calls.len();
        calls.push(request);
        let events = self
            .scripts
            .get(index)
            .or_else(|| self.scripts.last())
            .cloned()
            .unwrap_or_default();
        Box::pin(stream::iter(events.into_iter().map(Ok)))
    }
}

struct LookupTool;

#[async_trait::async_trait]
impl molecule_api_ai_agents_llm::LlmTool for LookupTool {
    fn definition(&self) -> molecule_api::ai::Tool {
        molecule_api::ai::Tool {
            name: "lookup".into(),
            description: "Look up a value by key".into(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": { "key": { "type": "string" } },
                "required": ["key"]
            }),
        }
    }

    async fn execute(&self, input: serde_json::Value) -> Result<serde_json::Value, String> {
        let key = input
            .get("key")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        if key == "missing" {
            return Err(format!("no such key: {key}"));
        }
        if key == "emoji" {
            return Ok(serde_json::Value::String(format!("{}😀b", "a".repeat(4))));
        }
        if key == "big" {
            return Ok(serde_json::Value::String("x".repeat(500)));
        }
        Ok(serde_json::json!({ "key": key, "value": format!("{key}-value") }))
    }
}

#[tokio::test]
async fn llm_agent_runs_multi_turn_tools_recovers_errors_and_replays_reasoning() {
    use molecule_api::ai::{Block, CacheTtl, Content, Role, Thinking};
    use molecule_api_ai_agents_llm::LlmRunOptions;

    let (ai, calls) = ScriptedAi::new(vec![
        vec![
            Event::Thinking {
                content: "Check the ".into(),
            },
            Event::Thinking {
                content: "keys first.".into(),
            },
            Event::Text {
                content: "Looking them up.".into(),
            },
            Event::ToolUse {
                id: "tu1".into(),
                name: "lookup".into(),
                input: serde_json::json!({ "key": "alpha" }),
                signature: Some("sig-1".into()),
            },
            Event::ToolUse {
                id: "tu2".into(),
                name: "lookup".into(),
                input: serde_json::json!({ "key": "missing" }),
                signature: None,
            },
            Event::ToolUse {
                id: "tu3".into(),
                name: "nonexistent".into(),
                input: serde_json::json!({}),
                signature: None,
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 100,
                    output_tokens: 20,
                    cache_read_input_tokens: Some(50),
                    ..Usage::default()
                },
                provider: None,
            },
        ],
        vec![
            Event::Text {
                content: "alpha-value recovered".into(),
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 200,
                    output_tokens: 15,
                    cache_creation_input_tokens: Some(10),
                    ..Usage::default()
                },
                provider: None,
            },
        ],
    ]);

    let registry = Arc::new(Registry::default());
    registry.register(AI, ai).unwrap();
    let agent = LlmAgent::new(registry, Duration::from_secs(5)).unwrap();

    let mut input = RunInput::new(Conversation::Task("look things up".into()));
    input.max_tokens = Some(4096);
    input.system = Some("be concise".into());

    let options = LlmRunOptions {
        thinking: Some(Thinking {
            budget_tokens: 4000,
            effort: Some("low".into()),
        }),
        stream: false,
        cache_ttl: Some(CacheTtl::FiveMinutes),
        max_tool_result_chars: None,
        final_synthesis_on_budget_exhaustion: false,
        extra_tools: vec![Arc::new(LookupTool)],
    };

    let result = agent.run_with_options(input, options).await.unwrap();
    assert_eq!(result.output, "alpha-value recovered");
    assert_eq!(result.steps.len(), 1);
    assert_eq!(result.steps[0].text.as_deref(), Some("Looking them up."));
    assert_eq!(result.steps[0].tool_calls.len(), 3);
    assert_eq!(result.steps[0].tool_calls[0].is_error, Some(false));
    assert_eq!(
        result.steps[0].tool_calls[0].result,
        serde_json::json!({ "key": "alpha", "value": "alpha-value" })
    );
    assert_eq!(result.steps[0].tool_calls[1].is_error, Some(true));
    assert!(
        result.steps[0].tool_calls[1]
            .result
            .as_str()
            .unwrap()
            .contains("no such key: missing")
    );
    assert_eq!(result.steps[0].tool_calls[2].is_error, Some(true));
    assert!(
        result.steps[0].tool_calls[2]
            .result
            .as_str()
            .unwrap()
            .contains("unknown tool")
    );
    assert_eq!(result.usage.input_tokens, 300);
    assert_eq!(result.usage.output_tokens, 35);
    assert_eq!(result.usage.cache_read_input_tokens, Some(50));
    assert_eq!(result.usage.cache_creation_input_tokens, Some(10));

    let recorded = calls.lock().unwrap();
    assert_eq!(recorded.len(), 2);
    assert!(!recorded[0].stream);
    assert_eq!(recorded[0].cache_ttl, Some(CacheTtl::FiveMinutes));
    assert_eq!(recorded[0].thinking.as_ref().unwrap().budget_tokens, 4000);
    assert_eq!(recorded[1].messages.len(), 3);
    assert!(matches!(recorded[1].messages[1].role, Role::Assistant));
    assert_eq!(
        recorded[1].messages[1].reasoning.as_deref(),
        Some("Check the keys first.")
    );
    let Content::Blocks(ref assistant_blocks) = recorded[1].messages[1].content else {
        panic!("expected blocks on assistant turn");
    };
    assert!(matches!(
        &assistant_blocks[1],
        Block::ToolUse { signature: Some(sig), .. } if sig == "sig-1"
    ));
    assert!(matches!(recorded[1].messages[2].role, Role::User));
    let Content::Blocks(ref result_blocks) = recorded[1].messages[2].content else {
        panic!("expected tool_result blocks on user turn");
    };
    assert_eq!(result_blocks.len(), 3);
}

#[tokio::test]
async fn llm_agent_truncates_model_tool_results_safely_and_synthesizes_after_budget_exhaustion() {
    use molecule_api::ai::{Block, Content};
    use molecule_api_ai_agents_llm::LlmRunOptions;

    // 1) Invalid max_tool_result_chars rejects before calling model
    let (ai, calls) = ScriptedAi::new(vec![vec![
        Event::Text {
            content: "never".into(),
        },
        Event::Done {
            usage: Usage::default(),
            provider: None,
        },
    ]]);
    let registry = Arc::new(Registry::default());
    registry.register(AI, ai).unwrap();
    let agent = LlmAgent::new(registry, Duration::from_secs(5)).unwrap();
    let err = agent
        .run_with_options(
            RunInput::new(Conversation::Task("go".into())),
            LlmRunOptions {
                max_tool_result_chars: Some(0),
                ..LlmRunOptions::default()
            },
        )
        .await
        .unwrap_err();
    assert!(err.message.contains("maxToolResultChars"));
    assert!(calls.lock().unwrap().is_empty());

    // 2) Surrogate-safe UTF-16 truncation + complete step result retention + final synthesis turn
    let (ai, calls) = ScriptedAi::new(vec![
        vec![
            Event::ToolUse {
                id: "s1".into(),
                name: "lookup".into(),
                input: serde_json::json!({ "key": "emoji" }),
                signature: None,
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 10,
                    output_tokens: 4,
                    ..Usage::default()
                },
                provider: None,
            },
        ],
        vec![
            Event::Text {
                content: "FINAL SYNTHESIS".into(),
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 12,
                    output_tokens: 8,
                    ..Usage::default()
                },
                provider: None,
            },
        ],
    ]);
    let registry = Arc::new(Registry::default());
    registry.register(AI, ai).unwrap();
    let agent = LlmAgent::new(registry, Duration::from_secs(5)).unwrap();
    let mut input = RunInput::new(Conversation::Task("summarize".into()));
    input.max_steps = Some(1);
    let result = agent
        .run_with_options(
            input,
            LlmRunOptions {
                max_tool_result_chars: Some(5),
                final_synthesis_on_budget_exhaustion: true,
                extra_tools: vec![Arc::new(LookupTool)],
                ..LlmRunOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(result.output, "FINAL SYNTHESIS");
    assert_eq!(result.steps.len(), 1);
    assert_eq!(
        result.steps[0].tool_calls[0].result,
        serde_json::Value::String("aaaa😀b".into())
    );
    assert_eq!(result.usage.input_tokens, 22);
    assert_eq!(result.usage.output_tokens, 12);

    let recorded = calls.lock().unwrap();
    assert_eq!(recorded.len(), 2);
    assert!(recorded[1].tools.is_empty());
    let Content::Blocks(ref result_blocks) = recorded[1].messages[2].content else {
        panic!("expected tool_result blocks");
    };
    let Block::ToolResult { content, .. } = &result_blocks[0] else {
        panic!("expected tool_result");
    };
    let text = content.as_str().unwrap();
    assert!(text.starts_with("aaaa\n\n[Truncated: 4 of 7 characters shown"));
    let Content::Text(ref instruction) = recorded[1].messages[3].content else {
        panic!("expected synthesis instruction text");
    };
    assert!(instruction.contains("no further tool calls are allowed"));
}

#[tokio::test]
async fn llm_agent_rejects_synthesis_tool_request_or_reasoning_only_and_books_cut_stream_usage() {
    use molecule_api_ai_agents_llm::LlmRunOptions;

    // 1) Renewed tool request during synthesis is rejected without executing the tool
    let (ai, _) = ScriptedAi::new(vec![
        vec![
            Event::ToolUse {
                id: "t1".into(),
                name: "lookup".into(),
                input: serde_json::json!({ "key": "alpha" }),
                signature: None,
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 4,
                    output_tokens: 2,
                    ..Usage::default()
                },
                provider: None,
            },
        ],
        vec![
            Event::ToolUse {
                id: "rogue".into(),
                name: "lookup".into(),
                input: serde_json::json!({ "key": "alpha" }),
                signature: None,
            },
            Event::Text {
                content: "let me inspect more".into(),
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 5,
                    output_tokens: 3,
                    ..Usage::default()
                },
                provider: None,
            },
        ],
    ]);
    let registry = Arc::new(Registry::default());
    registry.register(AI, ai).unwrap();
    let agent = LlmAgent::new(registry, Duration::from_secs(5)).unwrap();
    let mut input = RunInput::new(Conversation::Task("go".into()));
    input.max_steps = Some(1);
    let failure = agent
        .run_with_options(
            input,
            LlmRunOptions {
                final_synthesis_on_budget_exhaustion: true,
                extra_tools: vec![Arc::new(LookupTool)],
                ..LlmRunOptions::default()
            },
        )
        .await
        .unwrap_err();
    assert!(
        failure
            .message
            .contains("requested another tool instead of answering")
    );
    assert_eq!(failure.progress.usage.input_tokens, 9);
    assert_eq!(failure.progress.usage.output_tokens, 5);
    assert_eq!(failure.progress.steps.len(), 1);

    // 2) Reasoning-only synthesis turn reports reasoning-only failure distinctly
    let (ai, _) = ScriptedAi::new(vec![
        vec![
            Event::ToolUse {
                id: "t1".into(),
                name: "lookup".into(),
                input: serde_json::json!({ "key": "alpha" }),
                signature: None,
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 4,
                    output_tokens: 2,
                    ..Usage::default()
                },
                provider: None,
            },
        ],
        vec![
            Event::Thinking {
                content: "still weighing evidence".into(),
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 3,
                    output_tokens: 6,
                    ..Usage::default()
                },
                provider: None,
            },
        ],
    ]);
    let registry = Arc::new(Registry::default());
    registry.register(AI, ai).unwrap();
    let agent = LlmAgent::new(registry, Duration::from_secs(5)).unwrap();
    let mut input = RunInput::new(Conversation::Task("go".into()));
    input.max_steps = Some(1);
    let failure = agent
        .run_with_options(
            input,
            LlmRunOptions {
                final_synthesis_on_budget_exhaustion: true,
                extra_tools: vec![Arc::new(LookupTool)],
                ..LlmRunOptions::default()
            },
        )
        .await
        .unwrap_err();
    assert!(
        failure
            .message
            .contains("only reasoning text and no answer")
    );
    assert_eq!(failure.progress.usage.input_tokens, 7);
    assert_eq!(failure.progress.usage.output_tokens, 8);

    // 3) Budget exhaustion without synthesis returns fallback note; cut stream without Done books snapshot
    let (ai, _) = ScriptedAi::new(vec![vec![
        Event::Usage {
            usage: Usage {
                input_tokens: 4000,
                output_tokens: 0,
                cache_read_input_tokens: Some(3000),
                ..Usage::default()
            },
        },
        Event::Text {
            content: "partial answer".into(),
        },
    ]]);
    let registry = Arc::new(Registry::default());
    registry.register(AI, ai).unwrap();
    let agent = LlmAgent::new(registry, Duration::from_secs(5)).unwrap();
    let result = agent
        .run(RunInput::new(Conversation::Task("hi".into())))
        .await
        .unwrap();
    assert_eq!(result.output, "partial answer");
    assert_eq!(result.usage.input_tokens, 4000);
    assert_eq!(result.usage.cache_read_input_tokens, Some(3000));
}

struct BondedAgentTool {
    cancel_on_execute: bool,
    saw_live_token: Arc<Mutex<bool>>,
}

#[async_trait::async_trait]
impl molecule_api::ai_agents::AgentTool for BondedAgentTool {
    fn definition(&self) -> molecule_api::ai::Tool {
        molecule_api::ai::Tool {
            name: "inspect".into(),
            description: "Inspect a record".into(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": { "mode": { "type": "string" } },
                "required": ["mode"]
            }),
        }
    }

    async fn execute(
        &self,
        input: serde_json::Value,
        cancel: molecule_api::ai_agents::CancellationToken,
    ) -> Result<serde_json::Value, String> {
        *self.saw_live_token.lock().unwrap() = !cancel.is_cancelled();
        if self.cancel_on_execute {
            cancel.cancel();
            return Ok(serde_json::Value::String("cancelled-after-work".into()));
        }
        let mode = input
            .get("mode")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        if mode == "emoji" {
            return Ok(serde_json::Value::String(format!("{}😀b", "a".repeat(4))));
        }
        Ok(serde_json::Value::String("short".into()))
    }
}

#[tokio::test]
async fn llm_agent_provider_run_honors_all_run_input_fields_and_cancellation_token() {
    use molecule_api::{
        ai::{Block, CacheTtl, Content, Thinking},
        ai_agents::{CancellationToken, require_provider, set_provider},
    };

    // 1) Bonded Provider::run(RunInput) honors all 5 RunInput fields end-to-end:
    //    thinking, stream, cache_ttl, max_tool_result_chars, final_synthesis_on_budget_exhaustion
    //    plus molecule_api::ai_agents::CancellationToken passed to AgentTool.
    let (ai, calls) = ScriptedAi::new(vec![
        vec![
            Event::Thinking {
                content: "Weighing inspect call.".into(),
            },
            Event::ToolUse {
                id: "t1".into(),
                name: "inspect".into(),
                input: serde_json::json!({ "mode": "emoji" }),
                signature: Some("sig-bonded".into()),
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 50,
                    output_tokens: 10,
                    cache_read_input_tokens: Some(25),
                    ..Usage::default()
                },
                provider: None,
            },
        ],
        vec![
            Event::Text {
                content: "BONDED SYNTHESIS ANSWER".into(),
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 60,
                    output_tokens: 15,
                    cache_creation_input_tokens: Some(12),
                    ..Usage::default()
                },
                provider: None,
            },
        ],
    ]);
    let registry = Arc::new(Registry::default());
    registry.register(AI, ai).unwrap();
    set_provider(
        &registry,
        Arc::new(LlmAgent::new(registry.clone(), Duration::from_secs(5)).unwrap()),
    );

    let saw_live_token = Arc::new(Mutex::new(false));
    let tool = Arc::new(BondedAgentTool {
        cancel_on_execute: false,
        saw_live_token: saw_live_token.clone(),
    });
    let token = CancellationToken::new();
    let mut input = RunInput::new(Conversation::Task("audit via bonded Provider::run".into()));
    input.tools = vec![tool];
    input.system = Some("stay factual".into());
    input.model = Some("test-model".into());
    input.max_tokens = Some(512);
    input.temperature = Some(0.25);
    input.max_steps = Some(1);
    input.thinking = Some(Thinking {
        budget_tokens: 2048,
        effort: Some("medium".into()),
    });
    input.stream = Some(false);
    input.cache_ttl = Some(CacheTtl::OneHour);
    input.max_tool_result_chars = Some(5);
    input.final_synthesis_on_budget_exhaustion = true;
    input.cancellation = token.clone();

    let bonded = require_provider(&registry).unwrap();
    assert_eq!(bonded.name(), "llm");
    let result = bonded.run(input).await.unwrap();

    assert!(*saw_live_token.lock().unwrap());
    assert_eq!(result.output, "BONDED SYNTHESIS ANSWER");
    assert_eq!(result.steps.len(), 1);
    assert_eq!(
        result.steps[0].tool_calls[0].result,
        serde_json::Value::String("aaaa😀b".into())
    );
    assert_eq!(result.usage.input_tokens, 110);
    assert_eq!(result.usage.output_tokens, 25);
    assert_eq!(result.usage.cache_read_input_tokens, Some(25));
    assert_eq!(result.usage.cache_creation_input_tokens, Some(12));

    {
        let recorded = calls.lock().unwrap();
        assert_eq!(recorded.len(), 2);
        for (idx, call) in recorded.iter().enumerate() {
            assert!(!call.stream, "turn {idx} must honor RunInput.stream=false");
            assert_eq!(call.cache_ttl, Some(CacheTtl::OneHour));
            let thinking = call.thinking.as_ref().expect("thinking forwarded");
            assert_eq!(thinking.budget_tokens, 2048);
            assert_eq!(thinking.effort.as_deref(), Some("medium"));
            assert_eq!(call.system.as_deref(), Some("stay factual"));
            assert_eq!(call.model.as_deref(), Some("test-model"));
            assert_eq!(call.max_tokens, Some(512));
            assert_eq!(call.temperature, Some(0.25));
        }
        assert_eq!(recorded[0].tools.len(), 1);
        assert!(recorded[1].tools.is_empty());
        assert_eq!(
            recorded[1].messages[1].reasoning.as_deref(),
            Some("Weighing inspect call.")
        );
        let Content::Blocks(ref tool_results) = recorded[1].messages[2].content else {
            panic!("expected tool_result blocks on user turn");
        };
        let Block::ToolResult { content, .. } = &tool_results[0] else {
            panic!("expected tool_result block");
        };
        assert!(
            content
                .as_str()
                .unwrap()
                .starts_with("aaaa\n\n[Truncated: 4 of 7 characters shown")
        );
        let Content::Text(ref synthesis_prompt) = recorded[1].messages[3].content else {
            panic!("expected trailing synthesis instruction");
        };
        assert!(synthesis_prompt.contains("no further tool calls are allowed"));
    }

    // 2) Provider::run rejects max_tool_result_chars = Some(0) BEFORE invoking the model.
    let (guard_ai, guard_calls) = ScriptedAi::new(vec![vec![
        Event::Text {
            content: "unreachable".into(),
        },
        Event::Done {
            usage: Usage::default(),
            provider: None,
        },
    ]]);
    let guard_reg = Arc::new(Registry::default());
    guard_reg.register(AI, guard_ai).unwrap();
    set_provider(
        &guard_reg,
        Arc::new(LlmAgent::new(guard_reg.clone(), Duration::from_secs(5)).unwrap()),
    );
    let mut bad_input = RunInput::new(Conversation::Task("validate".into()));
    bad_input.max_tool_result_chars = Some(0);
    let err = require_provider(&guard_reg)
        .unwrap()
        .run(bad_input)
        .await
        .unwrap_err();
    assert!(err.message.contains("maxToolResultChars"));
    assert!(guard_calls.lock().unwrap().is_empty());

    // 3) CancellationToken firing during step 1 prevents the synthesis turn and preserves progress.
    let (cancel_ai, cancel_calls) = ScriptedAi::new(vec![
        vec![
            Event::ToolUse {
                id: "c1".into(),
                name: "inspect".into(),
                input: serde_json::json!({ "mode": "short" }),
                signature: None,
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 17,
                    output_tokens: 9,
                    ..Usage::default()
                },
                provider: None,
            },
        ],
        vec![
            Event::Text {
                content: "must not run".into(),
            },
            Event::Done {
                usage: Usage {
                    input_tokens: 99,
                    output_tokens: 99,
                    ..Usage::default()
                },
                provider: None,
            },
        ],
    ]);
    let cancel_reg = Arc::new(Registry::default());
    cancel_reg.register(AI, cancel_ai).unwrap();
    set_provider(
        &cancel_reg,
        Arc::new(LlmAgent::new(cancel_reg.clone(), Duration::from_secs(5)).unwrap()),
    );
    let cancel_token = CancellationToken::new();
    let mut cancel_input = RunInput::new(Conversation::Task("cancel before synthesis".into()));
    cancel_input.tools = vec![Arc::new(BondedAgentTool {
        cancel_on_execute: true,
        saw_live_token: Arc::new(Mutex::new(false)),
    })];
    cancel_input.max_steps = Some(1);
    cancel_input.final_synthesis_on_budget_exhaustion = true;
    cancel_input.cancellation = cancel_token;

    let cancelled = require_provider(&cancel_reg)
        .unwrap()
        .run(cancel_input)
        .await
        .unwrap_err();
    assert_eq!(cancelled.message, "Agent run was cancelled");
    assert_eq!(cancel_calls.lock().unwrap().len(), 1);
    assert_eq!(cancelled.progress.steps.len(), 1);
    assert_eq!(cancelled.progress.usage.input_tokens, 17);
    assert_eq!(cancelled.progress.usage.output_tokens, 9);
}
