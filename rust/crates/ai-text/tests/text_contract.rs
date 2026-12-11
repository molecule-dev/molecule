use std::{
    collections::VecDeque,
    process::Command,
    sync::{Arc, Mutex},
};

use futures_util::stream;
use molecule_api::{
    ai::{AI, AiProvider, Chat, ChatStream, Content, Event, Usage},
    bond::Registry,
};
use molecule_api_ai_openai::{OpenAi, Options as OpenAiOptions};
use molecule_api_ai_text::{
    TextError,
    classification::{self, Classifier, ClassifyInput, ClassifyResult},
    summarization::{
        self, CachedSummary, ChatSource, LlmConfig, SummarizeInput, SummarizeResult, Summarizer,
        SummaryCache, SummaryFormat,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct RecordedCall {
    name: String,
    messages: Vec<Value>,
    system: Option<String>,
    stream: bool,
    model: Option<String>,
    temperature: Option<f64>,
    max_tokens: Option<u32>,
}

fn recorded_calls(name: &str, chat: &FakeChat) -> Vec<RecordedCall> {
    chat.calls
        .lock()
        .unwrap()
        .iter()
        .map(|call| {
            let messages = call
                .messages
                .iter()
                .map(|message| {
                    let Content::Text(content) = &message.content else {
                        panic!("expected a text prompt");
                    };
                    json!({"role":message.role,"content":content})
                })
                .collect();
            RecordedCall {
                name: name.to_owned(),
                messages,
                system: call.system.clone(),
                stream: call.stream,
                model: call.model.clone(),
                temperature: call.temperature,
                max_tokens: call.max_tokens,
            }
        })
        .collect()
}

#[tokio::test]
#[ignore = "requires the pinned published classification and AI provider packages"]
async fn classifier_matches_published_prompt_routing_and_score_contracts() {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        input: ClassifyInput,
        chunks: Vec<String>,
        provider_fails: bool,
        only_usage: bool,
        expected: Value,
        calls: Vec<RecordedCall>,
    }

    let reference = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/classification-reference.mjs"
        ))
        .arg(
            std::env::var_os("MOLECULE_TEST_CLASSIFICATION_LLM_JS_MODULE")
                .expect("set the published classification provider path"),
        )
        .output()
        .expect("the published provider fixture starts");
    assert!(
        reference.status.success(),
        "published classifier fixture failed"
    );
    let cases: Vec<Case> = serde_json::from_slice(&reference.stdout).unwrap();
    assert_eq!(cases.len(), 13);
    for case in cases {
        let mut response: Vec<_> = case.chunks.iter().map(|chunk| text(chunk)).collect();
        if case.provider_fails {
            response.push(Event::Error {
                message: "rust-private-output".into(),
                error_key: None,
            });
        }
        response.push(Event::Usage {
            usage: Usage {
                input_tokens: 37,
                output_tokens: 29,
                ..Usage::default()
            },
        });
        if !case.only_usage {
            response.push(done(17, 9));
        }
        let default = Arc::new(FakeChat::new([response.clone()]));
        let named = Arc::new(FakeChat::new([response]));
        let registry = Arc::new(Registry::default());
        registry.bond(AI, default.clone());
        registry.bond_named(AI, "rust-named", named.clone());
        let native = classification::Llm::new(&registry)
            .classify(case.input)
            .await;
        match case.expected.as_str() {
            None => assert_eq!(
                native.unwrap(),
                serde_json::from_value::<ClassifyResult>(case.expected).unwrap()
            ),
            Some(reason) => assert_eq!(
                native.unwrap_err(),
                match reason {
                    "labels" => TextError::MissingLabels,
                    "provider" => TextError::MissingChatProvider,
                    "scores" => TextError::InvalidScores,
                    "model" => TextError::ProviderFailed,
                    _ => panic!("unknown fixture failure"),
                }
            ),
        }
        let mut calls = recorded_calls("rust-default", &default);
        calls.extend(recorded_calls("rust-named", &named));
        assert_eq!(calls, case.calls);
    }
}

#[tokio::test]
#[ignore = "requires the pinned published summarization and AI provider packages"]
async fn summarizer_matches_published_text_and_prompt_contracts() {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Utility {
        text: String,
        clean: String,
        words: usize,
        sentences: String,
        within_cap: bool,
        cache_key: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Comparison {
        input: SummarizeInput,
        replies: Vec<String>,
        config: Option<String>,
        calls: Vec<RecordedCall>,
        expected: Value,
        cache_key: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Reference {
        utilities: Vec<Utility>,
        comparisons: Vec<Comparison>,
        node_cache_key: String,
    }

    let directory = std::env::temp_dir().join(format!("rust-summary-reference-{}", Uuid::new_v4()));
    let path = directory.join("summaries.json");
    let rust_key = summarization::summary_key(&SummarizeInput {
        text: "rust cached source".into(),
        ..SummarizeInput::default()
    });
    let mut cache = SummaryCache::open(&path).unwrap();
    cache.set(
        rust_key,
        CachedSummary {
            summary: "The Rust cache wrote this summary.".into(),
            within_cap: None,
        },
    );
    cache.save().unwrap();
    let reference = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/summarization-reference.mjs"
        ))
        .arg(
            std::env::var_os("MOLECULE_TEST_SUMMARIZATION_LLM_JS_MODULE")
                .expect("set the published summarization provider path"),
        )
        .arg(&path)
        .output()
        .expect("the published provider fixture starts");
    assert!(
        reference.status.success(),
        "published summarization fixture failed"
    );
    let reference: Reference = serde_json::from_slice(&reference.stdout).unwrap();
    let cache = SummaryCache::open(&path).unwrap();
    assert_eq!(cache.entries().len(), 2);
    assert_eq!(
        cache.get(&reference.node_cache_key).unwrap().summary,
        "The published cache wrote this summary."
    );
    std::fs::remove_dir_all(directory).unwrap();
    assert_eq!(reference.utilities.len(), 15);
    assert_eq!(reference.comparisons.len(), 9);
    for utility in reference.utilities {
        assert_eq!(
            summarization::clean_summary(&utility.text),
            utility.clean,
            "{:?}",
            utility.text
        );
        assert_eq!(
            summarization::count_words(&utility.text),
            utility.words,
            "{:?}",
            utility.text
        );
        assert_eq!(
            summarization::first_sentences(&utility.text, 2),
            utility.sentences,
            "{:?}",
            utility.text
        );
        assert_eq!(
            summarization::meets_cap(&utility.text, Some(7)),
            utility.within_cap,
            "{:?}",
            utility.text
        );
        assert_eq!(
            summarization::summary_key(&SummarizeInput {
                text: utility.text,
                ..SummarizeInput::default()
            }),
            utility.cache_key
        );
    }
    for case in reference.comparisons {
        assert_eq!(summarization::summary_key(&case.input), case.cache_key);
        let responses = case
            .replies
            .iter()
            .map(|reply| {
                vec![
                    text(reply),
                    Event::Usage {
                        usage: Usage {
                            input_tokens: 37,
                            output_tokens: 29,
                            ..Usage::default()
                        },
                    },
                    done(17, 9),
                ]
            })
            .collect::<Vec<_>>();
        let default = Arc::new(FakeChat::new(responses.clone()));
        let named = Arc::new(FakeChat::new(responses.clone()));
        let direct = Arc::new(FakeChat::new(responses));
        let registry = Arc::new(Registry::default());
        registry.bond(AI, default.clone());
        registry.bond_named(AI, "rust-named", named.clone());
        let ai_provider = match case.config.as_deref() {
            None => None,
            Some("named") => Some(ChatSource::Named("rust-named".into())),
            Some("direct") => Some(ChatSource::Instance(direct.clone())),
            _ => panic!("unknown fixture provider configuration"),
        };
        let summary = summarization::Llm::new(
            &registry,
            LlmConfig {
                ai_provider,
                model: Some("rust-default-model".into()),
            },
        )
        .summarize(case.input)
        .await;
        match case.expected.as_str() {
            Some("no-summary") => assert_eq!(summary.unwrap_err(), TextError::NoSummary),
            Some("provider") => assert_eq!(summary.unwrap_err(), TextError::MissingChatProvider),
            None => assert_eq!(
                summary.unwrap(),
                serde_json::from_value::<SummarizeResult>(case.expected).unwrap()
            ),
            _ => panic!("unknown fixture outcome"),
        }
        let mut calls = recorded_calls("rust-default", &default);
        calls.extend(recorded_calls("rust-named", &named));
        calls.extend(recorded_calls("rust-direct", &direct));
        assert_eq!(calls, case.calls);
    }
}

#[tokio::test]
#[ignore = "requires the configured OpenAI sandbox credential"]
async fn summarizer_live_openai_returns_a_capped_synthetic_summary() {
    let key = std::env::var("OPENAI_API_KEY").expect("configure the OpenAI sandbox credential");
    let provider = OpenAi::new(Some(&key), OpenAiOptions::default())
        .unwrap_or_else(|_| panic!("OpenAI configuration unavailable"));
    let registry = Arc::new(Registry::default());
    registry.bond(AI, Arc::new(provider));
    let summary = summarization::Llm::new(&registry, LlmConfig::default()).summarize(SummarizeInput {
        text: "The synthetic Rust workshop introduced safe HTTP handlers. Attendees ran three local tests and verified that all three passed.".into(),
        format: Some(SummaryFormat::Tldr),
        max_words: Some(20),
        attempts: Some(2),
        focus: Some("the synthetic Rust workshop".into()),
        model: Some("gpt-4.1-mini".into()),
        ..SummarizeInput::default()
    }).await.unwrap_or_else(|_| panic!("live summarization failed"));
    assert_eq!(summary.within_cap, Some(true));
    assert!(summarization::count_words(&summary.summary) <= 20);
    assert!(summary.summary.to_ascii_lowercase().contains("rust"));
    let usage = summary
        .usage
        .expect("live summarization reports token usage");
    assert!(usage.input_tokens > 0 && usage.output_tokens > 0);
}

#[tokio::test]
#[ignore = "requires the configured OpenAI sandbox credential"]
async fn classifier_live_openai_returns_only_scoped_candidate_labels() {
    let key = std::env::var("OPENAI_API_KEY").expect("configure the OpenAI sandbox credential");
    let provider = OpenAi::new(Some(&key), OpenAiOptions::default())
        .unwrap_or_else(|_| panic!("OpenAI configuration unavailable"));
    let registry = Arc::new(Registry::default());
    registry.bond_named(AI, "rust-live-openai", Arc::new(provider));
    let result = classification::Llm::new(&registry)
        .classify(ClassifyInput {
            text: "Synthetic Rust fixture: please update the credit card on my latest invoice."
                .into(),
            labels: ["rust-billing", "rust-weather"].map(str::to_owned).to_vec(),
            instructions: Some(
                "Billing concerns credit cards and invoices. Weather concerns forecasts.".into(),
            ),
            model: Some("gpt-4.1-mini".into()),
            provider: Some("rust-live-openai".into()),
            ..ClassifyInput::default()
        })
        .await
        .unwrap_or_else(|_| panic!("live classification failed"));
    assert_eq!(result.top, "rust-billing");
    assert_eq!(result.labels.len(), 2);
    assert_eq!(result.labels[1].label, "rust-weather");
    assert!(
        result
            .labels
            .iter()
            .all(|label| (0.0..=1.0).contains(&label.score))
    );
    let usage = result
        .usage
        .expect("live classification reports token usage");
    assert!(usage.input_tokens > 0 && usage.output_tokens > 0);
}

#[tokio::test]
async fn classifier_resolves_chat_lazily_and_normalizes_only_requested_labels() {
    let registry = Arc::new(Registry::default());
    let classifier = Arc::new(classification::Llm::new(&registry));
    assert!(matches!(
        classification::require_provider(&registry),
        Err(TextError::MissingProvider)
    ));
    classification::set_named_provider(&registry, "rust-default", classifier.clone());
    assert!(classification::has_provider(&registry, None));
    assert!(classification::has_provider(
        &registry,
        Some("rust-default")
    ));
    assert!(!classification::has_provider(
        &registry,
        Some("rust-missing")
    ));
    let provider = classification::require_provider(&registry).unwrap();
    assert_eq!(provider.name(), "llm");
    assert_eq!(classification::get_all_providers(&registry).len(), 1);

    let input = ClassifyInput {
        labels: vec![
            "rust-missing".into(),
            "rust-a".into(),
            "rust-b".into(),
            "rust-{c}".into(),
        ],
        text: "A rust fixture".into(),
        multi_label: true,
        model: Some("rust-model".into()),
        instructions: Some("Use the test labels".into()),
        provider: Some("rust-chat".into()),
        ..ClassifyInput::default()
    };
    assert_eq!(
        provider.classify(ClassifyInput::default()).await,
        Err(TextError::MissingLabels)
    );
    assert_eq!(
        provider.classify(input.clone()).await,
        Err(TextError::MissingChatProvider)
    );
    let chat = Arc::new(FakeChat::new([
        vec![
            Event::Thinking {
                content: "rust-hidden".into(),
            },
            text("Model output:\n```json\n{\"scores\":{\"rust-a\":-2,"),
            text("\"rust-b\":1.45,\"rust-{c}\":\"0.2\",\"rust-hallucinated\":1}}\n``` trailing"),
            done(10, 5),
        ],
        vec![text("{\"notScores\":{}}"), done(1, 1)],
        vec![
            text("{\"scores\":{}}"),
            Event::Error {
                message: "opaque error".into(),
                error_key: None,
            },
        ],
    ]));
    registry.bond_named(AI, "rust-chat", chat.clone());
    let chosen = provider.classify(input.clone()).await.unwrap();
    assert_eq!(chosen.top, "rust-b");
    assert_eq!(
        chosen
            .labels
            .into_iter()
            .map(|score| (score.label, score.score))
            .collect::<Vec<_>>(),
        [
            ("rust-b".into(), 1.0),
            ("rust-{c}".into(), 0.2),
            ("rust-missing".into(), 0.0),
            ("rust-a".into(), 0.0)
        ],
    );
    assert_eq!(chosen.usage.unwrap().input_tokens, 10);
    assert_eq!(
        provider.classify(input.clone()).await,
        Err(TextError::InvalidScores)
    );
    assert_eq!(
        provider.classify(input.clone()).await,
        Err(TextError::ProviderFailed)
    );
    input.cancellation.cancel();
    assert_eq!(provider.classify(input).await, Err(TextError::Cancelled));
    let calls = chat.calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert!(!calls[0].stream);
    assert_eq!(calls[0].model.as_deref(), Some("rust-model"));
    assert_eq!(calls[0].temperature, Some(0.0));
    let prompt = calls[0].system.as_deref().unwrap();
    assert!(prompt.contains("Multiple labels may apply"));
    assert!(prompt.contains("Additional guidance: Use the test labels"));
    assert!(
        matches!(&calls[0].messages[0].content, Content::Text(text) if text.contains("Text to classify:\nA rust fixture"))
    );
}

#[tokio::test]
async fn classifier_uses_javascript_numeric_coercion_and_preserves_tie_order() {
    let registry = Arc::new(Registry::default());
    let output = json!({"scores":{
        "rust-bool":true,"rust-hex":"0x1","rust-array":["0.625"],
        "rust-nested":[["0.2"]],"rust-empty":[],"rust-negative":"-0",
        "rust-space":"\u{85}0.5","rust-missing":"Infinity"
    }});
    registry.bond(
        AI,
        Arc::new(FakeChat::new([vec![text(&output.to_string())]])),
    );
    let labels = [
        "rust-hex",
        "rust-bool",
        "rust-array",
        "rust-nested",
        "rust-empty",
        "rust-negative",
        "rust-space",
        "rust-missing",
    ];
    let result = classification::Llm::new(&registry)
        .classify(ClassifyInput {
            text: "rust-classification-fixture".to_owned(),
            labels: labels.map(str::to_owned).to_vec(),
            provider: Some(String::new()),
            ..ClassifyInput::default()
        })
        .await
        .unwrap();
    assert_eq!(result.top, "rust-hex");
    assert_eq!(
        result
            .labels
            .iter()
            .map(|item| item.label.as_str())
            .collect::<Vec<_>>(),
        labels
    );
    let scores = result
        .labels
        .iter()
        .map(|item| item.score)
        .collect::<Vec<_>>();
    assert_eq!(scores, [1.0, 1.0, 0.625, 0.2, 0.0, 0.0, 0.0, 0.0]);
    assert!(!scores[5].is_sign_negative());
}

#[tokio::test]
async fn summarizer_enforces_caps_retries_complete_sentences_and_aggregates_usage() {
    let chat = Arc::new(FakeChat::new([
        vec![
            text(
                "<thinking>ignore</thinking> **Summary:** \"This first answer contains too many words. A second sentence.\"",
            ),
            done(10, 20),
        ],
        vec![
            text("TL;DR: Rust **tests** pass. Trailing fragment"),
            done(30, 40),
        ],
        vec![
            text("This fabricated summary exceeds the narrow limit."),
            done(5, 8),
        ],
        vec![text("Unfinished words"), done(1, 3)],
        vec![text("  A normal answer.  "), done(1, 1)],
    ]));
    let registry = Arc::new(Registry::default());
    let summarizer = Arc::new(summarization::Llm::new(
        &registry,
        LlmConfig {
            ai_provider: Some(ChatSource::Instance(chat.clone())),
            model: Some("rust-default-model".into()),
        },
    ));
    summarization::set_named_provider(&registry, "rust-primary", summarizer.clone());
    assert!(summarization::has_provider(&registry, None));
    assert_eq!(summarization::get_all_providers(&registry).len(), 1);
    let result = summarization::require_provider(&registry)
        .unwrap()
        .summarize(SummarizeInput {
            text: "rust source".into(),
            model: Some("rust-override-model".into()),
            max_words: Some(3),
            format: Some(SummaryFormat::Tldr),
            focus: Some("the result".into()),
            ..SummarizeInput::default()
        })
        .await
        .unwrap();
    assert_eq!(result.summary, "Rust tests pass.");
    assert_eq!(result.within_cap, Some(true));
    assert_eq!(result.attempts, Some(2));
    let usage = result.usage.unwrap();
    assert_eq!((usage.input_tokens, usage.output_tokens), (40, 60));

    let too_long = summarizer
        .summarize(SummarizeInput {
            text: "rust source".into(),
            max_words: Some(1),
            attempts: Some(1),
            ..SummarizeInput::default()
        })
        .await
        .unwrap();
    assert_eq!(
        too_long.summary,
        "This fabricated summary exceeds the narrow limit."
    );
    assert_eq!(too_long.within_cap, Some(false));
    let no_sentence = summarizer
        .summarize(SummarizeInput {
            text: "rust source".into(),
            sentences: Some(1),
            attempts: Some(1),
            ..SummarizeInput::default()
        })
        .await;
    assert_eq!(no_sentence, Err(TextError::NoSummary));
    let plain = summarizer
        .summarize(SummarizeInput {
            text: "rust source".into(),
            max_length: Some(9),
            format: Some(SummaryFormat::Bullets),
            ..SummarizeInput::default()
        })
        .await
        .unwrap();
    assert_eq!(plain.summary, "A normal answer.");
    assert_eq!(plain.within_cap, None);
    let calls = chat.calls.lock().unwrap();
    assert_eq!(calls.len(), 5);
    assert_eq!(calls[0].max_tokens, Some(2048));
    assert!(
        calls[0]
            .system
            .as_deref()
            .unwrap()
            .contains("Focus on: the result")
    );
    assert_eq!(calls[0].model.as_deref(), Some("rust-override-model"));
    assert_eq!(calls[1].messages.len(), 3);
    assert!(
        matches!(&calls[1].messages[2].content, Content::Text(text) if text.contains("of at most 3 words"))
    );
    assert_eq!(calls[4].model.as_deref(), Some("rust-default-model"));
    assert!(
        calls[4]
            .system
            .as_deref()
            .unwrap()
            .contains("roughly 9 words max")
    );
    assert!(calls.iter().all(|call| !call.stream));
}

#[tokio::test]
async fn summary_cache_matches_node_keys_and_merges_independent_writes() {
    let directory = std::env::temp_dir().join(format!("rust-summary-{}", Uuid::new_v4()));
    let path = directory.join("rust-cache.json");
    let input = SummarizeInput {
        text: "  rust  sample\ntext ".into(),
        max_words: Some(5),
        sentences: Some(1),
        format: Some(SummaryFormat::Tldr),
        model: Some("rust-model".into()),
        ..SummarizeInput::default()
    };
    let key = summarization::summary_key(&input);
    assert_eq!(
        key,
        "060d6179fa919ef1720f969bb6f9d8175154251c0a1df2788b5b92778fbc212c"
    );
    let mut first = SummaryCache::open(&path).unwrap();
    let mut second = SummaryCache::open(&path).unwrap();
    let chat = Arc::new(FakeChat::new([
        vec![text("A cached rust answer."), done(2, 1)],
        vec![text("This rust summary is over the limit."), done(2, 1)],
    ]));
    let summarizer = summarization::Llm::new(
        &Arc::new(Registry::default()),
        LlmConfig {
            ai_provider: Some(ChatSource::Instance(chat.clone())),
            model: None,
        },
    );
    let first_request = summarization::summarize_cached(input.clone(), &mut first, &summarizer)
        .await
        .unwrap();
    assert!(!first_request.cached);
    assert_eq!(first_request.key, key);
    first.save().unwrap();
    second.set(
        "rust-other".into(),
        CachedSummary {
            summary: "Separate build.".into(),
            within_cap: Some(true),
        },
    );
    second.save().unwrap();
    let mut reopened = SummaryCache::open(&path).unwrap();
    assert_eq!(reopened.path(), path);
    assert_eq!(reopened.entries().len(), 2);
    let hit = summarization::summarize_cached(input, &mut reopened, &summarizer)
        .await
        .unwrap();
    assert!(hit.cached);
    assert_eq!(hit.result.summary, "A cached rust answer.");
    assert_eq!(hit.result.usage, None);
    let missed = summarization::summarize_cached(
        SummarizeInput {
            text: "another rust fixture".into(),
            max_words: Some(1),
            attempts: Some(1),
            ..SummarizeInput::default()
        },
        &mut reopened,
        &summarizer,
    )
    .await
    .unwrap();
    assert_eq!(missed.result.within_cap, Some(false));
    assert!(reopened.get(&missed.key).is_none());
    assert_eq!(chat.calls.lock().unwrap().len(), 2);
    std::fs::write(&path, b"{invalid").unwrap();
    assert!(SummaryCache::open(&path).unwrap().entries().is_empty());
    std::fs::remove_dir_all(directory).unwrap();
}

struct FakeChat {
    scripts: Mutex<VecDeque<Vec<Event>>>,
    calls: Mutex<Vec<Chat>>,
}

impl FakeChat {
    fn new(scripts: impl IntoIterator<Item = Vec<Event>>) -> Self {
        Self {
            scripts: Mutex::new(scripts.into_iter().collect()),
            calls: Mutex::new(Vec::new()),
        }
    }
}

impl AiProvider for FakeChat {
    fn name(&self) -> &str {
        "rust-test"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.calls.lock().unwrap().push(params);
        let script = self
            .scripts
            .lock()
            .unwrap()
            .pop_front()
            .expect("configure every fixture call");
        Box::pin(stream::iter(script.into_iter().map(Ok)))
    }
}

fn text(content: &str) -> Event {
    Event::Text {
        content: content.into(),
    }
}

fn done(input_tokens: u64, output_tokens: u64) -> Event {
    Event::Done {
        usage: Usage {
            input_tokens,
            output_tokens,
            ..Usage::default()
        },
        provider: None,
    }
}
