use std::{
    num::NonZeroUsize,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use futures_util::stream;
use molecule_api::{
    ai::{AI, AiClient, AiProvider, Chat, ChatStream, Content, Event, Usage},
    bond::Registry,
    embeddings::{Batch, EMBEDDINGS, Embedder, Options},
    http::HttpError,
    rag::{self, Document, Error, Ingest, Question, RAG, RagProvider},
    vector::{Collection, Condition, Filter, Scalar, VECTOR_STORE},
};
use molecule_api_ai_rag_llm::{
    Llm,
    qa::{self, Ask, ChunkOptions, IndexDocument, Retrieve},
};
use molecule_api_vector::Memory;
use serde_json::{Map, json};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn rag_named_registry_and_grounded_generation_use_only_ranked_documents() {
    let (registry, chat) = fixture();
    let llm = Arc::new(Llm::new(&registry));
    let selected: Arc<dyn RagProvider> = llm.clone();
    registry.bond_named(RAG, "rust-custom", selected.clone());
    assert!(Arc::ptr_eq(
        &rag::provider(&registry, None).unwrap(),
        &selected
    ));
    registry.bond_named(RAG, "rust-alternative", llm);
    assert_eq!(
        rag::provider(&registry, None).err(),
        Some(Error::MissingProvider)
    );
    rag::bond_named(&registry, "rust-explicit", selected.clone());
    assert!(Arc::ptr_eq(
        &rag::provider(&registry, None).unwrap(),
        &selected
    ));
    assert!(Arc::ptr_eq(
        &rag::provider(&registry, Some("rust-explicit")).unwrap(),
        &selected
    ));

    let collection = "rust-test-knowledge";
    let empty = selected
        .ingest(Ingest {
            collection: collection.into(),
            documents: Vec::new(),
            model: None,
        })
        .await
        .unwrap();
    assert_eq!(empty.indexed, 0);
    let indexed = selected
        .ingest(Ingest {
            collection: collection.into(),
            documents: vec![
                document("rust-alpha", "The alpha lamp is blue.", "test"),
                document("rust-beta", "The other lamp is purple.", "omitted"),
            ],
            model: Some("rust-embedding-model".into()),
        })
        .await
        .unwrap();
    assert_eq!((indexed.indexed, indexed.dimension), (2, 2));

    let result = selected
        .query(Question {
            collection: collection.into(),
            query: "What color is the alpha lamp?".into(),
            filter: vec![Filter {
                field: "scope".into(),
                condition: Condition::Eq(Scalar::Text("test".into())),
            }],
            model: Some("rust-chat-model".into()),
            provider: Some("rust-model".into()),
            system: Some("Use full sentences.".into()),
            ..Question::default()
        })
        .await
        .unwrap();
    assert_eq!(result.sources.len(), 1);
    assert_eq!(result.sources[0].id, "rust-alpha");
    assert_eq!(result.answer, "The lamp is blue [1].");
    assert_eq!(result.usage.unwrap().input_tokens, 17);
    {
        let captured = chat.0.lock().unwrap();
        let request = &captured[0];
        assert!(!request.stream && request.tools.is_empty() && request.server_tools.is_empty());
        assert_eq!(request.model.as_deref(), Some("rust-chat-model"));
        assert!(
            request
                .system
                .as_deref()
                .unwrap()
                .ends_with("Use full sentences.")
        );
        let Content::Text(prompt) = &request.messages[0].content else {
            panic!("expected text prompt");
        };
        assert_eq!(
            prompt,
            "Context:\n[1] The alpha lamp is blue.\n\nQuestion: What color is the alpha lamp?"
        );
    }

    selected
        .remove(collection, &["rust-alpha".into(), "rust-beta".into()])
        .await
        .unwrap();
    let removed = selected
        .query(Question {
            collection: collection.into(),
            query: "alpha".into(),
            ..Question::default()
        })
        .await
        .unwrap();
    assert!(removed.sources.is_empty());
    assert!(
        chat.0.lock().unwrap()[1]
            .system
            .as_deref()
            .unwrap()
            .contains("The context is empty")
    );
    let cancellation = CancellationToken::new();
    cancellation.cancel();
    assert_eq!(
        selected
            .query(Question {
                collection: collection.into(),
                cancellation,
                ..Question::default()
            })
            .await
            .err(),
        Some(Error::Cancelled)
    );
    assert_eq!(
        selected
            .query(Question {
                collection: collection.into(),
                query: "alpha".into(),
                provider: Some("rust-missing".into()),
                ..Question::default()
            })
            .await
            .err(),
        Some(Error::ChatConfiguration(
            "AI provider \"rust-missing\" is not bonded. Bond it before querying.".into()
        ))
    );
    assert_eq!(chat.0.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn rag_llm_preserves_only_the_structured_generation_error_key() {
    let (registry, _) = fixture();
    let chat = Arc::new(TestChat(Mutex::default(), true));
    registry.bond_named(AI, "rust-capacity-fixture", chat.clone());
    let llm = Llm::new(&registry);
    let collection = "rust-rag-error";
    llm.ingest(Ingest {
        collection: collection.into(),
        documents: vec![document(
            "rust-alpha",
            "The alpha lamp is blue.",
            "rust-visible",
        )],
        model: None,
    })
    .await
    .unwrap();
    let error = llm
        .query(Question {
            collection: collection.into(),
            query: "alpha".into(),
            provider: Some("rust-capacity-fixture".into()),
            ..Question::default()
        })
        .await
        .unwrap_err();
    let Error::GenerationRejected(ref rejection) = error else {
        panic!("expected a structured generation rejection");
    };
    assert_eq!(rejection.error_key(), Some("ai.error.rustCapacity"));
    assert_eq!(
        error.to_string(),
        "AI generation failed while producing a grounded answer"
    );
    assert!(!format!("{error:?}").contains("rustCapacity"));
    assert!(!format!("{error:?}").contains("rust-private-provider-text"));
    assert_eq!(chat.0.lock().unwrap().len(), 1);

    let rejected_default = llm
        .query(Question {
            collection: collection.into(),
            query: "alpha".into(),
            ..Question::default()
        })
        .await
        .unwrap_err();
    assert!(
        rejected_default
            .to_string()
            .contains("Multiple named AI providers")
    );
}

#[test]
fn rag_chunks_respect_overlap_paragraphs_and_unicode_boundaries() {
    let options = ChunkOptions {
        max_chars: NonZeroUsize::new(10).unwrap(),
        overlap: 3,
        prefer_paragraphs: true,
    };
    assert_eq!(
        qa::chunk_text("abcdefghijklmnopqrstuvwxyz", options).unwrap(),
        ["abcdefghij", "hijklmnopq", "opqrstuvwx", "vwxyz"]
    );
    assert_eq!(
        qa::chunk_text("1234567\n\nabcdefghijk", options).unwrap()[0],
        "1234567"
    );
    assert_eq!(
        qa::chunk_text("1234567890. abcdefghi", options).unwrap()[0],
        "1234567890."
    );
    assert_eq!(
        qa::chunk_text("\u{feff}alpha\u{85} beta gamma", options).unwrap()[0],
        "alpha\u{85} be"
    );
    assert_eq!(qa::chunk_text("", options).unwrap(), [""]);
    assert_eq!(
        qa::chunk_text(
            "🙂🦀汉",
            ChunkOptions {
                max_chars: NonZeroUsize::new(2).unwrap(),
                overlap: 0,
                ..options
            }
        )
        .unwrap(),
        ["🙂", "🦀", "汉"]
    );
    assert!(
        qa::chunk_text(
            "abcdefghijk",
            ChunkOptions {
                overlap: 20,
                ..options
            }
        )
        .unwrap()
        .len()
            > 1
    );
}

#[tokio::test]
async fn rag_qa_indexes_document_chunks_retrieves_ranking_and_declines_after_delete() {
    let (registry, chat) = fixture();
    let collection = "rust-test-qa";
    let storage = registry.require(VECTOR_STORE).unwrap();
    storage
        .create_collection(&Collection {
            name: collection.into(),
            dimension: NonZeroUsize::new(2).unwrap(),
            metric: None,
        })
        .await
        .unwrap();
    let ids = qa::index_document(
        &registry,
        IndexDocument {
            collection: collection.into(),
            document_id: "rust-test-doc".into(),
            text: "Alpha lamp. Beta lamp. Alpha again.".into(),
            metadata: json!({"document_id":"rust-ignored", "scope":"test"})
                .as_object()
                .unwrap()
                .clone(),
            chunking: ChunkOptions {
                max_chars: NonZeroUsize::new(13).unwrap(),
                overlap: 0,
                prefer_paragraphs: false,
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(
        ids,
        ["rust-test-doc::0", "rust-test-doc::1", "rust-test-doc::2"]
    );
    let retrieval = || Retrieve {
        collection: collection.into(),
        query: "alpha".into(),
        top_k: NonZeroUsize::new(2),
        ..Retrieve::default()
    };
    let answer = qa::answer_question(
        &registry,
        Ask {
            retrieval: retrieval(),
            ..Ask::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(answer.sources.len(), 2);
    assert_eq!(answer.sources[0].metadata["document_id"], "rust-test-doc");
    assert_eq!(answer.sources[0].metadata["chunk_index"], 0);
    assert_eq!(answer.answer, "The lamp is blue [1].");
    assert!(answer.context_tokens.is_some());
    assert_eq!(chat.0.lock().unwrap()[0].temperature, Some(0.2));

    qa::delete_document(&registry, collection, "rust-test-doc", None)
        .await
        .unwrap();
    let answer = qa::answer_question(
        &registry,
        Ask {
            retrieval: retrieval(),
            ..Ask::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(answer.answer, "I don't know based on the provided sources.");
    assert!(answer.sources.is_empty());
    assert_eq!(chat.0.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn rag_qa_preserves_filtered_source_json_prompt_slots_and_text_after_in_band_errors() {
    let (registry, _) = fixture();
    registry.clear(AI);
    let ai = AiClient::new(&registry);
    let chat = Arc::new(TestChat(Mutex::default(), true));
    ai.set_named_provider("rust-model", chat.clone()).unwrap();

    let collection = "rust-qa-template";
    registry
        .require(VECTOR_STORE)
        .unwrap()
        .create_collection(&Collection {
            name: collection.into(),
            dimension: NonZeroUsize::new(2).unwrap(),
            metric: None,
        })
        .await
        .unwrap();
    for (id, text, scope) in [
        ("rust-hit", "alpha 🦀 $Z", "rust-visible"),
        ("rust-hidden", "alpha decoy", "rust-hidden"),
    ] {
        qa::index_document(
            &registry,
            IndexDocument {
                collection: collection.into(),
                document_id: id.into(),
                text: text.into(),
                metadata: Map::from_iter([("scope".into(), scope.into())]),
                chunking: ChunkOptions::default(),
            },
        )
        .await
        .unwrap();
    }
    let ask = || Ask {
        model: Some("rust-selected-model".into()),
        temperature: Some(0.0),
        prompt_template: Some("CTX={{CONTEXT}}\nQ={{QUESTION}}\nEXTRA={{QUESTION}}".into()),
        retrieval: Retrieve {
            collection: collection.into(),
            query: "alpha $$ $& $1".into(),
            filter: vec![Filter {
                field: "scope".into(),
                condition: Condition::Eq(Scalar::Text("rust-visible".into())),
            }],
            ..Retrieve::default()
        },
    };
    let answer = qa::answer_question(&registry, ask()).await.unwrap();
    assert_eq!(
        serde_json::to_value(answer).unwrap(),
        json!({
            "answer":"The lamp is blue [1].",
            "sources":[{"id":"rust-hit::0","text":"alpha 🦀 $Z","score":1.0,
                        "metadata":{"scope":"rust-visible","document_id":"rust-hit","chunk_index":0}}],
            "contextTokens":4
        })
    );
    {
        let requests = chat.0.lock().unwrap();
        let request = &requests[0];
        assert_eq!(request.model.as_deref(), Some("rust-selected-model"));
        assert_eq!(request.temperature, Some(0.0));
        let Content::Text(prompt) = &request.messages[0].content else {
            panic!("expected grounded user message");
        };
        assert_eq!(
            prompt,
            "CTX=[1] alpha 🦀 $Z\nQ=alpha $ {{QUESTION}} $1\nEXTRA={{QUESTION}}"
        );
    }
    ai.set_named_provider("rust-second", Arc::new(TestChat::default()))
        .unwrap();
    assert_eq!(
        qa::answer_question(&registry, ask()).await.unwrap_err(),
        Error::MissingChat
    );
    assert_eq!(chat.0.lock().unwrap().len(), 1);
}

fn fixture() -> (Arc<Registry>, Arc<TestChat>) {
    let registry = Arc::new(Registry::default());
    let chat = Arc::new(TestChat::default());
    registry.bond_named(AI, "rust-model", chat.clone());
    registry.bond(EMBEDDINGS, Arc::new(TestEmbeddings));
    registry.bond(VECTOR_STORE, Arc::new(Memory::default()));
    (registry, chat)
}

fn document(id: &str, text: &str, scope: &str) -> Document {
    Document {
        id: id.into(),
        text: text.into(),
        metadata: Map::from_iter([("scope".into(), scope.into())]),
    }
}

struct TestEmbeddings;

#[async_trait]
impl Embedder for TestEmbeddings {
    fn name(&self) -> &'static str {
        "rust-fixture"
    }

    async fn embed(&self, input: &[String], _options: Options) -> Result<Batch, HttpError> {
        Ok(Batch {
            embeddings: input
                .iter()
                .map(|value| {
                    let coordinates = if value.to_ascii_lowercase().contains("alpha") {
                        vec![1.0, 0.0]
                    } else {
                        vec![0.0, 1.0]
                    };
                    coordinates.try_into().unwrap()
                })
                .collect(),
            model: "rust-fixture".into(),
            usage: Default::default(),
        })
    }
}

#[derive(Default)]
struct TestChat(Mutex<Vec<Chat>>, bool);

impl AiProvider for TestChat {
    fn name(&self) -> &str {
        "rust-model"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.0.lock().unwrap().push(params);
        let mut events = vec![
            Ok(Event::Text {
                content: "The lamp is ".into(),
            }),
            Ok(Event::Usage {
                usage: Usage {
                    input_tokens: 12,
                    ..Usage::default()
                },
            }),
            Ok(Event::Text {
                content: "blue [1].".into(),
            }),
            Ok(Event::Done {
                usage: Usage {
                    input_tokens: 17,
                    ..Usage::default()
                },
                provider: None,
            }),
        ];
        if self.1 {
            events.insert(
                1,
                Ok(Event::Error {
                    message: "rust-private-provider-text".into(),
                    error_key: Some("ai.error.rustCapacity".into()),
                }),
            );
        }
        Box::pin(stream::iter(events))
    }
}
