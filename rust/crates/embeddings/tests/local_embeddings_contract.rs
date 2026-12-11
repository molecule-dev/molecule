use std::{
    future,
    num::NonZeroUsize,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{Json, Router, extract::State, routing::post};
use molecule_api::{
    embeddings::{Content, Embedder, InputType, Media, MediaSource, Modality, Options, Task},
    http::HttpError,
    vector::Embedding,
};
use molecule_api_embeddings::local::{
    Config, EMBEDDINGGEMMA_MODEL, EmbeddingGemma, GemmaConfig, Inference, InferenceHttp,
    InferenceOptions, Input, LOCAL_MODEL, Local, Pooling, task_prefix,
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::Notify, time::timeout};

#[tokio::test]
async fn local_embeddings_preserve_order_bound_batches_and_close_without_more_requests() {
    let (engine, requests) = fixture().await;
    let provider = Local::new(
        engine,
        Config {
            batch_size: NonZeroUsize::new(2).unwrap(),
            pooling: Pooling::Mean,
            ..Config::default()
        },
    )
    .unwrap();
    assert!(provider.embed_documents(&[]).await.unwrap().is_empty());
    assert!(requests.lock().unwrap().is_empty());
    let doc = ["one", "two", "three"].map(str::to_owned);
    let output = provider.embed(&doc, Options::default()).await.unwrap();
    assert_eq!(output.model, LOCAL_MODEL);
    assert_eq!(output.usage.total_tokens, 0);
    assert_eq!(
        output
            .embeddings
            .iter()
            .map(|vector| vector.as_slice()[0])
            .collect::<Vec<_>>(),
        [1.0, 2.0, 3.0]
    );
    {
        let calls = requests.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["inputs"], json!([{"text":"one"},{"text":"two"}]));
        assert_eq!(calls[1]["inputs"], json!([{"text":"three"}]));
        assert_eq!(calls[0]["pooling"], "mean");
        assert_eq!(calls[0]["normalize"], true);
    }
    provider.close().await;
    provider.close().await;
    assert_eq!(
        provider.embed_query("three".into()).await.unwrap_err(),
        HttpError::Unavailable
    );
    assert_eq!(requests.lock().unwrap().len(), 2);
}

#[derive(Default)]
struct PendingWorker {
    first_request: Notify,
    calls: AtomicUsize,
    closed: AtomicUsize,
}

#[async_trait::async_trait]
impl Inference for PendingWorker {
    async fn infer(
        &self,
        _inputs: &[Input<'_>],
        _options: InferenceOptions<'_>,
    ) -> Result<Vec<Embedding>, HttpError> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        self.first_request.notify_one();
        future::pending().await
    }

    async fn close(&self) {
        self.closed.fetch_add(1, Ordering::Relaxed);
    }
}

#[tokio::test]
async fn local_embedding_shutdown_cancels_queued_work_before_starting_the_worker() {
    let worker = Arc::new(PendingWorker::default());
    let provider = Arc::new(Local::new(worker.clone(), Config::default()).unwrap());
    let active = tokio::spawn({
        let provider = provider.clone();
        async move { provider.embed_query("rust-active".into()).await }
    });
    let wait = Duration::from_secs(2);
    timeout(wait, worker.first_request.notified())
        .await
        .unwrap();

    let queued = provider.embed_query("rust-queued".into());
    tokio::pin!(queued);
    tokio::select! {
        biased;
        _ = &mut queued => panic!("the inference slot is still in use"),
        _ = future::ready(()) => {}
    }
    let ((), queued) = timeout(wait, async { tokio::join!(provider.close(), queued) })
        .await
        .unwrap();
    assert_eq!(queued.unwrap_err(), HttpError::Unavailable);
    assert_eq!(active.await.unwrap().unwrap_err(), HttpError::Unavailable);
    for _ in 0..8 {
        assert_eq!(
            provider
                .embed_query("rust-closed".into())
                .await
                .unwrap_err(),
            HttpError::Unavailable
        );
    }
    provider.close().await;
    assert_eq!(worker.calls.load(Ordering::Relaxed), 1);
    assert_eq!(worker.closed.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn embeddinggemma_defaults_bound_batches_and_register_text_first() {
    let (engine, requests) = fixture().await;
    let provider = EmbeddingGemma::new(
        engine,
        GemmaConfig {
            modalities: &[Modality::Audio, Modality::Image, Modality::Audio],
            ..GemmaConfig::default()
        },
    )
    .unwrap();
    assert_eq!(
        provider.modalities(),
        [Modality::Text, Modality::Audio, Modality::Image]
    );
    let docs = vec!["rust-fixture".to_owned(); 17];
    assert_eq!(provider.embed_documents(&docs).await.unwrap().len(), 17);
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["inputs"].as_array().unwrap().len(), 16);
    assert_eq!(requests[1]["inputs"].as_array().unwrap().len(), 1);
    assert_eq!(requests[0]["pooling"], "none");
}

#[tokio::test]
async fn embeddinggemma_preserves_task_context_modalities_and_unit_length_prefixes() {
    let (engine, requests) = fixture().await;
    let provider = EmbeddingGemma::new(
        engine,
        GemmaConfig {
            dimensions: NonZeroUsize::new(128).unwrap(),
            modalities: &[Modality::Text, Modality::Image, Modality::Audio],
            ..GemmaConfig::default()
        },
    )
    .unwrap();
    let text = provider.embed_query("rust questions".into()).await.unwrap();
    assert_eq!(text.as_slice().len(), 128);
    assert!(
        (text
            .as_slice()
            .iter()
            .map(|value| value * value)
            .sum::<f32>()
            - 1.0)
            .abs()
            < 0.00001
    );
    let media = Content {
        text: Some("rust caption <|image|>".into()),
        image: Some(Media {
            mime_type: "image/png".into(),
            source: MediaSource::Bytes(vec![1, 2, 3]),
        }),
        audio: Some(Media {
            mime_type: "audio/wav".into(),
            source: MediaSource::Bytes(vec![4, 5, 6]),
        }),
        video: None,
    };
    let output = provider
        .embed_content(
            &[media],
            Options {
                task: Some(Task::QuestionAnswering),
                input_type: Some(InputType::Document),
                dimensions: NonZeroUsize::new(256),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(output.embeddings[0].as_slice().len(), 256);
    assert_eq!(output.usage.prompt_tokens, 0);
    assert!(matches!(
        provider
            .embed(
                &[],
                Options {
                    dimensions: NonZeroUsize::new(100),
                    ..Options::default()
                }
            )
            .await,
        Err(HttpError::InvalidRequest)
    ));
    assert_eq!(
        task_prefix(
            "title: author | text: Existing",
            Task::Classification,
            InputType::Document
        ),
        "title: author | text: Existing"
    );
    assert_eq!(
        task_prefix("Calm", Task::Similarity, InputType::Document),
        "task: sentence similarity | query: Calm"
    );
    let calls = requests.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["model"], EMBEDDINGGEMMA_MODEL);
    assert_eq!(
        calls[0]["inputs"][0]["text"],
        "task: search result | query: rust questions"
    );
    assert_eq!(
        calls[1]["inputs"][0]["text"],
        "title: none | text: rust caption <|image|> <|audio|>"
    );
    assert_eq!(
        calls[1]["inputs"][0]["image"],
        json!({"mimeType":"image/png","data":"AQID"})
    );
    assert_eq!(
        calls[1]["inputs"][0]["audio"],
        json!({"mimeType":"audio/wav","data":"BAUG"})
    );
}

async fn fixture() -> (Arc<InferenceHttp>, Arc<Mutex<Vec<Value>>>) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let router=Router::new().route("/embed",post(
        |State(requests):State<Arc<Mutex<Vec<Value>>>>,Json(body):Json<Value>|async move {
            let values=body["inputs"].as_array().unwrap().iter().map(|input| {
                if body["model"]==LOCAL_MODEL {
                    let value=match input["text"].as_str().unwrap() { "one"=>1.0,"two"=>2.0,"three"=>3.0,_=>panic!("unexpected binding") };
                    vec![value,0.0]
                } else {
                    vec![1.0;768]
                }
            }).collect::<Vec<_>>();
            requests.lock().unwrap().push(body);
            Json(json!({"embeddings":values}))
        }
    )).with_state(requests.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let engine = Arc::new(InferenceHttp::new(&endpoint, Duration::from_secs(2)).unwrap());
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (engine, requests)
}
