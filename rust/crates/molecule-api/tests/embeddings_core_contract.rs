use std::{
    error::Error as _,
    io::Cursor,
    num::NonZeroUsize,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, MissingBond, Registry},
    embeddings::{
        Batch, Config, Content, EMBEDDINGS, Embedder, EmbeddingsClient, InputType, Media,
        MediaSource, Modality, Options, Task, Usage,
    },
    http::HttpError,
    secrets::SecretValue,
    vector::Embedding,
};
use serde_json::json;

#[derive(Default)]
struct Echo {
    calls: Mutex<Vec<(Vec<String>, Options)>>,
}

#[async_trait]
impl Embedder for Echo {
    fn name(&self) -> &'static str {
        "rust-test-embeddings"
    }

    async fn embed(&self, inputs: &[String], options: Options) -> Result<Batch, HttpError> {
        self.calls.lock().unwrap().push((inputs.to_vec(), options));
        let embeddings = inputs
            .iter()
            .map(|text| Embedding::try_from(vec![text.len() as f32]).unwrap())
            .collect();
        Ok(Batch {
            embeddings,
            model: self.name().into(),
            usage: Usage {
                prompt_tokens: 3,
                total_tokens: 3,
            },
        })
    }
}

#[test]
fn embeddings_application_access_uses_the_registry_singleton_and_strict_registration() {
    let registry = Registry::default();
    let embeddings = EmbeddingsClient::new(&registry);
    assert_eq!(
        registry.validate_bonds().unwrap_err().missing,
        ["ai-embeddings"]
    );
    assert!(!embeddings.has_provider());
    assert!(embeddings.provider().is_none());
    let error = embeddings.require_provider().err().unwrap();
    assert_eq!(
        error.to_string(),
        "AIEmbeddings provider not configured. Bond a ai-embeddings provider first."
    );
    assert_eq!(
        error
            .source()
            .unwrap()
            .downcast_ref::<MissingBond>()
            .unwrap()
            .category,
        "ai-embeddings"
    );

    let wired: Arc<dyn Embedder> = Arc::new(Echo::default());
    registry.bond(EMBEDDINGS, wired.clone());
    assert!(embeddings.has_provider());
    assert!(registry.validate_bonds().is_ok());
    assert!(Arc::ptr_eq(&embeddings.provider().unwrap(), &wired));
    assert!(Arc::ptr_eq(&embeddings.require_provider().unwrap(), &wired));
    let replacement: Arc<dyn Embedder> = Arc::new(Echo::default());
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert_eq!(
        embeddings
            .set_provider(replacement.clone())
            .unwrap_err()
            .category,
        "ai-embeddings"
    );
    assert!(Arc::ptr_eq(&embeddings.require_provider().unwrap(), &wired));
    registry.configure(Configure {
        strict: Some(false),
        ..Configure::default()
    });
    embeddings.set_provider(replacement.clone()).unwrap();
    assert!(Arc::ptr_eq(
        &embeddings.require_provider().unwrap(),
        &replacement
    ));
    registry.reset();
    assert!(embeddings.provider().is_none());
}

#[tokio::test]
async fn embeddings_distinguish_query_and_document_inputs_and_preserve_result_shape() {
    let provider = Echo::default();
    assert_eq!(provider.modalities(), [Modality::Text]);
    assert_eq!(
        provider
            .embed_query(String::from("rust-query"))
            .await
            .unwrap()
            .as_slice(),
        [10.0]
    );
    let documents = [String::from("a"), String::from("three")];
    let embedded = provider.embed_documents(&documents).await.unwrap();
    assert_eq!(
        embedded.iter().map(Embedding::as_slice).collect::<Vec<_>>(),
        [&[1.0], &[5.0]]
    );

    let options: Options = serde_json::from_value(json!({
        "model": "rust-override", "dimensions": 1, "task": "question-answering", "inputType": "query"
    })).unwrap();
    let embedded = provider
        .embed_content(
            &[Content {
                text: Some("rust".into()),
                ..Content::default()
            }],
            options,
        )
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(embedded).unwrap(),
        json!({
            "embeddings": [[4.0]], "model": "rust-test-embeddings", "usage": {"promptTokens": 3, "totalTokens": 3}
        })
    );
    assert!(matches!(
        provider
            .embed_content(&[Content::default()], Options::default())
            .await,
        Err(HttpError::InvalidRequest)
    ));
    assert!(matches!(
        provider
            .embed_content(
                &[Content {
                    image: Some(Media {
                        mime_type: "image/png".into(),
                        source: MediaSource::Bytes(vec![42])
                    }),
                    ..Content::default()
                }],
                Options::default()
            )
            .await,
        Err(HttpError::InvalidRequest)
    ));
    let calls = provider.calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0].1.input_type, Some(InputType::Query));
    assert_eq!(calls[1].0, documents);
    assert_eq!(calls[1].1.input_type, Some(InputType::Document));
    assert_eq!(calls[2].1.task, Some(Task::QuestionAnswering));
    assert_eq!(calls[2].1.dimensions.map(NonZeroUsize::get), Some(1));
    assert_eq!(calls[2].1.model.as_deref(), Some("rust-override"));
}

#[test]
fn embeddings_media_reads_and_provider_configuration_are_explicit() {
    let cap = NonZeroUsize::new(4).unwrap();
    let media = Media::read(Cursor::new(b"rust"), "image/png", cap).unwrap();
    assert_eq!(media.mime_type, "image/png");
    assert!(matches!(media.source, MediaSource::Bytes(bytes) if bytes == b"rust"));
    for input in [&b""[..], &b"rust-exceeds-limit"[..]] {
        assert!(matches!(
            Media::read(Cursor::new(input), "image/png", cap),
            Err(HttpError::InvalidRequest)
        ));
    }
    let config = Config {
        api_key: Some(SecretValue::new("rust-test-key-placeholder")),
        default_model: Some("rust-model".into()),
        base_url: Some("https://example.invalid/rust-embeddings".parse().unwrap()),
        provider_options: json!({"queue": "rust-fixture"})
            .as_object()
            .unwrap()
            .clone(),
    };
    assert_eq!(config.default_model.as_deref(), Some("rust-model"));
    assert_eq!(config.base_url.unwrap().path(), "/rust-embeddings");
    assert_eq!(config.provider_options["queue"], "rust-fixture");
    assert_eq!(format!("{:?}", config.api_key.unwrap()), "[REDACTED]");
}
