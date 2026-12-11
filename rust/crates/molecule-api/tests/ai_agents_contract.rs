use std::sync::Arc;

use async_trait::async_trait;
use molecule_api::{
    ai::{CacheTtl, Thinking, Usage},
    ai_agents::{
        AI_AGENTS, CancellationToken, Conversation, Provider, RunFailure, RunInput, RunResult,
        Step, ToolCall, get_all_providers, get_provider, get_provider_by_name, has_provider,
        require_provider, set_named_provider, set_provider,
    },
    bond::Registry,
};
use serde_json::json;

struct Example(&'static str);

#[async_trait]
impl Provider for Example {
    fn name(&self) -> &str {
        self.0
    }

    async fn run(&self, input: RunInput) -> Result<RunResult, RunFailure> {
        let output = match input.conversation {
            Conversation::Task(task) => task,
            Conversation::Messages(messages) => messages.len().to_string(),
        };
        Ok(RunResult {
            output,
            steps: vec![Step {
                text: None,
                tool_calls: vec![ToolCall {
                    id: "example".into(),
                    name: "fixture".into(),
                    input: json!({"number": 5}),
                    result: json!(10),
                    is_error: None,
                }],
            }],
            usage: Usage {
                input_tokens: 3,
                output_tokens: 4,
                ..Usage::default()
            },
        })
    }
}

#[test]
fn agent_bonds_handle_direct_and_named_defaults_ambiguity_and_explicit_precedence() {
    let registry = Registry::default();
    assert_eq!(
        require_provider(&registry).err().unwrap().key,
        "ai-agents.error.noProvider"
    );
    assert!(!has_provider(&registry, None));
    registry.bond_named(AI_AGENTS, "w", Arc::new(Example("direct")));
    assert_eq!(require_provider(&registry).unwrap().name(), "direct");
    set_named_provider(&registry, "w", Arc::new(Example("replacement")));
    assert_eq!(get_provider(&registry).unwrap().name(), "replacement");
    set_named_provider(&registry, "a", Arc::new(Example("second")));
    assert!(!has_provider(&registry, None));
    assert!(has_provider(&registry, Some("a")));
    assert_eq!(
        require_provider(&registry).err().unwrap().key,
        "ai-agents.error.ambiguousProvider"
    );
    assert_eq!(
        get_all_providers(&registry).keys().collect::<Vec<_>>(),
        ["w", "a"]
    );
    assert_eq!(
        get_provider_by_name(&registry, "a").unwrap().name(),
        "second"
    );
    set_provider(&registry, Arc::new(Example("explicit")));
    assert_eq!(require_provider(&registry).unwrap().name(), "explicit");
    assert!(!has_provider(&Registry::default(), None));
}

#[tokio::test]
async fn swappable_agent_result_preserves_the_public_wire_shape() {
    let registry = Registry::default();
    set_named_provider(&registry, "fixture", Arc::new(Example("fixture")));
    let result = require_provider(&registry)
        .unwrap()
        .run(RunInput::new(Conversation::Task("test".into())))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        json!({
            "output": "test",
            "steps": [{
                "toolCalls": [{"id": "example", "name": "fixture", "input": {"number": 5}, "result": 10}]
            }],
            "usage": {"inputTokens": 3, "outputTokens": 4}
        })
    );
    let decoded: RunResult =
        serde_json::from_value(serde_json::to_value(&result).unwrap()).unwrap();
    assert_eq!(decoded, result);
}

#[test]
fn ai_agents_run_input_augmented_fields_and_cancellation_token_reexport() {
    let mut input = RunInput::new(Conversation::Task("audit".into()));
    assert!(input.thinking.is_none());
    assert!(input.stream.is_none());
    assert!(input.cache_ttl.is_none());
    assert!(input.max_tool_result_chars.is_none());
    assert!(!input.final_synthesis_on_budget_exhaustion);

    let cancel = CancellationToken::new();
    input.thinking = Some(Thinking {
        budget_tokens: 2048,
        effort: None,
    });
    input.stream = Some(true);
    input.cache_ttl = Some(CacheTtl::OneHour);
    input.max_tool_result_chars = Some(8_192);
    input.final_synthesis_on_budget_exhaustion = true;
    input.cancellation = cancel.clone();

    assert_eq!(input.stream, Some(true));
    assert_eq!(input.cache_ttl, Some(CacheTtl::OneHour));
    assert_eq!(input.max_tool_result_chars, Some(8_192));
    assert!(input.final_synthesis_on_budget_exhaustion);
    assert!(!cancel.is_cancelled());
    cancel.cancel();
    assert!(input.cancellation.is_cancelled());
}
