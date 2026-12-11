use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::stream;
use indexmap::IndexMap;
use molecule_api::{
    ai::{AI, AiProvider, Block, Chat, ChatStream, Content, Event, Usage as ChatUsage},
    ai_decisions::{Answer, DecisionError, DecisionsProvider, Image, Input, Question, State},
    bond::Registry,
};
use molecule_api_ai_decisions_providers::{ChatSource, Llm, LlmOptions, extract_json_object};
use molecule_api_ai_openai::{OpenAi, Options as OpenAiOptions};
use serde_json::json;

struct BondedChat {
    calls: Mutex<Vec<Chat>>,
    answer: &'static str,
}

impl AiProvider for BondedChat {
    fn name(&self) -> &str {
        "rust-fixture-model"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.calls.lock().expect("recorded chats").push(params);
        Box::pin(stream::iter([
            Ok(Event::Text {
                content: self.answer.to_owned(),
            }),
            Ok(Event::Done {
                usage: ChatUsage {
                    input_tokens: 18,
                    output_tokens: 5,
                    ..ChatUsage::default()
                },
                provider: None,
            }),
        ]))
    }
}

fn request() -> Input {
    Input {
        state: State::Object(
            serde_json::from_value(json!({"id":"rust-synthetic","text":"A duplicate charge"}))
                .expect("fixture state"),
        ),
        questions: IndexMap::from([
            (
                "department".to_owned(),
                Question::Choice {
                    instructions: "Select the department.".to_owned(),
                    criteria: IndexMap::from([
                        ("billing".to_owned(), "Payments".to_owned()),
                        ("technical".to_owned(), "Software".to_owned()),
                    ]),
                },
            ),
            (
                "urgency".to_owned(),
                Question::Score {
                    instructions: "How urgent is the request?".to_owned(),
                    criteria: vec!["Low".to_owned(), "High".to_owned()],
                },
            ),
            (
                "refund".to_owned(),
                Question::YesNo {
                    instructions: "Does the message explicitly ask for a refund?".to_owned(),
                    criteria: None,
                },
            ),
        ]),
        images: Vec::new(),
        model: None,
        min_confidence: Some(0.8),
        cancellation: None,
    }
}

#[tokio::test]
async fn llm_decisions_use_named_chat_and_normalize_all_answers() {
    let registry = Arc::new(Registry::default());
    let provider = Llm::new(
        registry.clone(),
        LlmOptions {
            source: ChatSource::Named("rust-named-chat".to_owned()),
            ..LlmOptions::default()
        },
    )
    .expect("LLM config");
    assert_eq!(
        provider.decide(request()).await,
        Err(DecisionError::MissingProvider)
    );
    let chat = Arc::new(BondedChat {
        calls: Mutex::default(),
        answer: "Answer:\n```json\n{\"department\":{\"probabilities\":{\"billing\":\"0.6\",\"technical\":\"0.2\",\"unknown\":1}},\"urgency\":{\"probabilities\":[0,0]},\"refund\":{\"probability\":0.05}}\n```",
    });
    registry.bond_named(AI, "rust-named-chat", chat.clone());
    let mut input = request();
    input.model = Some("rust-model-override".to_owned());
    input.images.push(Image {
        mime_type: "image/png".to_owned(),
        data: "cnVzdC1maXh0dXJl".to_owned(),
    });
    let outcome = provider.decide(input).await.expect("normalized result");
    assert_eq!(outcome.usage.expect("usage").input_tokens, 18);
    let Answer::Choice {
        choice,
        probabilities,
        confidence,
    } = &outcome.answers["department"]
    else {
        panic!("choice answer");
    };
    assert_eq!(choice, "billing");
    assert_eq!(probabilities.len(), 2);
    assert!((probabilities.values().sum::<f64>() - 1.0).abs() < 1e-12);
    assert!((confidence.confidence - 0.75).abs() < 1e-12);
    assert_eq!(confidence.low_confidence, Some(true));
    let Answer::Score {
        score,
        level,
        probabilities,
        ..
    } = &outcome.answers["urgency"]
    else {
        panic!("score answer");
    };
    assert_eq!((*score, *level), (0.5, 0));
    assert_eq!(probabilities, &[0.5, 0.5]);
    let recorded = chat.calls.lock().expect("recorded prompt");
    assert_eq!(recorded.len(), 1);
    let sent = &recorded[0];
    assert!(!sent.stream);
    assert!(sent.temperature.is_none());
    assert_eq!(sent.model.as_deref(), Some("rust-model-override"));
    let Content::Blocks(blocks) = &sent.messages[0].content else {
        panic!("image and text blocks");
    };
    assert!(matches!(&blocks[0], Block::Image { media_type, .. } if media_type == "image/png"));
    assert!(matches!(&blocks[1], Block::Text { text } if text.contains("rust-synthetic")));
}

#[tokio::test]
async fn llm_decisions_honor_default_replacement_and_reject_missing_answers() {
    let registry = Arc::new(Registry::default());
    let provider = Llm::new(registry.clone(), LlmOptions::default()).expect("LLM config");
    let stub = Arc::new(BondedChat {
        calls: Mutex::default(),
        answer: r#"{"refund":{"probability":0.3}}"#,
    });
    registry.bond(AI, stub.clone());
    assert_eq!(
        provider.decide(request()).await,
        Err(DecisionError::InvalidAnswer)
    );
    let replacement = Arc::new(BondedChat {
        calls: Mutex::default(),
        answer: r#"{"refund":{"probability":0.98}}"#,
    });
    registry.bond(AI, replacement.clone());
    let mut input = request();
    input.questions.retain(|id, _| id == "refund");
    let result = provider.decide(input).await.expect("replacement answer");
    assert!(matches!(
        result.answers["refund"],
        Answer::YesNo { answer: true, .. }
    ));
    assert_eq!(
        replacement.calls.lock().expect("replacement called").len(),
        1
    );
    assert_eq!(stub.calls.lock().expect("first provider called").len(), 1);
}

#[test]
fn llm_json_extraction_handles_fences_and_braces_inside_strings() {
    assert_eq!(
        extract_json_object("text\n```JSON\n{\"a\":\"} \\\" {\"}\n``` trailing"),
        Some(r#"{"a":"} \" {"}"#)
    );
    assert_eq!(
        extract_json_object("Response: {\"a\":1} appended text"),
        Some(r#"{"a":1}"#)
    );
    assert_eq!(extract_json_object("partial {\"a\":1"), None);
}

#[tokio::test]
async fn llm_supports_direct_provider_temperature_compact_state_and_image_notice() {
    let chat = Arc::new(BondedChat {
        calls: Mutex::default(),
        answer: r#"{"refund":{"probability":0.85}}"#,
    });
    let provider = Llm::new(
        Arc::new(Registry::default()),
        LlmOptions {
            source: ChatSource::Direct(chat.clone()),
            model: Some("direct-model".into()),
            temperature: Some(0.2),
            ..LlmOptions::default()
        },
    )
    .expect("direct provider config");
    assert_eq!(provider.name(), "llm");

    let mut nested = json!(0);
    for _ in 0..8 {
        nested = json!([nested, nested]);
    }
    let mut input = request();
    input.state = State::Object(serde_json::from_value(json!({"tree": nested})).unwrap());
    input.questions.retain(|id, _| id == "refund");
    input.images.push(Image {
        mime_type: "image/png".into(),
        data: "AAECAw==".into(),
    });
    let outcome = provider.decide(input).await.expect("direct outcome");
    assert!(matches!(
        outcome.answers["refund"],
        Answer::YesNo { answer: true, .. }
    ));

    let calls = chat.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].model.as_deref(), Some("direct-model"));
    assert_eq!(calls[0].temperature, Some(0.2));
    let Content::Blocks(blocks) = &calls[0].messages[0].content else {
        panic!("expected blocks");
    };
    let Block::Text { text } = &blocks[1] else {
        panic!("expected text block");
    };
    assert!(text.contains("The 1 attached image(s) are part of the state."));
    assert!(!text.contains("\n  \"tree\""));
}

#[tokio::test]
#[ignore = "uses the configured OpenAI key for one synthetic classification through the AI bond"]
async fn llm_live_composes_openai_and_returns_typed_decision() {
    let key = std::env::var("OPENAI_API_KEY").expect("configured OpenAI key");
    let chat = Arc::new(
        OpenAi::new(
            Some(&key),
            OpenAiOptions {
                timeout: Duration::from_secs(20),
                ..OpenAiOptions::default()
            },
        )
        .expect("OpenAI provider"),
    );
    let registry = Arc::new(Registry::default());
    registry.bond_named(AI, "rust-openai", chat);
    let provider = Llm::new(
        registry,
        LlmOptions {
            source: ChatSource::Named("rust-openai".to_owned()),
            ..LlmOptions::default()
        },
    )
    .expect("LLM config");
    let mut input = request();
    input.state = State::Text("rust-synthetic: Please refund my duplicate charge.".to_owned());
    input.questions.retain(|id, _| id == "refund");
    let outcome = provider
        .decide(input)
        .await
        .expect("authenticated structured decision");
    assert_eq!(outcome.answers.len(), 1);
    assert!(matches!(
        outcome.answers["refund"],
        Answer::YesNo { answer: true, .. }
    ));
    assert!(
        outcome
            .usage
            .is_some_and(|usage| usage.input_tokens > 0 && usage.output_tokens > 0)
    );
}
