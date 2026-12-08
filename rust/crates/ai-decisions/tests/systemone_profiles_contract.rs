use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, Uri},
    routing::post,
};
use molecule_api::ai_decisions::{
    Answer, DecisionError, DecisionsProvider, Image, Input, Question, State as DecisionState,
};
use molecule_api_ai_decisions_providers::{Config, LiquidTarget, SystemOne};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn intern_decision_codec_omits_the_model_and_uses_its_image_object_protocol() {
    let (origin, fixture) = server().await;
    let provider = SystemOne::intern_decision(Config {
        endpoint: origin,
        ..Config::intern_decision()
    })
    .unwrap();
    assert_eq!(provider.name(), "intern-decision");
    let mut request = input();
    request.model = Some("rust-ignored".into());
    request.images.push(image("image/gif"));
    let outcome = provider.decide(request).await.unwrap();
    assert!(matches!(
        outcome.answers["__proto__"],
        Answer::YesNo {
            answer: true,
            probability: 0.82,
            ..
        }
    ));
    let mut rejected = input();
    rejected.images.push(image("image/svg+xml"));
    assert_eq!(
        provider.decide(rejected).await.unwrap_err(),
        DecisionError::ImagesUnsupported
    );
    let requests = fixture.0.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/rust-fixture/v1/decisions");
    assert_eq!(requests[0].body["questions"]["__proto__"]["type"], "noul");
    assert_eq!(
        requests[0].body["images"][0],
        json!({"type":"image/gif","data":"AAECAw=="})
    );
    assert!(requests[0].body.get("model").is_none());
}

#[tokio::test]
async fn jeff_codec_sends_data_urls_and_enforces_text_and_image_checkpoint_limits() {
    let (origin, fixture) = server().await;
    let provider = SystemOne::jeff(
        Config {
            endpoint: origin,
            api_key: Some("rust-fixture-bearer".into()),
            ..Config::jeff()
        },
        Some(2),
    )
    .unwrap();
    assert_eq!(provider.name(), "jeff");
    let mut request = input();
    request.images.push(image("image/webp"));
    request.model = Some(String::new());
    provider.decide(request).await.unwrap();
    let mut high = input();
    high.questions.insert(
        "too-many".into(),
        Question::Choice {
            instructions: "Rust fixture".into(),
            criteria: [
                ("a".into(), "A".into()),
                ("b".into(), "B".into()),
                ("c".into(), "C".into()),
            ]
            .into(),
        },
    );
    assert_eq!(
        provider.decide(high).await.unwrap_err(),
        DecisionError::InvalidQuestions
    );
    let mut score = input();
    score.questions.insert(
        "too-many".into(),
        Question::Score {
            instructions: "Rust fixture".into(),
            criteria: vec!["level".into(); 11],
        },
    );
    assert_eq!(
        provider.decide(score).await.unwrap_err(),
        DecisionError::InvalidQuestions
    );
    let mut gif = input();
    gif.images.push(image("image/gif"));
    assert_eq!(
        provider.decide(gif).await.unwrap_err(),
        DecisionError::ImagesUnsupported
    );
    let requests = fixture.0.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/rust-fixture/v1/systemone");
    assert!(requests[0].authenticated);
    assert_eq!(requests[0].body["model"], "jeff-latest");
    assert_eq!(
        requests[0].body["images"][0],
        "data:image/webp;base64,AAECAw=="
    );
}

#[tokio::test]
async fn kev_codec_supports_large_text_choices_but_refuses_images_and_cancels() {
    let (origin, fixture) = server().await;
    let provider = SystemOne::kev(
        Config {
            endpoint: origin,
            ..Config::kev()
        },
        None,
    )
    .unwrap();
    assert_eq!(provider.name(), "kev");
    let mut request = input();
    request.questions.insert(
        "choice".into(),
        Question::Choice {
            instructions: "Choose the matching fixture".into(),
            criteria: (0..100)
                .map(|index| (format!("rust-{index}"), format!("Rust option {index}")))
                .collect(),
        },
    );
    let result = provider.decide(request).await.unwrap();
    assert!(
        matches!(&result.answers["choice"], Answer::Choice { choice, .. } if choice == "rust-2")
    );
    let mut image_request = input();
    image_request.images.push(image("image/png"));
    assert_eq!(
        provider.decide(image_request).await.unwrap_err(),
        DecisionError::ImagesUnsupported
    );
    let mut cancelled = input();
    let cancellation = CancellationToken::new();
    cancellation.cancel();
    cancelled.cancellation = Some(cancellation);
    assert_eq!(
        provider.decide(cancelled).await.unwrap_err(),
        DecisionError::Cancelled
    );
    let requests = fixture.0.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].body["model"], "kev-latest");
    assert!(requests[0].body.get("images").is_none());
}

#[tokio::test]
async fn liquid_d1_codec_distinguishes_hosted_and_local_routing_and_free_model_limits() {
    let (origin, fixture) = server().await;
    let hosted = SystemOne::liquid_d1(
        Config::liquid_d1(LiquidTarget::Hosted),
        LiquidTarget::Hosted,
    );
    assert_eq!(hosted.err(), Some(DecisionError::MissingApiKey));
    let hosted = SystemOne::liquid_d1(
        Config {
            endpoint: origin.clone(),
            api_key: Some("rust-fixture-bearer".into()),
            timeout: Duration::from_secs(2),
            ..Config::liquid_d1(LiquidTarget::Hosted)
        },
        LiquidTarget::Hosted,
    )
    .unwrap();
    let local = SystemOne::liquid_d1(
        Config {
            endpoint: origin,
            ..Config::liquid_d1(LiquidTarget::SelfHosted)
        },
        LiquidTarget::SelfHosted,
    )
    .unwrap();
    let mut request = input();
    request.images.push(image("image/png"));
    hosted.decide(request.clone()).await.unwrap();
    local.decide(request.clone()).await.unwrap();
    request.model = Some("d1:free".into());
    assert_eq!(
        hosted.decide(request).await.unwrap_err(),
        DecisionError::ImagesUnsupported
    );
    let requests = fixture.0.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].path, "/rust-fixture/decisions/v1/systemone");
    assert!(requests[0].authenticated);
    assert_eq!(requests[1].path, "/rust-fixture/v1/systemone");
    assert!(!requests[1].authenticated);
    assert_eq!(requests[0].body["model"], "d1");
    assert_eq!(
        requests[0].body["images"][0],
        json!({"content_type":"image/png","base64":"AAECAw=="})
    );
    assert_eq!(requests[0].body, requests[1].body);
}

fn input() -> Input {
    Input {
        questions: [(
            "__proto__".into(),
            Question::YesNo {
                instructions: "Does the fixture describe a Rust note?".into(),
                criteria: None,
            },
        )]
        .into(),
        state: DecisionState::Text("This fixture describes a Rust note.".into()),
        images: Vec::new(),
        model: None,
        min_confidence: Some(0.9),
        cancellation: None,
    }
}

fn image(mime: &str) -> Image {
    Image {
        mime_type: mime.into(),
        data: "AAECAw==".into(),
    }
}

struct Recorded {
    path: String,
    authenticated: bool,
    body: Value,
}

#[derive(Default)]
struct Fixture(Mutex<Vec<Recorded>>);

async fn server() -> (String, Arc<Fixture>) {
    let state = Arc::new(Fixture::default());
    let app = Router::new()
        .route("/rust-fixture/v1/decisions", post(handle))
        .route("/rust-fixture/v1/systemone", post(handle))
        .route("/rust-fixture/decisions/v1/systemone", post(handle))
        .with_state(state.clone());
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}/rust-fixture", socket.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    (origin, state)
}

async fn handle(
    State(fixture): State<Arc<Fixture>>,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let authenticated = headers
        .get("authorization")
        .is_some_and(|value| value == "Bearer rust-fixture-bearer");
    let mut answers = serde_json::Map::new();
    for (name, question) in body["questions"].as_object().unwrap() {
        let answer = if question["type"] == "choice" {
            json!({"choice":"rust-2","probabilities":{"rust-2":0.9}})
        } else {
            json!({"noul":0.82})
        };
        answers.insert(name.clone(), answer);
    }
    fixture.0.lock().unwrap().push(Recorded {
        path: uri.path().into(),
        authenticated,
        body,
    });
    Json(json!({"answers":answers,"usage":{"input_tokens":19,"output_tokens":5}}))
}
