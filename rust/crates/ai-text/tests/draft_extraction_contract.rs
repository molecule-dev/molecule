use std::{
    collections::VecDeque,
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
    composer::{ComposeOptions, Length, Reply, Tone, compose_email},
    extraction::{
        ExtractOptions, Field, FieldType, extract_fields, extract_fields_validated,
        missing_required_fields,
    },
};
use serde_json::json;

#[tokio::test]
async fn composer_uses_named_chat_and_recovers_typed_fenced_drafts_and_plain_text() {
    let registry = Registry::default();
    let options = ComposeOptions {
        brief: "Share the public Rust project demo schedule".into(),
        audience: Some("the team".into()),
        sender_name: Some("Rust Project".into()),
        tone: Tone::Friendly,
        length: Length::Short,
        in_reply_to: Some(Reply {
            from: Some("team@example.test".into()),
            subject: Some("Demo times".into()),
            body: "The demo is next week.".into(),
        }),
        model: Some("rust-fixture-model".into()),
        provider: Some("rust-draft-fixture".into()),
        ..ComposeOptions::default()
    };
    assert_eq!(
        compose_email(&registry, options.clone()).await,
        Err(TextError::MissingChatProvider)
    );
    let provider = Arc::new(Mock::new([
        vec![
            Event::Thinking {
                content: "internal provider note".into(),
            },
            text("Before the result:\n```json\n{\"subject\":\"Demo schedule\","),
            text(
                "\"body\":\"Hello team,\\nThe demo is next week.\\nRust Project\",\"reasoning\":\"Short and friendly\"}\n```",
            ),
            done(),
        ],
        vec![text("A plain draft without JSON."), done()],
    ]));
    registry.bond_named(AI, "rust-draft-fixture", provider.clone());
    let draft = compose_email(&registry, options.clone()).await.unwrap();
    assert_eq!(draft.subject, "Demo schedule");
    assert_eq!(
        draft.body,
        "Hello team,\nThe demo is next week.\nRust Project"
    );
    assert_eq!(draft.reasoning.as_deref(), Some("Short and friendly"));
    let fallback = compose_email(&registry, options.clone()).await.unwrap();
    assert_eq!(fallback.subject, "(draft failed)");
    assert_eq!(fallback.body, "A plain draft without JSON.");
    assert_eq!(fallback.reasoning.as_deref(), Some("malformed JSON"));
    options.cancellation.cancel();
    assert_eq!(
        compose_email(&registry, options).await,
        Err(TextError::Cancelled)
    );
    let calls = provider.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].model.as_deref(), Some("rust-fixture-model"));
    assert_eq!(calls[0].temperature, Some(0.4));
    assert!(calls[0].stream);
    let Content::Text(prompt) = &calls[0].messages[0].content else {
        panic!("expected one text prompt");
    };
    for expected in [
        "Rust Project",
        "friendly",
        "3–5 sentences",
        "the team",
        "Demo times",
        "The demo is next week.",
    ] {
        assert!(prompt.contains(expected));
    }
}

#[tokio::test]
async fn composer_matches_the_default_prompt_and_preserves_partial_output_after_an_in_band_error() {
    let registry = Registry::default();
    let failure = Event::Error {
        message: "rust fixture provider event".into(),
        error_key: None,
    };
    let provider = Arc::new(Mock::new([
        vec![
            text("```JSON\nResult: {\"subject\":\"\","),
            failure.clone(),
            text("\"body\":\"\"} after the result\n```"),
        ],
        vec![text("A partial draft"), failure],
    ]));
    registry.bond(AI, provider.clone());
    let options = ComposeOptions {
        brief: "Share the rust demo.".into(),
        ..ComposeOptions::default()
    };
    let empty = compose_email(&registry, options.clone()).await.unwrap();
    assert_eq!(
        serde_json::to_value(empty).unwrap(),
        json!({"subject":"","body":""})
    );
    let partial = compose_email(&registry, options).await.unwrap();
    assert_eq!(
        serde_json::to_value(partial).unwrap(),
        json!({"subject":"(draft failed)","body":"A partial draft","reasoning":"malformed JSON"})
    );

    let calls = provider.calls.lock().unwrap();
    assert_eq!(calls[0].messages.len(), 1);
    let Content::Text(prompt) = &calls[0].messages[0].content else {
        panic!("expected a text prompt")
    };
    assert_eq!(
        prompt,
        r#"You are drafting an email on behalf of the user.

Brief: Share the rust demo.
Audience: a general professional audience
Tone: professional — measured, neutral, polite
Length: medium — 1–2 short paragraphs

Respond with ONLY a JSON object:
{
  "subject": "...",
  "body": "...",
  "reasoning": "..."
}

Body should be the email text (no headers). Use \n for line breaks. End with the sender's name if a sender was specified."#
    );
}

#[tokio::test]
#[ignore = "requires the configured OpenAI sandbox credential"]
async fn composer_live_openai_produces_a_typed_email_without_sending_it() {
    let key = std::env::var("OPENAI_API_KEY").expect("configure the OpenAI sandbox credential");
    let provider = OpenAi::new(Some(&key), OpenAiOptions::default())
        .unwrap_or_else(|_| panic!("OpenAI configuration unavailable"));
    let registry = Registry::default();
    registry.bond(AI, Arc::new(provider));
    let draft = compose_email(&registry, ComposeOptions {
        brief: "Write a short email confirming the fictional Rust fixture meeting on Friday. Mention Friday in the email body.".into(),
        sender_name: Some("Rust Fixture".into()),
        length: Length::Short,
        model: Some("gpt-4o-mini".into()),
        ..ComposeOptions::default()
    }).await.unwrap_or_else(|_| panic!("live email composer request failed"));
    assert!(!draft.subject.trim().is_empty() && draft.subject != "(draft failed)");
    assert!(draft.body.to_lowercase().contains("friday"));
}

#[tokio::test]
async fn extraction_validates_field_types_confidence_and_required_fields() {
    let registry = Registry::default();
    let provider = Arc::new(Mock::new([
        vec![
            text("Here is the result: {\"data\":{\"supplier\":\"Rust fixtures\","),
            text("\"total\":12.5,\"date\":\"2026-02-30\",\"optional\":true,\"invented\":2},"),
            text(
                "\"confidence\":{\"supplier\":0.9,\"total\":2,\"optional\":\"high\",\"invented\":1},\"reasoning\":\"Fixture\"} trailing.",
            ),
            done(),
        ],
        vec![text("malformed output"), done()],
        vec![Event::Error {
            message: "synthetic provider failure".into(),
            error_key: None,
        }],
    ]));
    registry.bond(AI, provider.clone());
    let options = ExtractOptions {
        text: "Table: Rust fixtures, total 12.50.".into(),
        context: Some("Invoice demonstration".into()),
        fields: vec![
            field("supplier", FieldType::String, true),
            field("total", FieldType::Number, true),
            field("date", FieldType::Date, true),
            field("optional", FieldType::Boolean, false),
        ],
        ..ExtractOptions::default()
    };
    let extraction = extract_fields_validated(&registry, options.clone())
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&extraction).unwrap(),
        json!({
            "data":{"supplier":"Rust fixtures","total":12.5,"date":null,"optional":true},
            "confidence":{"supplier":0.9},"reasoning":"Fixture",
        })
    );
    assert_eq!(
        missing_required_fields(&extraction, &options.fields),
        ["date"]
    );
    let malformed = extract_fields_validated(&registry, options.clone())
        .await
        .unwrap();
    assert!(malformed.data.is_empty());
    assert_eq!(
        missing_required_fields(&malformed, &options.fields),
        ["supplier", "total", "date"]
    );
    assert_eq!(
        malformed.reasoning.as_deref(),
        Some("AI returned malformed JSON")
    );
    let mut invalid = options.clone();
    invalid.fields.push(field("total", FieldType::String, true));
    assert_eq!(
        extract_fields_validated(&registry, invalid).await,
        Err(TextError::InvalidExtraction)
    );
    assert_eq!(
        extract_fields_validated(&registry, options).await,
        Err(TextError::ProviderFailed)
    );
    let calls = provider.calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0].temperature, Some(0.0));
    let Content::Text(prompt) = &calls[0].messages[0].content else {
        panic!("expected a text prompt");
    };
    assert!(prompt.contains("\"total\" (number) (REQUIRED)"));
    assert!(prompt.contains("Invoice demonstration"));
    assert!(prompt.contains("12.50"));
}

#[tokio::test]
async fn extraction_preserves_the_typescript_result_shape_and_required_field_order() {
    let registry = Registry::default();
    let provider = Arc::new(Mock::new([
        vec![
            text(
                "Here is the extracted data:\n```json\n{\"data\":{\"supplier\":\"Rust fixtures\",\"total\":null},",
            ),
            Event::Error {
                message: "fixture stream event".into(),
                error_key: None,
            },
            text(
                "\"confidence\":{\"supplier\":0.99},\"reasoning\":\"fixture\"}\n```\nHope this helps!",
            ),
        ],
        vec![text("unstructured output")],
    ]));
    let options = ExtractOptions {
        text: "An invoice from Rust fixtures.".into(),
        context: Some("Vendor invoice".into()),
        fields: vec![
            field("supplier", FieldType::String, true),
            field("date", FieldType::Date, true),
            field("total", FieldType::Number, true),
            field("notes", FieldType::String, false),
        ],
        model: Some("rust-fixture-model".into()),
        temperature: Some(0.5),
        ..ExtractOptions::default()
    };
    assert_eq!(
        extract_fields(&registry, options.clone()).await,
        Err(TextError::MissingChatProvider)
    );
    registry.bond(AI, provider.clone());
    let output = extract_fields(&registry, options.clone()).await.unwrap();
    assert_eq!(
        serde_json::to_value(&output).unwrap(),
        json!({"data":{"supplier":"Rust fixtures","total":null},"confidence":{"supplier":0.99},"reasoning":"fixture"})
    );
    assert_eq!(
        missing_required_fields(&output, &options.fields),
        ["date", "total"]
    );
    let malformed = extract_fields(&registry, options).await.unwrap();
    assert_eq!(
        serde_json::to_value(malformed).unwrap(),
        json!({"data":{},"reasoning":"AI returned malformed JSON"})
    );

    let calls = provider.calls.lock().unwrap();
    assert_eq!(calls[0].temperature, Some(0.5));
    assert_eq!(calls[0].model.as_deref(), Some("rust-fixture-model"));
    assert!(calls[0].stream);
    let Content::Text(prompt) = &calls[0].messages[0].content else {
        panic!("expected a text prompt")
    };
    assert_eq!(
        prompt,
        r#"You are extracting structured data from a document.

Document context: Vendor invoice

Extract the following fields. Return null for fields you cannot find.

Fields to extract:
- "supplier" (string) (REQUIRED): Fixture supplier
- "date" (date) (REQUIRED): Fixture date
- "total" (number) (REQUIRED): Fixture total
- "notes" (string): Fixture notes

Respond with ONLY a JSON object in this shape:
{
  "data": { "<field_name>": <value or null>, ... },
  "confidence": { "<field_name>": 0.0-1.0, ... },
  "reasoning": "..."
}

Document text:
An invoice from Rust fixtures."#
    );
}

#[tokio::test]
#[ignore = "requires the configured OpenAI sandbox credential"]
async fn extraction_live_openai_extracts_a_public_invoice_and_reports_missing_fields() {
    let key = std::env::var("OPENAI_API_KEY").expect("configure the OpenAI sandbox credential");
    let provider = OpenAi::new(Some(&key), OpenAiOptions::default())
        .unwrap_or_else(|_| panic!("OpenAI configuration unavailable"));
    let registry = Registry::default();
    registry.bond(AI, Arc::new(provider));
    let options = ExtractOptions {
        text: "Synthetic invoice RUST-42. Total: 12.50 USD. No payment date is listed.".into(),
        context: Some("A fictional invoice for a public interoperability test".into()),
        fields: vec![
            Field {
                description: "Exact alphanumeric invoice identifier".into(),
                ..field("invoice", FieldType::String, true)
            },
            Field {
                description: "Total amount as a JSON number".into(),
                ..field("total", FieldType::Number, true)
            },
            Field {
                description: "Actual payment date if stated, otherwise null".into(),
                ..field("payment_date", FieldType::Date, true)
            },
        ],
        model: Some("gpt-4o-mini".into()),
        ..ExtractOptions::default()
    };
    let fields = options.fields.clone();
    let result = extract_fields(&registry, options)
        .await
        .unwrap_or_else(|_| panic!("live document extraction request failed"));
    assert_eq!(
        result
            .data
            .get("invoice")
            .and_then(serde_json::Value::as_str),
        Some("RUST-42")
    );
    assert_eq!(
        result.data.get("total").and_then(serde_json::Value::as_f64),
        Some(12.5)
    );
    assert_eq!(missing_required_fields(&result, &fields), ["payment_date"]);
}

fn field(name: &str, field_type: FieldType, required: bool) -> Field {
    Field {
        name: name.to_owned(),
        description: format!("Fixture {name}"),
        field_type,
        required,
    }
}

fn text(content: &str) -> Event {
    Event::Text {
        content: content.into(),
    }
}

fn done() -> Event {
    Event::Done {
        usage: Usage::default(),
        provider: None,
    }
}

struct Mock {
    replies: Mutex<VecDeque<Vec<Event>>>,
    calls: Mutex<Vec<Chat>>,
}

impl Mock {
    fn new(replies: impl IntoIterator<Item = Vec<Event>>) -> Self {
        Self {
            replies: Mutex::new(replies.into_iter().collect()),
            calls: Mutex::new(Vec::new()),
        }
    }
}

impl AiProvider for Mock {
    fn name(&self) -> &str {
        "draft-extraction-fixture"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.calls.lock().unwrap().push(params);
        let events = self
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .expect("one reply per test request");
        Box::pin(stream::iter(events.into_iter().map(Ok)))
    }
}
