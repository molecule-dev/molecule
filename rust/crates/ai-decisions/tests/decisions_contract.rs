use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State as AxumState,
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use indexmap::IndexMap;
use molecule_api::{
    ai_decisions::{
        self, AI_DECISIONS, Answer, DecisionError, DecisionsClient, DecisionsProvider, Image,
        Input, Question, State, YesNoCriteria,
    },
    bond::Registry,
    http::HttpError,
    secrets::Definitions,
};
use molecule_api_ai_decisions_providers::{
    Config, DEFAULT_JEV_MODEL, DEFAULT_JEV_URL, DEFAULT_LAYA_URL, SystemOne,
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::Notify, task::JoinHandle, time::timeout};
use tokio_util::sync::CancellationToken;

const FIXTURE: &str = "rust-synthetic-typesafe-credential";

struct Server {
    endpoint: String,
    task: JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn fixture(app: Router) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let endpoint = format!("http://{}", listener.local_addr().expect("local endpoint"));
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("loopback server");
    });
    Server { endpoint, task }
}

fn input() -> Input {
    Input {
        state: State::Text("rust-synthetic support ticket example".to_owned()),
        questions: IndexMap::from([
            (
                "department".to_owned(),
                Question::Choice {
                    instructions: "Which team handles this ticket?".to_owned(),
                    criteria: IndexMap::from([
                        ("billing".to_owned(), "payments".to_owned()),
                        ("technical".to_owned(), "software".to_owned()),
                    ]),
                },
            ),
            (
                "urgency".to_owned(),
                Question::Score {
                    instructions: "How urgent is the ticket?".to_owned(),
                    criteria: vec!["low".to_owned(), "medium".to_owned(), "high".to_owned()],
                },
            ),
            (
                "refund".to_owned(),
                Question::YesNo {
                    instructions: "Does the ticket ask for a refund?".to_owned(),
                    criteria: Some(YesNoCriteria {
                        yes: Some("requests a refund".to_owned()),
                        no: Some("asks for information only".to_owned()),
                    }),
                },
            ),
        ]),
        images: Vec::new(),
        model: None,
        min_confidence: Some(0.75),
        cancellation: None,
    }
}

#[tokio::test]
async fn jev_systemone_retries_and_preserves_typed_answer_shapes() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route("/v1/systemone", post(jev))
        .with_state(attempts.clone());
    let fake = fixture(app).await;
    let mut config = Config::jev(FIXTURE.to_owned());
    config.endpoint.clone_from(&fake.endpoint);
    config.headers.insert(
        "x-rust-fixture",
        "rust-extra-header".parse().expect("header"),
    );
    let provider = SystemOne::jev(config).expect("Jev config");
    let registry = Registry::default();
    assert!(matches!(
        ai_decisions::require(&registry),
        Err(DecisionError::MissingProvider)
    ));
    ai_decisions::bond_named(&registry, "rust-jev", Arc::new(provider));
    assert_eq!(
        registry
            .get_named(AI_DECISIONS, "rust-jev")
            .expect("named")
            .name(),
        "jev"
    );
    let result = ai_decisions::require(&registry)
        .expect("default")
        .decide(input())
        .await
        .expect("green loopback answer");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    let answer = serde_json::to_value(result).expect("public JSON");
    assert_eq!(
        answer,
        json!({
            "model":"rust-jev-fixture-v1", "usage":{"inputTokens":52,"outputTokens":3},
            "answers":{
                "department":{"type":"choice","choice":"billing","probabilities":{"billing":0.75,"technical":0.25},"confidence":0.75,"lowConfidence":false},
                "urgency":{"type":"score","score":1.25,"level":1,"probabilities":[0.0,0.75,0.25],"confidence":0.75,"lowConfidence":false},
                "refund":{"type":"yesNo","probability":0.25,"answer":false,"confidence":0.75,"lowConfidence":false}
            }
        })
    );
}

async fn jev(
    AxumState(attempts): AxumState<Arc<AtomicUsize>>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> impl IntoResponse {
    assert!(
        headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| value.as_bytes() == format!("Bearer {FIXTURE}").as_bytes())
    );
    assert_eq!(headers["x-rust-fixture"], "rust-extra-header");
    assert_eq!(request["model"], "jev-latest");
    assert_eq!(
        request["questions"]["refund"],
        json!({"type":"noul","instructions":"Does the ticket ask for a refund?","criteria":{"true":"requests a refund","false":"asks for information only"}})
    );
    assert_eq!(request["questions"]["department"]["type"], "choice");
    assert_eq!(
        request["questions"]["urgency"]["criteria"],
        json!(["low", "medium", "high"])
    );
    if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "0.01")],
        )
            .into_response();
    }
    Json(json!({
        "model":"rust-jev-fixture-v1", "usage":{"input_tokens":52,"output_tokens":3},
        "answers": {
            "department":{"type":"choice","choice":"invalid","probabilities":{"billing":0.75,"technical":0.25},"confidence":0.01},
            "urgency":{"type":"score","probabilities":{"0":-0.01,"1":0.75,"2":0.25},"confidence":0.01},
            "refund":{"type":"noul","noul":0.25,"confidence":0.01}
        }
    })).into_response()
}

#[tokio::test]
async fn laya_keyless_fixture_and_named_default_rules() {
    let mock = fixture(Router::new().route(
        "/v1/systemone",
        post(
            |headers: HeaderMap, Json(request): Json<Value>| async move {
                assert!(!headers.contains_key(header::AUTHORIZATION));
                assert!(request.get("model").is_none());
                assert_eq!(
                    request["questions"]["refund"]["criteria"]["true"],
                    "requests a refund"
                );
                Json(json!({"answers":{"refund":{"noul":1.5}}}))
            },
        ),
    ))
    .await;
    let provider = Arc::new(
        SystemOne::laya(Config {
            endpoint: mock.endpoint.clone(),
            ..Config::laya()
        })
        .expect("Laya config"),
    );
    let mut request = input();
    request.questions.retain(|id, _| id == "refund");
    request.min_confidence = None;
    let registry = Registry::default();
    registry.bond_named(AI_DECISIONS, "rust-one", provider.clone());
    assert_eq!(
        ai_decisions::require(&registry)
            .expect("single named fallback")
            .name(),
        "laya"
    );
    registry.bond_named(AI_DECISIONS, "rust-two", provider.clone());
    assert!(ai_decisions::get(&registry).is_none());
    registry.bond(AI_DECISIONS, provider.clone());
    let result = ai_decisions::require(&registry)
        .expect("configured default")
        .decide(request)
        .await
        .expect("keyless fixture");
    assert_eq!(
        serde_json::to_value(result).expect("answer JSON"),
        json!({"answers":{"refund":{"type":"yesNo","probability":1.0,"answer":true,"confidence":1.0}}})
    );
}

#[tokio::test]
async fn jev_and_laya_support_full_option_limits_dynamic_headers_and_secret_definitions() {
    assert_eq!(DEFAULT_JEV_URL, "https://api.typesafe.ai");
    assert_eq!(DEFAULT_JEV_MODEL, "jev-latest");
    assert_eq!(DEFAULT_LAYA_URL, "http://localhost:8000");

    let defs = Definitions::default();
    SystemOne::register_jev_secrets(&defs);
    SystemOne::register_laya_secrets(&defs);
    assert!(defs.get("TYPESAFE_API_KEY").is_some_and(|d| d.required));
    assert!(defs.get("LAYA_URL").is_some_and(|d| !d.required));
    assert!(defs.get("LAYA_API_KEY").is_some_and(|d| !d.required));

    let mock = fixture(Router::new().route(
        "/v1/systemone",
        post(|headers: HeaderMap, Json(body): Json<Value>| async move {
            assert_eq!(headers["x-cloud-token"], "fresh-token");
            let mut answers = serde_json::Map::new();
            for (id, q) in body["questions"].as_object().unwrap() {
                if q["type"] == "choice" {
                    let first = q["criteria"]
                        .as_object()
                        .unwrap()
                        .keys()
                        .next()
                        .unwrap()
                        .clone();
                    answers.insert(
                        id.clone(),
                        json!({"choice": first, "probabilities": { first: 0.9 }}),
                    );
                } else {
                    answers.insert(id.clone(), json!({"probabilities": {"0": 0.9}}));
                }
            }
            Json(json!({"model": body.get("model").cloned().unwrap_or(Value::Null), "answers": answers}))
        }),
    ))
    .await;

    // Jev accepts up to 255 choices and honors per-call model override + dynamic headers
    let jev = SystemOne::jev(
        Config {
            endpoint: mock.endpoint.clone(),
            ..Config::jev(FIXTURE.to_owned())
        }
        .with_headers_provider(|| async {
            let mut map = HeaderMap::new();
            map.insert("x-cloud-token", "fresh-token".parse().unwrap());
            Ok(map)
        }),
    )
    .unwrap();
    let mut jev_req = input();
    jev_req.model = Some("jev-custom".into());
    jev_req.questions = IndexMap::from([(
        "many".into(),
        Question::Choice {
            instructions: "pick from 255".into(),
            criteria: (0..255).map(|i| (format!("c{i}"), "d".into())).collect(),
        },
    )]);
    let jev_out = jev.decide(jev_req).await.unwrap();
    assert_eq!(jev_out.model.as_deref(), Some("jev-custom"));

    // Laya accepts up to 100 choices and 32 score levels
    let laya = SystemOne::laya(
        Config {
            endpoint: mock.endpoint.clone(),
            ..Config::laya()
        }
        .with_headers_provider(|| async {
            let mut map = HeaderMap::new();
            map.insert("x-cloud-token", "fresh-token".parse().unwrap());
            Ok(map)
        }),
    )
    .unwrap();
    let mut laya_req = input();
    laya_req.questions = IndexMap::from([
        (
            "hundred".into(),
            Question::Choice {
                instructions: "pick from 100".into(),
                criteria: (0..100).map(|i| (format!("k{i}"), "d".into())).collect(),
            },
        ),
        (
            "scale32".into(),
            Question::Score {
                instructions: "score 32".into(),
                criteria: (0..32).map(|i| format!("l{i}")).collect(),
            },
        ),
    ]);
    let laya_out = laya.decide(laya_req).await.unwrap();
    assert_eq!(laya_out.answers.len(), 2);
}

#[tokio::test]
async fn decisions_reject_unsupported_inputs_and_cancel_during_retry() {
    let called = Arc::new(Notify::new());
    let app = Router::new().route(
        "/v1/systemone",
        post({
            let called = called.clone();
            move || async move {
                called.notify_one();
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    [(header::RETRY_AFTER, "10")],
                    FIXTURE,
                )
            }
        }),
    );
    let mock = fixture(app).await;
    let provider = Arc::new(
        SystemOne::jev(Config {
            endpoint: mock.endpoint.clone(),
            ..Config::jev(FIXTURE.to_owned())
        })
        .expect("Jev config"),
    );
    let mut unsupported = input();
    unsupported.images.push(Image {
        mime_type: "image/png".into(),
        data: "rust-image".into(),
    });
    assert_eq!(
        provider.decide(unsupported).await,
        Err(DecisionError::ImagesUnsupported)
    );
    let mut request = input();
    let token = CancellationToken::new();
    request.cancellation = Some(token.clone());
    let worker = tokio::spawn(async move { provider.decide(request).await });
    timeout(Duration::from_secs(2), called.notified())
        .await
        .expect("request delivered");
    token.cancel();
    assert_eq!(
        timeout(Duration::from_secs(2), worker)
            .await
            .expect("cancellation deadline")
            .expect("worker"),
        Err(DecisionError::Cancelled)
    );
    let strict = SystemOne::jev(Config {
        endpoint: mock.endpoint.clone(),
        retries: 0,
        ..Config::jev(FIXTURE.to_owned())
    })
    .expect("strict config");
    let error = strict.decide(input()).await.unwrap_err();
    assert_eq!(error, DecisionError::Http(HttpError::Rejected(503)));
    assert!(!format!("{error} {error:?}").contains(FIXTURE));
    assert!(matches!(
        SystemOne::jev(Config::jev(String::new())),
        Err(DecisionError::MissingApiKey)
    ));
}

#[tokio::test]
#[ignore = "uses the configured TypeSafe AI key with one synthetic decision"]
async fn jev_live_classifies_one_synthetic_statement() {
    let api_key = std::env::var("TYPESAFE_API_KEY").expect("configured TypeSafe key");
    let provider = SystemOne::jev(Config::jev(api_key)).expect("Jev provider");
    let registry = Registry::default();
    let decisions = DecisionsClient::new(&registry);
    decisions
        .set_named_provider("jev", Arc::new(provider))
        .expect("register typed decision provider");
    registry
        .validate_bonds()
        .expect("the application has a default provider");
    let mut request = input();
    request.state =
        State::Text("rust-synthetic example: Please refund my duplicate payment.".to_owned());
    request.questions.retain(|id, _| id == "refund");
    let result = decisions
        .require_provider()
        .expect("configured Jev decision provider")
        .decide(request)
        .await
        .expect("authenticated synthetic decision");
    assert_eq!(result.answers.len(), 1);
    let Answer::YesNo {
        probability,
        answer,
        confidence,
    } = &result.answers["refund"]
    else {
        panic!("expected a typed answer");
    };
    assert!((0.0..=1.0).contains(probability));
    assert_eq!(*answer, *probability >= 0.5);
    assert_eq!(confidence.confidence, probability.max(1.0 - probability));
}
