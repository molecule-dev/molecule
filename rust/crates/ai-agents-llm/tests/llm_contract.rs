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
