use std::{
    num::NonZeroUsize,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{Json, Router, extract::State, routing::post};
use molecule_api::{
    embeddings::{Content, Embedder, InputType, Media, MediaSource, Modality, Options, Task},
    http::HttpError,
};
use molecule_api_embeddings::local::{
    Config, EMBEDDINGGEMMA_MODEL, EmbeddingGemma, GemmaConfig, InferenceHttp, LOCAL_MODEL, Local,
    Pooling, task_prefix,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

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
