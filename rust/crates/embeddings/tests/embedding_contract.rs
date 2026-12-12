use std::num::NonZeroUsize;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing::post};
use molecule_api::embeddings::{
    Batch, Content, Embedder, InputType, Media, MediaSource, Modality, Options, Task,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::Definitions;
use molecule_api::vector::Embedding;
use molecule_api_embeddings::{
    Gemini, GeminiError, GeminiOptions, Molecule, MoleculeError, MoleculeOptions, OpenAi,
    OpenAiOptions, prefix,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use url::Url;

async fn serve(app: Router) -> (String, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (address, server)
}

async fn molecule(
    State(published): State<mpsc::UnboundedSender<Value>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-molecule-fixture"
    );
    let count = body["input"].as_array().unwrap().len();
    let first = body["input"][0].as_str().unwrap();
    let response = match first {
        "rust-budget-refusal" => (
            StatusCode::PAYMENT_REQUIRED,
            Json(json!({"errorKey":"broker.error.budgetExceeded","error":"rust-private-body"})),
        )
            .into_response(),
        "rust-proxy-refusal" => (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "2.5")],
            "rust-proxy-page",
        )
            .into_response(),
        "rust-body-code" => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "Thu, 01 Jan 1970 00:00:00 GMT")],
            Json(
                json!({"errorKey":"broker.error.unknownDetail","code":"broker.error.rateLimited"}),
            ),
        )
            .into_response(),
        "rust-overlong-error" => (
            StatusCode::PAYMENT_REQUIRED,
            [(header::RETRY_AFTER, "-1")],
            Json(json!({"errorKey":"broker.error.budgetExceeded","error":"z".repeat(8192)})),
        )
            .into_response(),
        "rust-invalid-vectors" => Json(json!({"embeddings":[[]]})).into_response(),
        "rust-wrong-response-object" => Json(json!([])).into_response(),
        "rust-bad-json" => "rust-invalid-response".into_response(),
        "rust-partial-usage" => Json(json!({
            "embeddings": [[1.0,0.0]], "usage":{"promptTokens":3.0,"totalTokens":-7}
        }))
        .into_response(),
        _ => Json(json!({
            "embeddings":vec![[1.0,0.0];count], "model":body["model"],
            "usage":{"promptTokens":count*2,"totalTokens":count*3}
        }))
        .into_response(),
    };
    published.send(body).unwrap();
    response
}

#[tokio::test]
async fn molecule_hosted_batches_by_count_and_utf16_and_validates_before_sending() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/api/v1/services/embeddings/embed", post(molecule))
        .with_state(observed);
    let (base_url, worker) = serve(app).await;
    let provider = Molecule::new(
        Some("rust-molecule-fixture"),
        MoleculeOptions {
            services_url: format!("{base_url}/api/v1/services/"),
            dimensions: NonZeroUsize::new(2),
            ..MoleculeOptions::default()
        },
    )
    .unwrap();
    let empty = provider.embed(&[], Options::default()).await.unwrap();
    assert!(empty.embeddings.is_empty());
    assert!(requests.try_recv().is_err());

    let inputs = (0..257)
        .map(|index| format!("rust-input-{index}"))
        .collect::<Vec<_>>();
    let batch = provider.embed(&inputs, Options::default()).await.unwrap();
    assert_eq!(batch.embeddings.len(), 257);
    assert_eq!(batch.usage.prompt_tokens, 514);
    assert_eq!(batch.usage.total_tokens, 771);
    let first = requests.try_recv().unwrap();
    assert_eq!(first["input"], json!(&inputs[..256]));
    assert_eq!(first["model"], "text-embedding-3-small");
    assert_eq!(first["dimensions"], 2);
    assert_eq!(requests.try_recv().unwrap()["input"], json!(&inputs[256..]));

    let long = "🦀".repeat(16_000);
    let inputs = vec![long; 13];
    provider.embed(&inputs, Options::default()).await.unwrap();
    assert_eq!(
        requests.try_recv().unwrap()["input"]
            .as_array()
            .unwrap()
            .len(),
        12
    );
    assert_eq!(
        requests.try_recv().unwrap()["input"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let error = provider
        .embed_text(
            &["rust-first".to_owned(), "🦀".repeat(16_001)],
            Options::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(error.status(), Some(413));
    assert_eq!(
        error.error_key(),
        Some("hostedServices.error.inputTooLarge")
    );
    assert!(requests.try_recv().is_err());
    worker.abort();
}

#[tokio::test]
async fn molecule_hosted_rejects_public_cleartext_and_preserves_service_error_keys() {
    for services_url in ["http://127.attacker.example", "http://172.32.0.1"] {
        let result = Molecule::new(
            Some("rust-molecule-fixture"),
            MoleculeOptions {
                services_url: services_url.to_owned(),
                ..MoleculeOptions::default()
            },
        );
        assert!(matches!(result, Err(HttpError::InvalidConfiguration)));
    }
    for services_url in [
        "http://10.0.0.1",
        "http://host.docker.internal",
        "http://[::1]",
    ] {
        assert!(
            Molecule::new(
                Some("rust-molecule-fixture"),
                MoleculeOptions {
                    services_url: services_url.to_owned(),
                    ..MoleculeOptions::default()
                },
            )
            .is_ok()
        );
    }
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/embeddings/embed", post(molecule))
        .with_state(observed);
    let (base_url, worker) = serve(app).await;
    let options = || MoleculeOptions {
        services_url: base_url.clone(),
        ..MoleculeOptions::default()
    };
    let missing = Molecule::new(None, options()).unwrap();
    let error = missing
        .embed_text(&[], Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.status(), Some(401));
    assert_eq!(error.error_key(), Some("hostedServices.error.tokenInvalid"));
    assert!(requests.try_recv().is_err());

    let provider = Molecule::new(Some("rust-molecule-fixture"), options()).unwrap();
    let error = provider
        .embed_text(&["rust-budget-refusal".to_owned()], Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.status(), Some(402));
    assert_eq!(error.error_key(), Some("broker.error.budgetExceeded"));
    assert!(!format!("{error} {error:?}").contains("rust-private-body"));
    assert!(requests.try_recv().unwrap().get("dimensions").is_none());

    let error = provider
        .embed_text(&["rust-proxy-refusal".to_owned()], Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.status(), Some(503));
    assert_eq!(error.error_key(), None);
    assert!(!format!("{error} {error:?}").contains("rust-proxy-page"));
    worker.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule embeddings package"]
async fn molecule_hosted_embedding_contract_matches_the_published_provider() {
    let module = std::env::var_os("MOLECULE_TEST_MOLECULE_EMBEDDINGS_JS_MODULE").unwrap();
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/api/v1/services/embeddings/embed", post(molecule))
        .with_state(observed);
    let (base_url, worker) = serve(app).await;
    let endpoint = format!("{base_url}/api/v1/services/");
    let reference: Value = published_embeddings(
        "molecule-embeddings-reference.mjs",
        Path::new(&module),
        &endpoint,
        &[],
    )
    .await;
    let configure = |key| {
        Molecule::new(
            key,
            MoleculeOptions {
                services_url: endpoint.clone(),
                dimensions: NonZeroUsize::new(2),
                ..MoleculeOptions::default()
            },
        )
        .unwrap()
    };
    let provider = configure(Some("rust-molecule-fixture"));
    let wide_inputs = vec!["🦀".repeat(16_000); 13];
    let partitions = Molecule::batch_inputs(&wide_inputs).unwrap();
    assert_eq!(
        reference["partitions"],
        json!(
            partitions
                .iter()
                .map(|batch| batch.len())
                .collect::<Vec<_>>()
        )
    );
    let empty = provider.embed(&[], Options::default()).await.unwrap();
    let batch = provider
        .embed(
            &(0..257)
                .map(|index| format!("rust-input-{index}"))
                .collect::<Vec<_>>(),
            Options::default(),
        )
        .await
        .unwrap();
    let unicode = provider
        .embed(&wide_inputs, Options::default())
        .await
        .unwrap();
    let query = provider.embed_query("rust-query".to_owned()).await.unwrap();
    let documents = provider
        .embed_documents(&["rust-doc".to_owned()])
        .await
        .unwrap();
    let overridden = provider
        .embed(
            &["rust-override".to_owned()],
            Options {
                model: Some("rust-model".to_owned()),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    let usage = provider
        .embed(&["rust-partial-usage".to_owned()], Options::default())
        .await
        .unwrap();
    for (name, actual) in [
        ("empty", empty),
        ("batch", batch),
        ("unicode", unicode),
        ("override", overridden),
        ("usage", usage),
    ] {
        let expected: Batch = serde_json::from_value(reference[name].clone()).unwrap();
        assert_eq!(
            actual.model, expected.model,
            "Molecule model mismatch for {name}"
        );
        assert_eq!(
            actual.usage, expected.usage,
            "Molecule usage mismatch for {name}"
        );
        assert!(
            actual.embeddings == expected.embeddings,
            "Molecule vectors differ for {name}"
        );
    }
    let expected_query: Embedding = serde_json::from_value(reference["query"].clone()).unwrap();
    let expected_documents: Vec<Embedding> =
        serde_json::from_value(reference["documents"].clone()).unwrap();
    assert_eq!(query, expected_query);
    assert_eq!(documents, expected_documents);
    let describe = |error: MoleculeError| {
        assert!(!format!("{error} {error:?}").contains("rust-private"));
        json!([
            error.status(),
            error.error_key(),
            error.retry_after_seconds()
        ])
    };
    let mut failures = vec![
        describe(
            configure(None)
                .embed_text(&[], Options::default())
                .await
                .unwrap_err(),
        ),
        describe(
            provider
                .embed_text(
                    &["rust-first".to_owned(), "🦀".repeat(16_001)],
                    Options::default(),
                )
                .await
                .unwrap_err(),
        ),
    ];
    for input in [
        "rust-budget-refusal",
        "rust-proxy-refusal",
        "rust-body-code",
        "rust-overlong-error",
        "rust-invalid-vectors",
        "rust-wrong-response-object",
        "rust-bad-json",
    ] {
        failures.push(describe(
            provider
                .embed_text(&[input.to_owned()], Options::default())
                .await
                .unwrap_err(),
        ));
    }
    assert_eq!(json!(failures), reference["failures"]);

    let definitions = Definitions::default();
    Molecule::register_secrets(&definitions);
    let secret = &reference["secrets"][0];
    let definition = definitions.get(secret["key"].as_str().unwrap()).unwrap();
    assert_eq!(secret["description"], definition.description);
    assert_eq!(secret["required"], definition.required);
    assert_eq!(secret["helpUrl"], json!(definition.help_url));
    assert_eq!(secret["example"], json!(definition.example));

    let calls = std::iter::from_fn(|| requests.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(calls.len(), 30);
    assert!(
        calls[..15] == calls[15..],
        "Molecule embedding request bodies differ"
    );
    worker.abort();
}

#[derive(Clone)]
struct OpenAiFixture {
    requests: mpsc::UnboundedSender<Value>,
    attempts: Arc<AtomicUsize>,
    expected_authorization: Option<&'static str>,
}

async fn openai(
    State(state): State<OpenAiFixture>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(
        headers
            .get(header::AUTHORIZATION)
            .map(|value| value.to_str().unwrap()),
        state.expected_authorization
    );
    state.requests.send(body.clone()).unwrap();
    if state.attempts.fetch_add(1, Ordering::Relaxed) == 0 {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "Thu, 01 Jan 1970 00:00:00 GMT")],
            Json(json!({})),
        )
            .into_response();
    }
    let inputs = body["input"].as_array().unwrap();
    match inputs[0].as_str().unwrap() {
        "rust-redirect" => {
            return (
                StatusCode::FOUND,
                [(header::LOCATION, "/gateway/v1/embeddings")],
            )
                .into_response();
        }
        "rust-unauthorized" => {
            return (StatusCode::UNAUTHORIZED, "rust-private-error").into_response();
        }
        _ => {}
    }
    let vectors = inputs
        .iter()
        .enumerate()
        .rev()
        .map(|(index, text)| {
            let value = match text.as_str().unwrap() {
                "rust-one" => 1.0,
                "rust-two" => 2.0,
                "rust-three" => 3.0,
                _ => 0.0,
            };
            json!({"index":index,"embedding":[value,0.0]})
        })
        .collect::<Vec<_>>();
    let vectors = if inputs[0] == "rust-broken" {
        vec![json!({"index":1,"embedding":[1.0,0.0]})]
    } else {
        vectors
    };
    let response = match inputs[0].as_str().unwrap() {
        "rust-sparse" => json!({"data":vectors}),
        "rust-sparse-usage" => {
            json!({"data":vectors,"model":false,"usage":{"prompt_tokens":4.0,"total_tokens":-3}})
        }
        "rust-large" => json!({"data":vectors,"padding":"a".repeat(17 * 1024 * 1024)}),
        _ => {
            json!({"data":vectors,"model":"text-embedding-3-small","usage":{"prompt_tokens":inputs.len(),"total_tokens":inputs.len()+1}})
        }
    };
    Json(response).into_response()
}

#[tokio::test]
async fn openai_orders_batches_retries_and_checks_vector_shape() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v1/embeddings", post(openai))
        .with_state(OpenAiFixture {
            requests: observed,
            attempts: Arc::new(AtomicUsize::new(0)),
            expected_authorization: Some("Bearer rust-openai-fixture"),
        });
    let (base_url, worker) = serve(app).await;
    let provider = OpenAi::new(
        Some("rust-openai-fixture"),
        OpenAiOptions {
            base_url,
            batch_size: NonZeroUsize::new(2).unwrap(),
            dimensions: NonZeroUsize::new(2),
            ..OpenAiOptions::default()
        },
    )
    .unwrap();
    let empty = provider.embed(&[], Options::default()).await.unwrap();
    assert!(empty.embeddings.is_empty());
    assert!(requests.try_recv().is_err());
    let inputs = [
        "rust-one".to_owned(),
        "rust-two".to_owned(),
        "rust-three".to_owned(),
    ];
    let batch = provider.embed(&inputs, Options::default()).await.unwrap();
    assert_eq!(
        batch
            .embeddings
            .iter()
            .map(|vector| vector.as_slice()[0])
            .collect::<Vec<_>>(),
        [1.0, 2.0, 3.0]
    );
    assert_eq!(
        (batch.usage.prompt_tokens, batch.usage.total_tokens),
        (3, 5)
    );
    let first = requests.try_recv().unwrap();
    assert_eq!(
        first,
        json!({"model":"text-embedding-3-small","input":["rust-one","rust-two"],"encoding_format":"float","dimensions":2})
    );
    assert_eq!(requests.try_recv().unwrap(), first);
    assert_eq!(requests.try_recv().unwrap()["input"], json!(["rust-three"]));
    assert!(matches!(
        provider.embed_query("rust-broken".to_owned()).await,
        Err(HttpError::InvalidResponse)
    ));
    worker.abort();
}

#[tokio::test]
async fn openai_preserves_gateway_metadata_and_accepts_large_responses() {
    for base_url in [
        "https://api.openai.com/",
        "https://API.OPENAI.COM/v1",
        "https://api.openai.com./v1/",
    ] {
        assert!(matches!(
            OpenAi::new(
                None,
                OpenAiOptions {
                    base_url: base_url.to_owned(),
                    ..OpenAiOptions::default()
                },
            ),
            Err(HttpError::InvalidConfiguration)
        ));
    }
    let (actual, _) = openai_sparse_gateway_contract(None).await;
    assert_eq!(actual[0].model, "rust-fixture-model");
    assert_eq!(actual[0].usage, Default::default());
    assert_eq!(actual[1].model, "rust-fixture-model");
    assert_eq!(actual[1].usage.prompt_tokens, 4);
    assert_eq!(actual[1].usage.total_tokens, 0);
    assert_eq!(actual[2].embeddings[0].as_slice(), [0.0, 0.0]);
}

#[tokio::test]
#[ignore = "requires the published OpenAI embeddings package"]
async fn openai_gateway_matches_the_published_embedding_provider() {
    let module = std::env::var_os("MOLECULE_TEST_OPENAI_EMBEDDINGS_JS_MODULE").unwrap();
    let (actual, reference) = openai_sparse_gateway_contract(Some(Path::new(&module))).await;
    let reference = reference.unwrap();
    assert_eq!(actual.len(), reference.len());
    for (actual, expected) in actual.into_iter().zip(reference) {
        assert_eq!(actual.model, expected.model);
        assert_eq!(actual.usage, expected.usage);
        assert_eq!(
            actual.embeddings[0].as_slice(),
            expected.embeddings[0].as_slice()
        );
    }
}

#[tokio::test]
#[ignore = "requires the published OpenAI embeddings package"]
async fn openai_keyless_batches_and_refusals_match_the_published_provider() {
    const BATCH_SIZE: usize = 2050;
    let module = std::env::var_os("MOLECULE_TEST_OPENAI_EMBEDDINGS_JS_MODULE").unwrap();
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/gateway/v1/embeddings", post(openai))
        .with_state(OpenAiFixture {
            requests: observed,
            attempts: Arc::new(AtomicUsize::new(1)),
            expected_authorization: None,
        });
    let (base_url, worker) = serve(app).await;
    let endpoint = format!("{base_url}/gateway");
    let provider = OpenAi::new(
        None,
        OpenAiOptions {
            base_url: endpoint.clone(),
            batch_size: NonZeroUsize::new(BATCH_SIZE).unwrap(),
            dimensions: NonZeroUsize::new(2),
            ..OpenAiOptions::default()
        },
    )
    .unwrap();
    let documents = provider
        .embed_documents(&vec!["rust-keyless-batch".to_owned(); BATCH_SIZE])
        .await
        .unwrap();
    let query = provider.embed_query("rust-one".to_owned()).await.unwrap();
    assert_eq!(query.as_slice(), [1.0, 0.0]);
    assert!(
        documents
            .iter()
            .all(|vector| vector.as_slice() == [0.0, 0.0])
    );
    let mut summary = vec![json!(documents.len()), json!([1, 0])];
    for (input, expected) in [("rust-redirect", 302), ("rust-unauthorized", 401)] {
        let error = provider.embed_query(input.to_owned()).await.unwrap_err();
        assert_eq!(error, HttpError::Rejected(expected));
        assert!(!error.to_string().contains("rust-private"));
        summary.push(json!(expected));
    }
    let recorded = std::iter::from_fn(|| requests.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(recorded.len(), 4);
    assert_eq!(recorded[0]["input"].as_array().unwrap().len(), BATCH_SIZE);

    let reference: Vec<Value> = published_embeddings(
        "openai-embeddings-reference.mjs",
        Path::new(&module),
        &endpoint,
        &["keyless"],
    )
    .await;
    assert_eq!(summary, reference);
    assert_eq!(
        recorded,
        std::iter::from_fn(|| requests.try_recv().ok()).collect::<Vec<_>>()
    );
    worker.abort();
}

async fn openai_sparse_gateway_contract(module: Option<&Path>) -> (Vec<Batch>, Option<Vec<Batch>>) {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/gateway/v1/embeddings", post(openai))
        .with_state(OpenAiFixture {
            requests: observed,
            attempts: Arc::new(AtomicUsize::new(1)),
            expected_authorization: Some("Bearer rust-openai-fixture"),
        });
    let (base_url, worker) = serve(app).await;
    let versioned = format!("{base_url}/gateway/v1//");
    let provider = OpenAi::new(
        Some("rust-openai-fixture"),
        OpenAiOptions {
            base_url: versioned.clone(),
            model: "rust-fixture-model".to_owned(),
            dimensions: NonZeroUsize::new(2),
            ..OpenAiOptions::default()
        },
    )
    .unwrap();
    let inputs = ["rust-sparse", "rust-sparse-usage", "rust-large"];
    let mut batches = Vec::new();
    for input in inputs {
        batches.push(
            provider
                .embed(&[input.to_owned()], Options::default())
                .await
                .unwrap(),
        );
    }
    let reference = if let Some(module) = module {
        Some(published_embeddings("openai-embeddings-reference.mjs", module, &versioned, &[]).await)
    } else {
        None
    };
    let recorded = std::iter::from_fn(|| requests.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(
        recorded.len(),
        inputs.len() * if module.is_some() { 2 } else { 1 }
    );
    assert_eq!(
        recorded[0],
        json!({"model":"rust-fixture-model","input":["rust-sparse"],"encoding_format":"float","dimensions":2})
    );
    if module.is_some() {
        assert_eq!(recorded[..inputs.len()], recorded[inputs.len()..]);
    }
    worker.abort();
    (batches, reference)
}

async fn published_embeddings<T: DeserializeOwned>(
    script: &str,
    module: &Path,
    base_url: &str,
    args: &[&str],
) -> T {
    let script = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join(script);
    let mut command = tokio::process::Command::new("node");
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(module)
        .arg(base_url)
        .args(args)
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(30), command.output())
        .await
        .expect("published embedding probe timed out")
        .unwrap();
    assert!(output.status.success(), "published embedding probe failed");
    serde_json::from_slice(&output.stdout).unwrap()
}

async fn gemini(
    State(published): State<mpsc::UnboundedSender<Value>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(headers["x-goog-api-key"], "rust-gemini-fixture");
    let expected = body["requests"].as_array().unwrap().len();
    let input = body["requests"][0]["content"]["parts"][0]["text"]
        .as_str()
        .unwrap_or_default();
    let vectors = (0..expected)
        .map(|_| json!({"values":vec![0.1_f32;128]}))
        .collect::<Vec<_>>();
    let kind = input.split_whitespace().last().unwrap_or_default();
    let response = match kind {
        "rust-gemini-forbidden" => (
            StatusCode::FORBIDDEN,
            Json(json!({"error":{"status":"PERMISSION_DENIED","message":"rust-private-error"}})),
        )
            .into_response(),
        "rust-gemini-unknown" => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"error":{"status":"rust-private-status","message":"rust-private-error"}})),
        )
            .into_response(),
        "rust-gemini-large-error" => (
            StatusCode::FORBIDDEN,
            Json(json!({"error":{"status":"PERMISSION_DENIED","message":"rust-private".repeat(1024)}})),
        )
            .into_response(),
        "rust-gemini-decimal-usage" => {
            Json(json!({"embeddings":vectors,"usageMetadata":{"promptTokenCount":3.0}}))
                .into_response()
        }
        "rust-gemini-invalid-usage" => {
            Json(json!({"embeddings":vectors,"usageMetadata":{"promptTokenCount":-3}}))
                .into_response()
        }
        _ => Json(json!({"embeddings":vectors,"usageMetadata":{"promptTokenCount":expected*3}}))
            .into_response(),
    };
    published.send(body).unwrap();
    response
}

#[tokio::test]
async fn gemini_prefixes_tasks_and_embeds_multimodal_parts_together() {
    assert!(matches!(
        Gemini::new(
            None,
            GeminiOptions {
                base_url: "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM./v1beta/".to_owned(),
                ..GeminiOptions::default()
            }
        ),
        Err(HttpError::InvalidConfiguration)
    ));
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route(
            "/v1beta/models/gemini-embedding-2:batchEmbedContents",
            post(gemini),
        )
        .with_state(observed);
    let (base_url, worker) = serve(app).await;
    let provider = Gemini::new(
        Some("rust-gemini-fixture"),
        GeminiOptions {
            base_url: format!("{base_url}/v1beta"),
            dimensions: NonZeroUsize::new(128),
            batch_size: NonZeroUsize::MIN,
            ..GeminiOptions::default()
        },
    )
    .unwrap();
    assert_eq!(
        provider.modalities(),
        [
            Modality::Text,
            Modality::Image,
            Modality::Audio,
            Modality::Video
        ]
    );
    assert_eq!(
        prefix("task: existing", Task::Search, InputType::Document),
        "task: existing"
    );
    assert_eq!(
        prefix("rust-label", Task::Classification, InputType::Document),
        "task: classification | query: rust-label"
    );
    let query = provider.embed_query("rust-query".to_owned()).await.unwrap();
    assert_eq!(query.as_slice().len(), 128);
    let wire = requests.try_recv().unwrap();
    assert_eq!(
        wire["requests"][0]["content"]["parts"][0]["text"],
        "task: search result | query: rust-query"
    );
    assert_eq!(wire["requests"][0]["output_dimensionality"], 128);

    let input = Content {
        text: Some("rust-caption <|image|> <|audio|>".to_owned()),
        image: Some(Media {
            mime_type: "image/png".to_owned(),
            source: MediaSource::Bytes(vec![1, 2, 3]),
        }),
        audio: Some(Media {
            mime_type: "audio/wav".to_owned(),
            source: MediaSource::Uri(Url::parse("gs://rust-fixture/rust-sample.wav").unwrap()),
        }),
        video: None,
    };
    let batch = provider
        .embed_content(&[input], Options::default())
        .await
        .unwrap();
    assert_eq!(batch.embeddings.len(), 1);
    assert_eq!(batch.usage.prompt_tokens, 3);
    let wire = requests.try_recv().unwrap();
    assert_eq!(
        wire["requests"][0]["content"]["parts"],
        json!([
            {"text":"title: none | text: rust-caption"},
            {"inline_data":{"mime_type":"image/png","data":"AQID"}},
            {"file_data":{"mime_type":"audio/wav","file_uri":"gs://rust-fixture/rust-sample.wav"}}
        ])
    );
    assert!(matches!(
        provider
            .embed_content(&[Content::default()], Options::default())
            .await,
        Err(HttpError::InvalidRequest)
    ));
    assert!(matches!(
        provider
            .embed(
                &["rust-invalid".to_owned()],
                Options {
                    dimensions: NonZeroUsize::new(127),
                    ..Options::default()
                }
            )
            .await,
        Err(HttpError::InvalidRequest)
    ));
    assert!(requests.try_recv().is_err());
    worker.abort();
}

#[tokio::test]
#[ignore = "requires the published Gemini embeddings package"]
async fn gemini_multimodal_payload_and_usage_match_the_published_provider() {
    let module = std::env::var_os("MOLECULE_TEST_GEMINI_EMBEDDINGS_JS_MODULE").unwrap();
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route(
            "/v1beta/models/gemini-embedding-2:batchEmbedContents",
            post(gemini),
        )
        .with_state(observed);
    let (base_url, worker) = serve(app).await;
    let endpoint = format!("{base_url}/v1beta/");
    let provider = Gemini::new(
        Some("rust-gemini-fixture"),
        GeminiOptions {
            base_url: endpoint.clone(),
            dimensions: NonZeroUsize::new(128),
            batch_size: NonZeroUsize::MIN,
            ..GeminiOptions::default()
        },
    )
    .unwrap();
    let query = provider
        .embed(
            &[
                "rust-gemini-decimal-usage".to_owned(),
                "rust-gemini-invalid-usage".to_owned(),
            ],
            Options {
                task: Some(Task::QuestionAnswering),
                input_type: Some(InputType::Query),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(query.usage.prompt_tokens, 3);
    assert_eq!(query.usage.total_tokens, 3);
    let multimodal = provider
        .embed_content(
            &[Content {
                text: Some("\u{feff}rust-caption <|image|> \u{0085}<|audio|>\u{feff}".to_owned()),
                image: Some(Media {
                    mime_type: "image/png".to_owned(),
                    source: MediaSource::Bytes(vec![1, 2, 3]),
                }),
                audio: Some(Media {
                    mime_type: "audio/wav".to_owned(),
                    source: MediaSource::Uri(
                        Url::parse("gs://rust-fixture/rust-sample.wav").unwrap(),
                    ),
                }),
                video: None,
            }],
            Options::default(),
        )
        .await
        .unwrap();
    let (reference, secrets): (Vec<Batch>, Vec<Value>) = published_embeddings(
        "gemini-embeddings-reference.mjs",
        Path::new(&module),
        &endpoint,
        &[],
    )
    .await;
    let definitions = Definitions::default();
    Gemini::register_secrets(&definitions);
    assert_eq!(secrets.len(), 1);
    let secret = &secrets[0];
    let definition = definitions.get(secret["key"].as_str().unwrap()).unwrap();
    assert_eq!(secret["description"], definition.description);
    assert_eq!(secret["required"], definition.required);
    assert_eq!(secret["helpUrl"], json!(definition.help_url));
    assert_eq!(secret["example"], json!(definition.example));
    assert_eq!(GeminiOptions::default().timeout, Duration::from_secs(60));
    assert_eq!(reference.len(), 2);
    for (actual, expected) in [query, multimodal].into_iter().zip(reference) {
        assert_eq!(actual.model, expected.model);
        assert_eq!(actual.usage, expected.usage);
        assert_eq!(actual.embeddings, expected.embeddings);
    }
    let recorded = std::iter::from_fn(|| requests.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(recorded.len(), 6);
    assert_eq!(recorded[..3], recorded[3..]);
    worker.abort();
}

#[tokio::test]
#[ignore = "requires the published Gemini embeddings package"]
async fn gemini_bounded_vendor_errors_match_the_published_provider() {
    let module = std::env::var_os("MOLECULE_TEST_GEMINI_EMBEDDINGS_JS_MODULE").unwrap();
    let (observed, _requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route(
            "/v1beta/models/gemini-embedding-2:batchEmbedContents",
            post(gemini),
        )
        .with_state(observed);
    let (base_url, worker) = serve(app).await;
    let endpoint = format!("{base_url}/v1beta");
    let provider = Gemini::new(
        Some("rust-gemini-fixture"),
        GeminiOptions {
            base_url: endpoint.clone(),
            ..GeminiOptions::default()
        },
    )
    .unwrap();
    let mut errors = Vec::new();
    for input in [
        "rust-gemini-forbidden",
        "rust-gemini-unknown",
        "rust-gemini-large-error",
    ] {
        let failure = provider
            .embed_detailed(&[input.to_owned()], Options::default())
            .await
            .unwrap_err();
        let GeminiError::Rejected { status, code } = failure else {
            panic!("expected an HTTP rejection");
        };
        assert!(!failure.to_string().contains("rust-private"));
        errors.push(json!({"status":status,"code":code.map(|value| value.as_str())}));
        assert!(matches!(
            provider
                .embed(&[input.to_owned()], Options::default())
                .await,
            Err(HttpError::Rejected(actual)) if actual == status
        ));
    }
    assert_eq!(
        errors,
        [
            json!({"status":403,"code":"PERMISSION_DENIED"}),
            json!({"status":422,"code":null}),
            json!({"status":403,"code":null}),
        ],
    );
    let reference: Vec<Value> = published_embeddings(
        "gemini-embeddings-reference.mjs",
        Path::new(&module),
        &endpoint,
        &["errors"],
    )
    .await;
    assert_eq!(errors, reference);
    worker.abort();
}

#[tokio::test]
#[ignore = "requires the published Gemini embeddings package"]
async fn gemini_gateway_controls_and_task_prefixes_match_the_published_provider() {
    let module = std::env::var_os("MOLECULE_TEST_GEMINI_EMBEDDINGS_JS_MODULE").unwrap();
    let (observed, mut requests) = mpsc::unbounded_channel();
    let attempts = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/v1beta/models/{operation}",
            post(
                |AxumPath(operation): AxumPath<String>,
                 State((observed, attempts)): State<(
                    mpsc::UnboundedSender<Value>,
                    Arc<AtomicUsize>,
                )>,
                 headers: HeaderMap,
                 Json(body): Json<Value>| async move {
                    assert!(!headers.contains_key("x-goog-api-key"));
                    assert_eq!(headers[header::CONTENT_TYPE], "application/json");
                    let inputs = body["requests"].as_array().unwrap();
                    let retrying = inputs.iter().any(|request| {
                        request["content"]["parts"][0]["text"] == "rust-gateway-retry"
                    });
                    let count = inputs.len();
                    observed
                        .send(json!({"operation":operation,"body":body}))
                        .unwrap();
                    if retrying {
                        let retryable = [
                            StatusCode::TOO_MANY_REQUESTS,
                            StatusCode::INTERNAL_SERVER_ERROR,
                            StatusCode::SERVICE_UNAVAILABLE,
                        ];
                        if let Some(status) =
                            retryable.get(attempts.fetch_add(1, Ordering::Relaxed))
                        {
                            return (*status, [(header::RETRY_AFTER, "0")]).into_response();
                        }
                    }
                    Json(json!({
                        "embeddings":vec![json!({"values":vec![0.1_f32;128]});count],
                        "usageMetadata":{"promptTokenCount":count * 3}
                    }))
                    .into_response()
                },
            ),
        )
        .with_state((observed, attempts.clone()));
    let (base_url, worker) = serve(app).await;
    let endpoint = format!("{base_url}/v1beta/");
    let reference: Value = published_embeddings(
        "gemini-embeddings-reference.mjs",
        Path::new(&module),
        &endpoint,
        &["controls"],
    )
    .await;
    assert_eq!(attempts.swap(0, Ordering::Relaxed), 4);
    let provider = Gemini::new(
        None,
        GeminiOptions {
            base_url: endpoint,
            model: "rust-embedding-gateway".to_owned(),
            dimensions: NonZeroUsize::new(128),
            apply_prefixes: false,
            ..GeminiOptions::default()
        },
    )
    .unwrap();
    assert!(provider.embed_documents(&[]).await.unwrap().is_empty());
    let query = provider
        .embed_query("rust-gateway-query".to_owned())
        .await
        .unwrap();
    let documents = provider
        .embed_documents(&[
            "rust-gateway-document".to_owned(),
            "rust-gateway-retry".to_owned(),
        ])
        .await
        .unwrap();
    let overridden = provider
        .embed(
            &["rust-model-override".to_owned()],
            Options {
                model: Some("rust-alt-model".to_owned()),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    let prefixes = [
        Task::Search,
        Task::QuestionAnswering,
        Task::FactChecking,
        Task::CodeRetrieval,
        Task::Classification,
        Task::Clustering,
        Task::Similarity,
    ]
    .into_iter()
    .flat_map(|task| {
        [InputType::Query, InputType::Document].map(|side| prefix("rust-fixture", task, side))
    })
    .collect::<Vec<_>>();
    assert_eq!(
        reference,
        json!({"query":query,"documents":documents,"override":overridden,"prefixes":prefixes})
    );
    assert_eq!(attempts.load(Ordering::Relaxed), 4);
    let calls = std::iter::from_fn(|| requests.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(calls.len(), 12);
    assert_eq!(calls[..6], calls[6..]);
    worker.abort();
}

#[tokio::test]
#[ignore = "requires configured OpenAI sandbox credentials"]
async fn openai_embeddings_live_rust_inputs() {
    assert!(
        std::env::var("OPENAI_API_KEY").is_ok_and(|key| !key.is_empty()),
        "OpenAI sandbox key is missing"
    );
    let provider = OpenAi::from_env().unwrap();
    let batch = provider
        .embed(
            &[
                "rust conformance fixture".to_owned(),
                "rust document fixture".to_owned(),
            ],
            Options {
                dimensions: NonZeroUsize::new(32),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(batch.embeddings.len(), 2);
    assert!(
        batch
            .embeddings
            .iter()
            .all(|vector| vector.as_slice().len() == 32)
    );
    assert!(batch.usage.total_tokens > 0);
}

#[tokio::test]
#[ignore = "requires configured Google AI sandbox credentials"]
async fn gemini_embeddings_live_rust_inputs() {
    assert!(
        ["GOOGLE_AI_API_KEY", "GEMINI_API_KEY"]
            .into_iter()
            .any(|name| std::env::var(name).is_ok_and(|key| !key.is_empty())),
        "Gemini sandbox key is missing"
    );
    let provider = Gemini::from_env().unwrap();
    let batch = provider
        .embed(
            &[
                "rust conformance fixture".to_owned(),
                "rust document fixture".to_owned(),
            ],
            Options {
                dimensions: NonZeroUsize::new(128),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(batch.embeddings.len(), 2);
    assert!(
        batch
            .embeddings
            .iter()
            .all(|vector| vector.as_slice().len() == 128)
    );
}

#[tokio::test]
#[ignore = "requires configured Google AI sandbox credentials with multimodal embedding access"]
async fn gemini_embeddings_live_accepts_synthetic_image_and_audio() {
    let provider = Gemini::from_env().expect("Gemini sandbox configuration unavailable");
    let batch = provider
        .embed_content_detailed(
            &[
                Content {
                    text: Some("rust fixture with an orange square".to_owned()),
                    image: Some(Media {
                        mime_type: "image/png".to_owned(),
                        source: MediaSource::Bytes(
                            include_bytes!("rust-embedding-reference.png").to_vec(),
                        ),
                    }),
                    ..Content::default()
                },
                Content {
                    text: Some("rust fixture with a short tone".to_owned()),
                    audio: Some(Media {
                        mime_type: "audio/wav".to_owned(),
                        source: MediaSource::Bytes(synthetic_wave()),
                    }),
                    ..Content::default()
                },
            ],
            Options {
                dimensions: NonZeroUsize::new(128),
                ..Options::default()
            },
        )
        .await
        .expect("Gemini multimodal embedding failed");
    assert_eq!(batch.model, "gemini-embedding-2");
    assert_eq!(batch.embeddings.len(), 2);
    for vector in &batch.embeddings {
        let values = vector.as_slice();
        assert_eq!(values.len(), 128);
        assert!(values.iter().all(|value| value.is_finite()));
        assert!(values.iter().any(|value| *value != 0.0));
    }
    assert_ne!(batch.embeddings[0], batch.embeddings[1]);
}

#[tokio::test]
#[ignore = "requires configured Google AI sandbox credentials with video embedding access"]
async fn gemini_embeddings_live_accepts_synthetic_video() {
    let provider = Gemini::from_env().expect("Gemini sandbox configuration unavailable");
    let result = provider
        .embed_content_detailed(
            &[Content {
                text: Some("rust fixture with two seconds of solid orange video".to_owned()),
                video: Some(Media {
                    mime_type: "video/mp4".to_owned(),
                    source: MediaSource::Bytes(
                        include_bytes!("rust-embedding-reference.mp4").to_vec(),
                    ),
                }),
                ..Content::default()
            }],
            Options {
                dimensions: NonZeroUsize::new(128),
                ..Options::default()
            },
        )
        .await
        .expect("Gemini video embedding failed");
    assert_eq!(result.model, "gemini-embedding-2");
    assert_eq!(result.embeddings.len(), 1);
    let values = result.embeddings[0].as_slice();
    assert_eq!(values.len(), 128);
    assert!(values.iter().all(|value| value.is_finite()));
    assert!(values.iter().any(|value| *value != 0.0));
}

fn synthetic_wave() -> Vec<u8> {
    const SAMPLE_RATE: u32 = 16_000;
    const SAMPLES: u32 = SAMPLE_RATE / 2;
    const DATA_BYTES: u32 = SAMPLES * 2;
    let mut wave = Vec::with_capacity((44 + DATA_BYTES) as usize);
    wave.extend_from_slice(b"RIFF");
    wave.extend_from_slice(&(36 + DATA_BYTES).to_le_bytes());
    wave.extend_from_slice(b"WAVEfmt ");
    wave.extend_from_slice(&16u32.to_le_bytes());
    wave.extend_from_slice(&1u16.to_le_bytes());
    wave.extend_from_slice(&1u16.to_le_bytes());
    wave.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    wave.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    wave.extend_from_slice(&2u16.to_le_bytes());
    wave.extend_from_slice(&16u16.to_le_bytes());
    wave.extend_from_slice(b"data");
    wave.extend_from_slice(&DATA_BYTES.to_le_bytes());
    for index in 0..SAMPLES {
        let sample = if index % 36 < 18 { 1024i16 } else { -1024i16 };
        wave.extend_from_slice(&sample.to_le_bytes());
    }
    wave
}
