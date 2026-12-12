use std::{
    collections::HashMap,
    future,
    num::NonZeroUsize,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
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
    AUDIO_SAMPLE_RATE, Config, EMBEDDINGGEMMA_DEFAULT_MODEL, EMBEDDINGGEMMA_MODEL, EmbeddingGemma,
    EmbeddingGemmaDevice, EmbeddingGemmaDtype, GemmaConfig, Inference, InferenceHttp,
    InferenceOptions, Input, LOCAL_MODEL, Local, Pooling, decode_wav, is_embedding_task,
    is_wav_mime_type, load_audio_bytes, resample, task_prefix, truncate_embedding,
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

#[derive(Default)]
struct FlakyAndSerializedWorker {
    calls: AtomicUsize,
    active: AtomicBool,
    overlap_detected: AtomicBool,
}

struct ActiveGuard<'a>(&'a AtomicBool);

impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[async_trait::async_trait]
impl Inference for FlakyAndSerializedWorker {
    async fn infer(
        &self,
        inputs: &[Input<'_>],
        _options: InferenceOptions<'_>,
    ) -> Result<Vec<Embedding>, HttpError> {
        if self.active.swap(true, Ordering::SeqCst) {
            self.overlap_detected.store(true, Ordering::SeqCst);
        }
        let _guard = ActiveGuard(&self.active);
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        match call {
            0 => {
                // Simulate a hung call that hits request_timeout.
                tokio::time::sleep(Duration::from_millis(200)).await;
                Ok(vec![Embedding::try_from(vec![0.0]).unwrap(); inputs.len()])
            }
            1 => Err(HttpError::Unavailable),
            _ => {
                tokio::time::sleep(Duration::from_millis(10)).await;
                Ok(inputs
                    .iter()
                    .map(|input| {
                        let len = input.text.map_or(0, str::len) as f32;
                        Embedding::try_from(vec![len]).unwrap()
                    })
                    .collect())
            }
        }
    }
}

#[tokio::test]
async fn local_embeddings_env_config_and_timeout_recovery() {
    let env = HashMap::from([
        ("MOL_EMBEDDINGS_LOCAL_MODEL", "Xenova/all-MiniLM-L6-v2"),
        ("MOL_EMBEDDINGS_LOCAL_MODEL_PATH", "/models/local"),
        ("MOL_EMBEDDINGS_LOCAL_CACHE_DIR", "/cache/local"),
        ("MOL_EMBEDDINGS_LOCAL_BATCH_SIZE", "3"),
        ("MOL_EMBEDDINGS_LOCAL_THREADS", "2"),
        ("MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS", "9999999999"),
    ]);
    let cfg = Config::from_env_with(|key| env.get(key).map(|value| (*value).to_owned()));
    assert_eq!(cfg.model, "Xenova/all-MiniLM-L6-v2");
    assert_eq!(cfg.local_model_path.as_deref(), Some("/models/local"));
    assert_eq!(cfg.cache_dir.as_deref(), Some("/cache/local"));
    assert_eq!(cfg.batch_size.get(), 3);
    assert_eq!(cfg.inference_threads.get(), 2);
    assert_eq!(cfg.request_timeout, Duration::from_millis(2_147_483_647));
    assert!(!cfg.effective_allow_remote_models());

    let explicit_remote = Config {
        allow_remote_models: Some(true),
        ..cfg.clone()
    };
    assert!(explicit_remote.effective_allow_remote_models());

    // Malformed / zero values fall back to safe defaults rather than disabling bounds.
    let bad_env = HashMap::from([
        ("MOL_EMBEDDINGS_LOCAL_BATCH_SIZE", "lots"),
        ("MOL_EMBEDDINGS_LOCAL_THREADS", "0"),
        ("MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS", "-5"),
    ]);
    let fallback = Config::from_env_with(|key| bad_env.get(key).map(|value| (*value).to_owned()));
    assert_eq!(fallback.model, LOCAL_MODEL);
    assert_eq!(fallback.batch_size.get(), 32);
    assert_eq!(fallback.inference_threads.get(), 1);
    assert_eq!(fallback.request_timeout, Duration::from_secs(300));
    assert!(fallback.effective_allow_remote_models());

    let worker = Arc::new(FlakyAndSerializedWorker::default());
    assert_eq!(
        Local::new(
            worker.clone(),
            Config {
                model: "   ".into(),
                ..Config::default()
            }
        )
        .err(),
        Some(HttpError::InvalidConfiguration)
    );
    assert_eq!(
        Local::new(
            worker.clone(),
            Config {
                request_timeout: Duration::ZERO,
                ..Config::default()
            }
        )
        .err(),
        Some(HttpError::InvalidConfiguration)
    );

    let provider = Arc::new(
        Local::new(
            worker.clone(),
            Config {
                request_timeout: Duration::from_millis(50),
                ..Config::default()
            },
        )
        .unwrap(),
    );
    assert_eq!(
        provider.embed_query("hang".into()).await.unwrap_err(),
        HttpError::TimedOut
    );
    // Transient failure on call 1, then recovery on call 2 and serialized concurrent calls.
    assert_eq!(
        provider.embed_query("blip".into()).await.unwrap_err(),
        HttpError::Unavailable
    );
    let docs = ["aa".to_owned(), "b".to_owned()];
    let (first, second) = tokio::join!(
        provider.embed_documents(&docs),
        provider.embed_query("dddd".into()),
    );
    assert_eq!(
        first
            .unwrap()
            .into_iter()
            .map(|v| v.as_slice()[0])
            .collect::<Vec<_>>(),
        vec![2.0, 1.0]
    );
    assert_eq!(second.unwrap().as_slice(), &[4.0]);
    assert!(!worker.overlap_detected.load(Ordering::SeqCst));
}

#[tokio::test]
async fn local_embeddings_forwards_worker_config_over_loopback() {
    let (engine, requests) = fixture().await;
    let provider = Local::new(
        engine,
        Config {
            inference_threads: NonZeroUsize::new(2).unwrap(),
            cache_dir: Some("/cache".into()),
            local_model_path: Some("/models".into()),
            normalize: false,
            ..Config::default()
        },
    )
    .unwrap();
    let vector = provider.embed_query("one".into()).await.unwrap();
    assert_eq!(vector.as_slice(), &[1.0, 0.0]);
    let calls = requests.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["inferenceThreads"], 2);
    assert_eq!(calls[0]["cacheDir"], "/cache");
    assert_eq!(calls[0]["localModelPath"], "/models");
    assert_eq!(calls[0]["allowRemoteModels"], false);
    assert_eq!(calls[0]["normalize"], false);
}

#[test]
fn embeddinggemma_env_config_validation_and_prefixes() {
    assert_eq!(EMBEDDINGGEMMA_DEFAULT_MODEL, EMBEDDINGGEMMA_MODEL);
    let env = HashMap::from([
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL", "mirror/egemma"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DTYPE", "q4"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DEVICE", "wasm"),
        (
            "MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES",
            " image , audio ",
        ),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DIMENSIONS", "512"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_TASK", "question-answering"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_CACHE_DIR", "/cache/gemma"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL_PATH", "/models/gemma"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_BATCH_SIZE", "lots"),
    ]);
    let cfg = GemmaConfig::from_env_with(|key| env.get(key).map(|value| (*value).to_owned()))
        .expect("valid gemma env");
    assert_eq!(cfg.worker.model, "mirror/egemma");
    assert_eq!(cfg.dtype, EmbeddingGemmaDtype::Q4);
    assert_eq!(cfg.device, EmbeddingGemmaDevice::Wasm);
    assert_eq!(
        cfg.modalities,
        &[Modality::Text, Modality::Image, Modality::Audio]
    );
    assert_eq!(cfg.dimensions.get(), 512);
    assert_eq!(cfg.task, Task::QuestionAnswering);
    assert_eq!(cfg.worker.cache_dir.as_deref(), Some("/cache/gemma"));
    assert_eq!(
        cfg.worker.local_model_path.as_deref(),
        Some("/models/gemma")
    );
    assert!(!cfg.worker.effective_allow_remote_models());
    assert_eq!(cfg.worker.batch_size.get(), 16);

    for (key, bad_value) in [
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DTYPE", "int8"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DEVICE", "cuda"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_TASK", "searching"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DIMENSIONS", "64"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES", "text,video"),
        ("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES", "text,3d"),
    ] {
        let bad = HashMap::from([(key, bad_value)]);
        assert_eq!(
            GemmaConfig::from_env_with(|k| bad.get(k).map(|v| (*v).to_owned())).err(),
            Some(HttpError::InvalidConfiguration),
            "expected {key}={bad_value} to fail"
        );
    }

    assert!(is_embedding_task("search"));
    assert!(is_embedding_task("code-retrieval"));
    assert!(!is_embedding_task("searching"));

    assert_eq!(
        task_prefix("q", Task::FactChecking, InputType::Query),
        "task: fact checking | query: q"
    );
    assert_eq!(
        task_prefix("fn()", Task::CodeRetrieval, InputType::Query),
        "task: code retrieval | query: fn()"
    );
    assert_eq!(
        task_prefix("d", Task::QuestionAnswering, InputType::Document),
        "title: none | text: d"
    );
    assert_eq!(
        task_prefix("c", Task::Clustering, InputType::Document),
        "task: clustering | query: c"
    );
    assert_eq!(
        task_prefix("n", Task::Classification, InputType::Document),
        "task: classification | query: n"
    );
    assert_eq!(
        task_prefix(
            "task: fact checking | query: claim",
            Task::Search,
            InputType::Query
        ),
        "task: fact checking | query: claim"
    );

    let full = Embedding::try_from(vec![3.0; 768]).unwrap();
    let unchanged = truncate_embedding(full.clone(), NonZeroUsize::new(768).unwrap()).unwrap();
    assert_eq!(unchanged.as_slice(), full.as_slice());
    let truncated = truncate_embedding(full, NonZeroUsize::new(128).unwrap()).unwrap();
    assert_eq!(truncated.as_slice().len(), 128);
    let norm: f32 = truncated
        .as_slice()
        .iter()
        .map(|v| v * v)
        .sum::<f32>()
        .sqrt();
    assert!((norm - 1.0).abs() < 1e-5);
}

fn build_wav_16bit_pcm(channels: &[Vec<f32>], sample_rate: u32) -> Vec<u8> {
    let channel_count = channels.len() as u16;
    let frames = channels.first().map_or(0, Vec::len);
    let data_bytes = (frames * usize::from(channel_count) * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&channel_count.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * u32::from(channel_count) * 2).to_le_bytes());
    out.extend_from_slice(&(channel_count * 2).to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for frame in 0..frames {
        for channel in channels {
            let sample = (channel[frame] * 32_767.0).round() as i16;
            out.extend_from_slice(&sample.to_le_bytes());
        }
    }
    out
}

#[tokio::test]
async fn embeddinggemma_wav_decoding_resampling_and_media_validation() {
    assert_eq!(AUDIO_SAMPLE_RATE, 16_000);
    assert!(is_wav_mime_type("audio/wav"));
    assert!(is_wav_mime_type("AUDIO/X-WAV"));
    assert!(is_wav_mime_type("audio/vnd.wave"));
    assert!(!is_wav_mime_type("audio/mpeg"));

    // Stereo 48 kHz -> mono 16 kHz mixdown + linear resampling.
    let stereo = build_wav_16bit_pcm(&[vec![1.0; 8], vec![0.0; 8]], 48_000);
    let decoded = decode_wav(&stereo).unwrap();
    assert_eq!(decoded.sample_rate, 48_000);
    assert_eq!(decoded.samples.len(), 8);
    assert!((decoded.samples[0] - 0.5).abs() < 1e-3);
    let resampled = resample(&decoded, AUDIO_SAMPLE_RATE);
    assert_eq!(resampled.len(), 2);
    assert!((resampled[0] - 0.5).abs() < 1e-3);

    let mono_32k = build_wav_16bit_pcm(&[vec![0.5; 32]], 32_000);
    let loaded = load_audio_bytes(&mono_32k, Some("audio/wav")).unwrap();
    assert_eq!(loaded.len(), 16);
    assert!((loaded[4] - 0.5).abs() < 1e-3);

    assert_eq!(
        load_audio_bytes(&mono_32k, Some("audio/mpeg")).unwrap_err(),
        HttpError::InvalidRequest
    );
    assert_eq!(
        decode_wav(&[1, 2, 3, 4]).unwrap_err(),
        HttpError::InvalidRequest
    );

    // Media encoder guards, video rejection, non-WAV audio MIME rejection, dtype/device wire fields, and close().
    let (engine, requests) = fixture().await;
    let text_only = EmbeddingGemma::new(engine.clone(), GemmaConfig::default()).unwrap();
    assert_eq!(
        text_only
            .embed_content(
                &[Content {
                    image: Some(Media {
                        mime_type: "image/png".into(),
                        source: MediaSource::Bytes(vec![1]),
                    }),
                    ..Content::default()
                }],
                Options::default(),
            )
            .await
            .unwrap_err(),
        HttpError::InvalidRequest
    );
    assert_eq!(
        text_only
            .embed_content(&[Content::default()], Options::default())
            .await
            .unwrap_err(),
        HttpError::InvalidRequest
    );
    assert_eq!(
        text_only
            .embed_content(
                &[Content {
                    video: Some(Media {
                        mime_type: "video/mp4".into(),
                        source: MediaSource::Bytes(vec![1]),
                    }),
                    ..Content::default()
                }],
                Options::default(),
            )
            .await
            .unwrap_err(),
        HttpError::InvalidRequest
    );

    let custom = EmbeddingGemma::new(
        engine,
        GemmaConfig {
            modalities: &[Modality::Audio],
            apply_prefixes: false,
            dtype: EmbeddingGemmaDtype::Q4,
            device: EmbeddingGemmaDevice::Wasm,
            ..GemmaConfig::default()
        },
    )
    .unwrap();
    assert_eq!(
        custom
            .embed_content(
                &[Content {
                    audio: Some(Media {
                        mime_type: "audio/mpeg".into(),
                        source: MediaSource::Bytes(vec![1, 2, 3]),
                    }),
                    ..Content::default()
                }],
                Options::default(),
            )
            .await
            .unwrap_err(),
        HttpError::InvalidRequest
    );
    let raw = custom.embed_query("raw".into()).await.unwrap();
    assert_eq!(raw.as_slice().len(), 768);
    {
        let calls = requests.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["inputs"][0]["text"], "raw");
        assert_eq!(calls[0]["dtype"], "q4");
        assert_eq!(calls[0]["device"], "wasm");
    }
    custom.close().await;
    assert_eq!(
        custom.embed_query("after-close".into()).await.unwrap_err(),
        HttpError::Unavailable
    );
}
