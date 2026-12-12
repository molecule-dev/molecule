use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

use futures_util::stream;
use molecule_api::{
    ai::{AI, AiClient, AiProvider, Chat, ChatStream, Content, Event, ProviderError},
    bond::Registry,
    config::{CONFIG, ConfigProvider, Values},
    database::{Cell, DATABASE, Database, Parameter},
    logger::{Entry, LOGGER, Level, Logger},
    secrets::SecretValue,
};
use molecule_api_ai_pipelines::{
    Error,
    moderation::{
        self, Action, AuditDialect, Category, ErrorAction, Input, Policy, Resource, Score,
    },
    quiz::{self, Difficulty, Generate, QuestionType, Response},
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::json;
use uuid::Uuid;

#[tokio::test]
async fn quiz_pipeline_parses_model_wrappers_and_grades_only_submitted_known_questions() {
    let fixture = Arc::new(Fixture::new([
        answer(
            "Here is the result:\n\x60\x60\x60json\n{\"source_summary\":\"Lighting\",\"questions\":[{\"id\":\"q1\",\"type\":\"multiple_choice\",\"prompt\":\"What color is the lamp?\",\"options\":[\"blue\",\"green\"],\"answer\":\"blue\"},{\"id\":\"q2\",\"type\":\"short_answer\",\"prompt\":\"What is the subject?\",\"answer\":\"lamp\"}]}\n\x60\x60\x60\nEnd.",
        ),
        answer(
            "Grading result: [{\"question_id\":\"q1\",\"submitted\":\"blue\",\"correct\":true,\"score\":1.0},{\"question_id\":\"q2\",\"submitted\":\"light\",\"correct\":false,\"score\":0.33,\"feedback\":\"Related, but broader.\"}]",
        ),
        answer("[{\"question_id\":\"q1\",\"submitted\":\"blue\",\"correct\":true,\"score\":3.0} ]"),
        answer("unstructured output"),
    ]));
    let registry = Registry::default();
    registry.bond(AI, fixture.clone());
    let quiz = quiz::generate(
        &registry,
        Generate {
            source: "The lamp is blue.".into(),
            question_count: std::num::NonZeroUsize::new(2),
            difficulty: Difficulty::Easy,
            model: Some("rust-model".into()),
            ..Generate::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(quiz.source_summary.as_deref(), Some("Lighting"));
    assert_eq!(quiz.questions[0].kind, QuestionType::MultipleChoice);
    let submitted = [
        Response {
            question_id: "q1".into(),
            submitted: "blue".into(),
        },
        Response {
            question_id: "q2".into(),
            submitted: "light".into(),
        },
    ];
    let grade = quiz::grade(&registry, &quiz, &submitted, None)
        .await
        .unwrap();
    assert_eq!((grade.total, grade.earned, grade.percentage), (2, 1.33, 67));
    assert_eq!(
        grade.responses[1].feedback.as_deref(),
        Some("Related, but broader.")
    );
    assert_eq!(
        quiz::grade(&registry, &quiz, &submitted[..1], None)
            .await
            .unwrap_err(),
        Error::InvalidOutput
    );
    let unexpected = [Response {
        question_id: "rust-unknown".into(),
        submitted: "blue".into(),
    }];
    assert_eq!(
        quiz::grade(&registry, &quiz, &unexpected, None)
            .await
            .unwrap_err(),
        Error::InvalidInput
    );
    assert!(
        quiz::generate(
            &registry,
            Generate {
                source: "Rust reference".into(),
                ..Generate::default()
            }
        )
        .await
        .unwrap()
        .questions
        .is_empty()
    );
    let captured = fixture.requests.lock().unwrap();
    assert_eq!(captured.len(), 4);
    assert_eq!(captured[0].temperature, Some(0.3));
    assert_eq!(captured[0].model.as_deref(), Some("rust-model"));
    let Content::Text(prompt) = &captured[0].messages[0].content else {
        panic!("expected prompt");
    };
    assert!(prompt.contains("- 2 questions") && prompt.contains("- Difficulty: easy"));
    assert!(prompt.ends_with("The lamp is blue."));
}

#[tokio::test]
async fn quiz_uses_the_typescript_answer_key_and_preserves_text_after_in_band_events() {
    let registry = Registry::default();
    let responses = [Response {
        question_id: "rust-q1".into(),
        submitted: "A".into(),
    }];
    let quiz: quiz::Quiz = serde_json::from_value(serde_json::json!({
        "questions":[{"id":"rust-q1","type":"multiple_choice","prompt":"Which?","answer":"A","options":["A","B"],"explanation":"fixture explanation"}]
    })).unwrap();
    let fixture = Arc::new(Fixture::new([vec![
        Ok(Event::Error { message: "rust application fixture provider event".into(), error_key: None }),
        Ok(Event::Text { content: "[{\"question_id\":\"rust-q1\",\"submitted\":\"A\",\"correct\":true,\"score\":0.75}]".into() }),
    ]]));
    registry.bond(AI, fixture.clone());
    let result = quiz::grade(&registry, &quiz, &responses, Some("rust-grader".into()))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        serde_json::json!({
            "responses":[{"question_id":"rust-q1","submitted":"A","correct":true,"score":0.75}],
            "total":1,"earned":0.75,"percentage":75
        })
    );
    let calls = fixture.requests.lock().unwrap();
    let Content::Text(prompt) = &calls[0].messages[0].content else {
        panic!("expected grading prompt")
    };
    assert_eq!(calls[0].model.as_deref(), Some("rust-grader"));
    assert_eq!(calls[0].temperature, Some(0.3));
    assert!(prompt.ends_with(
        r#"Answer key:
[
  {
    "id": "rust-q1",
    "type": "multiple_choice",
    "prompt": "Which?",
    "answer": "A",
    "options": [
      "A",
      "B"
    ]
  }
]

Student responses:
[
  {
    "question_id": "rust-q1",
    "submitted": "A"
  }
]"#
    ));
}

#[tokio::test]
async fn quiz_supports_all_question_types_and_grades_an_empty_quiz_as_zero() {
    let registry = Registry::default();
    let answers = serde_json::json!({"questions":[
        {"id":"rust-choice","type":"multiple_choice","prompt":"Which?","options":["A","B"],"answer":"B"},
        {"id":"rust-true","type":"true_false","prompt":"Is it true?","answer":"true"},
        {"id":"rust-short","type":"short_answer","prompt":"What?","answer":"fixture"},
        {"id":"rust-blank","type":"fill_in_the_blank","prompt":"This is a ___.","answer":"fixture"},
    ]});
    let model = Arc::new(Fixture::new([answer(&answers.to_string()), answer("[]")]));
    assert!(matches!(
        quiz::generate(
            &registry,
            Generate {
                source: "Rust fixture".into(),
                ..Generate::default()
            }
        )
        .await,
        Err(Error::MissingProvider)
    ));
    registry.bond_named(AI, "rust-quiz-fixture", model.clone());
    let kinds = vec![
        QuestionType::MultipleChoice,
        QuestionType::TrueFalse,
        QuestionType::ShortAnswer,
        QuestionType::FillInTheBlank,
    ];
    let generated = quiz::generate(
        &registry,
        Generate {
            source: "Rust fixture".into(),
            question_count: std::num::NonZeroUsize::new(4),
            types: Some(kinds),
            difficulty: Difficulty::Hard,
            model: Some("rust-quiz".into()),
        },
    )
    .await
    .unwrap();
    assert_eq!(serde_json::to_value(generated).unwrap(), answers);
    let grade = quiz::grade(&registry, &quiz::Quiz::default(), &[], None)
        .await
        .unwrap();
    assert_eq!((grade.total, grade.earned, grade.percentage), (0, 0.0, 0));
    assert!(grade.responses.is_empty());
    let calls = model.requests.lock().unwrap();
    assert_eq!(calls[0].model.as_deref(), Some("rust-quiz"));
    let Content::Text(prompt) = &calls[0].messages[0].content else {
        panic!("expected source prompt")
    };
    assert!(prompt.contains("4 questions\n- Question types: multiple_choice, true_false, short_answer, fill_in_the_blank\n- Difficulty: hard"));
}

#[tokio::test]
async fn moderation_routes_in_band_and_malformed_model_failures_without_logging_content() {
    let fixture = Arc::new(Fixture::new([
        vec![Ok(Event::Error {
            message: "rust-synthetic-sensitive-value".into(),
            error_key: None,
        })],
        answer("{\"scores\":[],\"reasoning\":\"no actual verdict\"}"),
        answer(
            "\x60\x60\x60json\n{\"scores\":{\"spam\":0.95,\"pii\":0.9},\"reasoning\":\"Review\"}\n\x60\x60\x60",
        ),
    ]));
    let registry = Arc::new(Registry::default());
    registry.bond(AI, fixture);
    let logs = Arc::new(Logs::default());
    registry.bond(LOGGER, logs.clone());
    let flagged = moderation::moderate(
        &registry,
        Input {
            content: "rust-synthetic-sensitive-value",
            ..Input::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        (flagged.action, flagged.flagged, flagged.errored),
        (Action::Flag, true, Some(true))
    );
    assert!(!flagged.reasoning.contains("rust-synthetic-sensitive-value"));
    let strict = Policy {
        on_error: Some(ErrorAction::Block),
        ..Policy::default()
    };
    let blocked = moderation::moderate(
        &registry,
        Input {
            content: "fixture",
            policy: Some(&strict),
            audit: Some(false),
            ..Input::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        (blocked.action, blocked.errored),
        (Action::Block, Some(true))
    );
    let normal = moderation::moderate(
        &registry,
        Input {
            content: "fixture",
            audit: Some(false),
            ..Input::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        (normal.action, normal.matched_category, normal.errored),
        (Action::Flag, Some(Category::Pii), None)
    );
    let classified = moderation::apply_policy(
        vec![Score {
            category: Category::Spam,
            score: 0.1,
        }],
        "clean".into(),
        &Policy::default(),
    );
    assert_eq!(
        (classified.action, classified.flagged),
        (Action::Allow, false)
    );
    let logs = logs.0.lock().unwrap();
    assert_eq!(logs.iter().filter(|log| log.0 == Level::Error).count(), 2);
    assert!(
        logs.iter()
            .any(|log| log.0 == Level::Warn && log.1.contains("audit"))
    );
    assert!(!format!("{logs:?}").contains("rust-synthetic-sensitive-value"));
}

#[tokio::test]
async fn moderation_classifies_ordered_coercible_scores_and_distinguishes_invalid_categories() {
    let fixture = Arc::new(Fixture::new([
        answer(
            r#"{"scores":{"spam":"0.9","hate":true,"pii":[0.8],"safe":"not a number","violence":"Infinity","illegal":-1},"reasoning":false}"#,
        ),
        answer(r#"{"scores":{},"reasoning":"no category exceeded zero"}"#),
        answer(
            r#"{"scores":{"safe":0,"rust-invalid":0.4},"reasoning":"rust-synthetic-sensitive-value"}"#,
        ),
    ]));
    let registry = Registry::default();
    registry.bond_named(AI, "rust-classifier", fixture);
    assert_eq!(
        serde_json::to_value(
            moderation::classify(&registry, "rust-fixture")
                .await
                .unwrap()
        )
        .unwrap(),
        json!({"scores":[
            {"category":"spam","score":0.9},
            {"category":"hate","score":1.0},
            {"category":"pii","score":0.8},
            {"category":"safe","score":0.0},
            {"category":"violence","score":1.0},
            {"category":"illegal","score":0.0}
        ],"reasoning":""})
    );
    let unflagged = moderation::classify(&registry, "rust-empty-scores")
        .await
        .unwrap();
    assert!(unflagged.error.is_none() && unflagged.scores.is_empty());
    assert_eq!(unflagged.reasoning, "no category exceeded zero");
    let rejected = moderation::classify(&registry, "rust-unknown-category")
        .await
        .unwrap();
    assert_eq!(rejected.error, Some(Error::InvalidOutput));
    assert_eq!(
        rejected.reasoning,
        "classifier returned invalid category scores"
    );
    assert!(rejected.scores.is_empty());
}

#[tokio::test]
async fn moderation_reports_missing_or_ambiguous_configuration_without_a_decision() {
    let registry = Arc::new(Registry::default());
    assert!(matches!(
        moderation::classify(&registry, "rust-fixture").await,
        Err(ProviderError::Missing(_))
    ));
    let logs = Arc::new(Logs::default());
    registry.bond(LOGGER, logs.clone());
    let ai = AiClient::new(&registry);
    let model = Arc::new(Fixture::new([]));
    ai.set_named_provider("rust-first", model.clone()).unwrap();
    ai.set_named_provider("rust-second", model).unwrap();
    assert!(matches!(
        moderation::moderate(&registry, Input::default()).await,
        Err(ProviderError::Ambiguous(_))
    ));
    assert!(logs.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn moderation_error_policy_uses_scoped_config_and_prefers_the_explicit_policy() {
    struct Preference(&'static str);
    impl ConfigProvider for Preference {
        fn get(&self, key: &str) -> Option<SecretValue> {
            (key == "MODERATION_ON_ERROR").then(|| SecretValue::new(self.0))
        }

        fn get_all(&self) -> Values {
            Values::from([("MODERATION_ON_ERROR".into(), SecretValue::new(self.0))])
        }
    }

    let use_configuration = Policy {
        on_error: None,
        ..Policy::default()
    };
    let explicit = Policy {
        on_error: Some(ErrorAction::Flag),
        ..Policy::default()
    };
    for (configuration, expected) in [
        ("BLOCK", Action::Block),
        ("allow", Action::Allow),
        ("unknown", Action::Flag),
    ] {
        let registry = Arc::new(Registry::default());
        registry.bond(CONFIG, Arc::new(Preference(configuration)));
        registry.bond(LOGGER, Arc::new(Logs::default()));
        registry.bond(
            AI,
            Arc::new(Fixture::new((0..2).map(|_| {
                vec![Ok(Event::Error {
                    message: "rust-private-provider-diagnostic".into(),
                    error_key: None,
                })]
            }))),
        );
        for (policy, action) in [(&use_configuration, expected), (&explicit, Action::Flag)] {
            let decision = moderation::moderate(
                &registry,
                Input {
                    content: "rust-test",
                    policy: Some(policy),
                    audit: Some(false),
                    ..Input::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(decision.action, action);
            assert_eq!(decision.flagged, action != Action::Allow);
            assert_eq!(decision.errored, Some(true));
            assert_eq!(
                decision.reasoning,
                "classifier failed to return a usable signal"
            );
        }
    }
}

#[tokio::test]
async fn moderation_writes_the_scoped_audit_contract_in_sqlite() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    audit_contract(Arc::new(db), AuditDialect::Sqlite).await;
}

#[tokio::test]
#[ignore = "requires an isolated rust-* PostgreSQL database"]
async fn moderation_writes_the_scoped_audit_contract_in_postgres() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set isolated PostgreSQL fixture");
    assert!(
        url.split('/')
            .nth(3)
            .is_some_and(|path| path.starts_with("rust-"))
    );
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    audit_contract(Arc::new(db), AuditDialect::Postgres).await;
}

async fn audit_contract(db: Arc<dyn Database>, dialect: AuditDialect) {
    moderation::install_audit(db.as_ref(), dialect)
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    registry.bond(DATABASE, db.clone());
    registry.bond(
        AI,
        Arc::new(Fixture::new([answer(
            "{\"scores\":{\"spam\":4.1},\"reasoning\":\"Frequent repetition\"}",
        )])),
    );
    let owner = Uuid::new_v4();
    let expected_excerpt = format!("{}❄", "🌕".repeat(249));
    let content = format!("{expected_excerpt}🌕rust-trailing-text");
    let decision = moderation::moderate(
        &registry,
        Input {
            content: &content,
            owner_id: Some(owner),
            resource: Some(Resource {
                kind: "rust-article",
                id: "rust-example",
            }),
            ..Input::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(decision.matched_category, Some(Category::Spam));
    assert_eq!(decision.scores[0].score, 1.0);
    let result = db.query("SELECT content_excerpt, decision, matched_category, scores, resource_type, resource_id FROM moderation_audit_log WHERE owner_id = $1", &[Parameter::Uuid(owner)]).await.unwrap();
    assert_eq!(result.rows.len(), 1);
    let row = &result.rows[0];
    assert_eq!(row["content_excerpt"], Cell::Text(expected_excerpt));
    assert_eq!(row["decision"], Cell::Text("flag".into()));
    assert_eq!(row["matched_category"], Cell::Text("spam".into()));
    assert_eq!(row["resource_type"], Cell::Text("rust-article".into()));
    assert_eq!(row["resource_id"], Cell::Text("rust-example".into()));
    let scores: serde_json::Value = match &row["scores"] {
        Cell::Text(text) => serde_json::from_str(text).unwrap(),
        Cell::Json(value) => value.clone(),
        _ => panic!("expected persisted moderation scores"),
    };
    assert_eq!(scores[0]["category"], "spam");
    db.query(
        "DELETE FROM moderation_audit_log WHERE owner_id = $1",
        &[Parameter::Uuid(owner)],
    )
    .await
    .unwrap();
}

struct Fixture {
    answers: Mutex<VecDeque<Vec<Result<Event, molecule_api::ai::ChatError>>>>,
    requests: Mutex<Vec<Chat>>,
}

impl Fixture {
    fn new(
        answers: impl IntoIterator<Item = Vec<Result<Event, molecule_api::ai::ChatError>>>,
    ) -> Self {
        Self {
            answers: Mutex::new(answers.into_iter().collect()),
            requests: Mutex::default(),
        }
    }
}

impl AiProvider for Fixture {
    fn name(&self) -> &str {
        "rust-moderation-fixture"
    }

    fn chat(&self, request: Chat) -> ChatStream<'_> {
        self.requests.lock().unwrap().push(request);
        let events = self
            .answers
            .lock()
            .unwrap()
            .pop_front()
            .expect("one fixture response per request");
        Box::pin(stream::iter(events))
    }
}

fn answer(text: &str) -> Vec<Result<Event, molecule_api::ai::ChatError>> {
    vec![Ok(Event::Text {
        content: text.into(),
    })]
}

#[derive(Default)]
struct Logs(Mutex<Vec<(Level, String, String)>>);

impl Logger for Logs {
    fn emit(&self, event: Entry<'_>) {
        self.0.lock().unwrap().push((
            event.level,
            event.message.into(),
            serde_json::to_string(event.fields).unwrap(),
        ));
    }
}
