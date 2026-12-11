use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode, Uri, header},
    response::IntoResponse,
    routing::post,
};
use molecule_api::{
    ai_decisions::{
        Answer, DecisionError, DecisionsProvider, Image, Input, Question, State as DecisionState,
    },
    http::HttpError,
    secrets::Definitions,
};
use molecule_api_ai_decisions_providers::{
    Config, DEFAULT_INTERN_DECISION_URL, DEFAULT_JEFF_MAX_OPTIONS, DEFAULT_JEFF_MODEL,
    DEFAULT_JEFF_URL, DEFAULT_KEV_MAX_OPTIONS, DEFAULT_KEV_MODEL, DEFAULT_KEV_TIMEOUT,
    DEFAULT_KEV_URL, DEFAULT_LIQUID_D1_MODEL, DEFAULT_LIQUID_D1_TIMEOUT, DEFAULT_LIQUID_D1_URL,
    HOSTED_LIQUID_D1_PATH, LiquidD1, LiquidD1Config, LiquidTarget, SELF_HOSTED_D1_PATH, SystemOne,
};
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

#[tokio::test]
async fn intern_decision_enforces_limits_registers_secrets_and_resolves_dynamic_headers() {
    assert_eq!(DEFAULT_INTERN_DECISION_URL, "http://127.0.0.1:7860");
    let definitions = Definitions::default();
    SystemOne::register_intern_decision_secrets(&definitions);
    assert!(definitions.get("INTERN_DECISION_URL").is_some());
    assert!(definitions.get("INTERN_DECISION_API_KEY").is_some());

    let attempts = Arc::new(AtomicUsize::new(0));
    let seen_headers = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
    let app = Router::new().route(
        "/v1/decisions",
        post({
            let attempts = attempts.clone();
            let seen_headers = seen_headers.clone();
            move |headers: HeaderMap, Json(body): Json<Value>| {
                let attempts = attempts.clone();
                let seen_headers = seen_headers.clone();
                async move {
                    seen_headers.lock().unwrap().push(
                        headers
                            .get("x-hosting-auth")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned),
                    );
                    assert!(body.get("model").is_none());
                    if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                        return (
                            StatusCode::SERVICE_UNAVAILABLE,
                            [(header::RETRY_AFTER, "0.01")],
                        )
                            .into_response();
                    }
                    Json(json!({
                        "model": "intern-decision",
                        "answers": { "__proto__": { "noul": 0.7 } },
                        "usage": { "input_tokens": 11, "output_tokens": 1 }
                    }))
                    .into_response()
                }
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}///", socket.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });

    let token_seq = Arc::new(AtomicUsize::new(0));
    let config = Config {
        endpoint,
        ..Config::intern_decision()
    }
    .with_headers_provider({
        let token_seq = token_seq.clone();
        move || {
            let n = token_seq.fetch_add(1, Ordering::SeqCst) + 1;
            async move {
                let mut map = HeaderMap::new();
                map.insert("x-hosting-auth", format!("tok-{n}").parse().unwrap());
                Ok(map)
            }
        }
    });
    let provider = SystemOne::intern_decision(config).unwrap();
    let outcome = provider.decide(input()).await.unwrap();
    assert_eq!(outcome.model.as_deref(), Some("intern-decision"));
    assert_eq!(
        *seen_headers.lock().unwrap(),
        vec![Some("tok-1".into()), Some("tok-2".into())]
    );

    // > 16 questions refused before sending
    let mut too_many_questions = input();
    too_many_questions.questions.clear();
    for i in 0..17 {
        too_many_questions.questions.insert(
            format!("q{i}"),
            Question::YesNo {
                instructions: "check".into(),
                criteria: None,
            },
        );
    }
    assert_eq!(
        provider.decide(too_many_questions).await.unwrap_err(),
        DecisionError::InvalidQuestions
    );

    // > 62 options refused before sending
    let mut too_many_options = input();
    too_many_options.questions.insert(
        "big".into(),
        Question::Choice {
            instructions: "pick".into(),
            criteria: (0..63).map(|i| (format!("k{i}"), "v".into())).collect(),
        },
    );
    assert_eq!(
        provider.decide(too_many_options).await.unwrap_err(),
        DecisionError::InvalidQuestions
    );

    // > 8 images refused before sending
    let mut too_many_images = input();
    too_many_images.images = vec![image("image/png"); 9];
    assert_eq!(
        provider.decide(too_many_images).await.unwrap_err(),
        DecisionError::RequestTooLarge
    );

    server.abort();
}

#[tokio::test]
async fn jeff_defaults_model_registers_secrets_and_resolves_dynamic_headers() {
    assert_eq!(DEFAULT_JEFF_URL, "http://localhost:8000");
    assert_eq!(DEFAULT_JEFF_MODEL, "jeff-latest");
    assert_eq!(DEFAULT_JEFF_MAX_OPTIONS, 26);
    let definitions = Definitions::default();
    SystemOne::register_jeff_secrets(&definitions);
    assert!(definitions.get("JEFF_URL").is_some());
    assert!(definitions.get("JEFF_API_KEY").is_some());

    let attempts = Arc::new(AtomicUsize::new(0));
    let models = Arc::new(Mutex::new(Vec::<String>::new()));
    let app = Router::new().route(
        "/v1/systemone",
        post({
            let attempts = attempts.clone();
            let models = models.clone();
            move |headers: HeaderMap, Json(body): Json<Value>| {
                let attempts = attempts.clone();
                let models = models.clone();
                async move {
                    assert_eq!(headers["x-proxy-auth"], "dynamic-jeff");
                    models
                        .lock()
                        .unwrap()
                        .push(body["model"].as_str().unwrap().to_owned());
                    if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                        return (
                            StatusCode::from_u16(529).unwrap(),
                            [(header::RETRY_AFTER, "0.01")],
                        )
                            .into_response();
                    }
                    Json(json!({
                        "model": "jeff-qwen3.5-0.8b",
                        "answers": {
                            "__proto__": { "noul": 0.91 },
                            "wide": { "choice": "k30", "probabilities": { "k30": 0.9 } }
                        }
                    }))
                    .into_response()
                }
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", socket.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });

    // Empty/None model falls back to jeff-latest, and raised max_choices allows 31 options
    let config = Config {
        endpoint,
        model: None,
        ..Config::jeff()
    }
    .with_headers_provider(|| async {
        let mut map = HeaderMap::new();
        map.insert("x-proxy-auth", "dynamic-jeff".parse().unwrap());
        Ok(map)
    });
    let provider = SystemOne::jeff(config, Some(40)).unwrap();

    let mut req = input();
    req.questions.insert(
        "wide".into(),
        Question::Choice {
            instructions: "pick one".into(),
            criteria: (0..31).map(|i| (format!("k{i}"), "opt".into())).collect(),
        },
    );
    let outcome = provider.decide(req).await.unwrap();
    assert!(matches!(&outcome.answers["wide"], Answer::Choice { choice, .. } if choice == "k30"));
    assert_eq!(
        *models.lock().unwrap(),
        vec!["jeff-latest".to_owned(), "jeff-latest".to_owned()]
    );

    // > 4 images refused before sending
    let mut too_many_images = input();
    too_many_images.images = vec![image("image/png"); 5];
    assert_eq!(
        provider.decide(too_many_images).await.unwrap_err(),
        DecisionError::RequestTooLarge
    );

    server.abort();
}

#[tokio::test]
async fn kev_defaults_model_enforces_limits_registers_secrets_and_does_not_retry_422() {
    assert_eq!(DEFAULT_KEV_URL, "http://localhost:8008");
    assert_eq!(DEFAULT_KEV_MODEL, "kev-latest");
    assert_eq!(DEFAULT_KEV_MAX_OPTIONS, 255);
    assert_eq!(DEFAULT_KEV_TIMEOUT, Duration::from_secs(120));
    let definitions = Definitions::default();
    SystemOne::register_kev_secrets(&definitions);
    assert!(definitions.get("KEV_URL").is_some());
    assert!(definitions.get("KEV_API_KEY").is_some());

    let hits = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/v1/systemone",
        post({
            let hits = hits.clone();
            move |headers: HeaderMap, Json(body): Json<Value>| {
                let hits = hits.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(headers["x-modal-key"], "modal-v1");
                    if body["model"] == "trigger-422" {
                        return (
                            StatusCode::UNPROCESSABLE_ENTITY,
                            Json(json!({"detail": "state exceeds 65536 tokens"})),
                        )
                            .into_response();
                    }
                    Json(json!({
                        "model": body["model"],
                        "answers": { "__proto__": { "noul": 0.85 } }
                    }))
                    .into_response()
                }
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", socket.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });

    let config = Config {
        endpoint: endpoint.clone(),
        model: Some(String::new()),
        ..Config::kev()
    }
    .with_headers_provider(|| async {
        let mut map = HeaderMap::new();
        map.insert("x-modal-key", "modal-v1".parse().unwrap());
        Ok(map)
    });
    let provider = SystemOne::kev(config, None).unwrap();
    let outcome = provider.decide(input()).await.unwrap();
    assert_eq!(outcome.model.as_deref(), Some("kev-latest"));

    // 422 is never retried
    let mut req422 = input();
    req422.model = Some("trigger-422".into());
    assert_eq!(
        provider.decide(req422).await.unwrap_err(),
        DecisionError::Http(HttpError::Rejected(422))
    );
    assert_eq!(hits.load(Ordering::SeqCst), 2);

    // 256 choice options refused before sending
    let mut over_limit = input();
    over_limit.questions.insert(
        "huge".into(),
        Question::Choice {
            instructions: "pick".into(),
            criteria: (0..256).map(|i| (format!("k{i}"), "opt".into())).collect(),
        },
    );
    assert_eq!(
        provider.decide(over_limit).await.unwrap_err(),
        DecisionError::InvalidQuestions
    );

    // Lowered maxOptions enforced
    let narrowed = SystemOne::kev(
        Config {
            endpoint,
            ..Config::kev()
        },
        Some(2),
    )
    .unwrap();
    let mut three = input();
    three.questions.insert(
        "small".into(),
        Question::Score {
            instructions: "rate".into(),
            criteria: vec!["a".into(), "b".into(), "c".into()],
        },
    );
    assert_eq!(
        narrowed.decide(three).await.unwrap_err(),
        DecisionError::InvalidQuestions
    );

    server.abort();
}

#[tokio::test]
async fn liquid_d1_re_mints_headers_on_retry_handles_missing_answers_and_non_json_2xx() {
    assert_eq!(DEFAULT_LIQUID_D1_URL, "https://api.liquid.ai");
    assert_eq!(HOSTED_LIQUID_D1_PATH, "/decisions/v1/systemone");
    assert_eq!(SELF_HOSTED_D1_PATH, "/v1/systemone");
    assert_eq!(DEFAULT_LIQUID_D1_MODEL, "d1");
    assert_eq!(DEFAULT_LIQUID_D1_TIMEOUT, Duration::from_secs(30));

    let definitions = Definitions::default();
    LiquidD1::register_secrets(&definitions);
    assert!(definitions.get("LIQUID_API_KEY").is_some());
    assert!(definitions.get("LIQUID_BASE_URL").is_some());
    assert!(definitions.get("LIQUID_DECISIONS_URL").is_some());

    let mode = Arc::new(Mutex::new("retry-then-ok"));
    let attempts = Arc::new(AtomicUsize::new(0));
    let seen_auth = Arc::new(Mutex::new(Vec::<String>::new()));
    let app = Router::new().route(
        "/decisions/v1/systemone",
        post({
            let mode = mode.clone();
            let attempts = attempts.clone();
            let seen_auth = seen_auth.clone();
            move |headers: HeaderMap, Json(_body): Json<Value>| {
                let mode = mode.clone();
                let attempts = attempts.clone();
                let seen_auth = seen_auth.clone();
                async move {
                    if let Some(auth) = headers
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                    {
                        seen_auth.lock().unwrap().push(auth.to_owned());
                    }
                    match *mode.lock().unwrap() {
                        "retry-then-ok" => {
                            if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                                return (
                                    StatusCode::from_u16(529).unwrap(),
                                    [(header::RETRY_AFTER, "0.01")],
                                )
                                    .into_response();
                            }
                            Json(json!({
                                "model": "d1",
                                "answers": { "__proto__": { "noul": 0.9 } }
                            }))
                            .into_response()
                        }
                        "missing-answer" => Json(json!({ "answers": {} })).into_response(),
                        _ => (StatusCode::OK, "<html>gateway interstitial</html>").into_response(),
                    }
                }
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", socket.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });

    let mint = Arc::new(AtomicUsize::new(0));
    let provider = LiquidD1::new(LiquidD1Config {
        api_key: Some("liquid_initial".into()),
        base_url: Some(endpoint),
        headers_provider: Some(Arc::new({
            let mint = mint.clone();
            move || {
                let n = mint.fetch_add(1, Ordering::SeqCst) + 1;
                Box::pin(async move {
                    let mut map = HeaderMap::new();
                    map.insert(
                        header::AUTHORIZATION,
                        format!("Bearer minted-{n}").parse().unwrap(),
                    );
                    Ok(map)
                })
            }
        })),
        ..LiquidD1Config::default()
    });
    assert_eq!(provider.name(), "liquid-d1");

    let outcome = provider.decide(input()).await.unwrap();
    assert_eq!(outcome.model.as_deref(), Some("d1"));
    assert_eq!(
        *seen_auth.lock().unwrap(),
        vec!["Bearer minted-1".to_owned(), "Bearer minted-2".to_owned()]
    );

    *mode.lock().unwrap() = "missing-answer";
    assert_eq!(
        provider.decide(input()).await.unwrap_err(),
        DecisionError::InvalidAnswer
    );

    *mode.lock().unwrap() = "non-json-2xx";
    assert_eq!(
        provider.decide(input()).await.unwrap_err(),
        DecisionError::Http(HttpError::InvalidResponse)
    );

    server.abort();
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
