use std::{num::NonZeroUsize, sync::Arc, time::Duration};

use molecule_api::{
    ai::AiClient,
    bond::Registry,
    database::Database,
    embeddings::EMBEDDINGS,
    rag::{self, Question, RAG},
    vector::{Collection, Condition, Filter, Scalar, VECTOR_STORE, VectorStore},
};
use molecule_api_ai_openai::{Api, OpenAi, Options};
use molecule_api_ai_rag_llm::{
    Llm,
    qa::{self, Ask, ChunkOptions, IndexDocument, Retrieve},
};
use molecule_api_embeddings::{OpenAi as OpenAiEmbeddings, OpenAiOptions};
use molecule_api_sqlx::{FailureReporter, Postgres};
use molecule_api_vector::{Pgvector, PgvectorOptions};
use serde_json::Map;
use url::Url;

#[tokio::test]
#[ignore = "requires a disposable rust-* PostgreSQL database and a configured OpenAI key"]
async fn rag_qa_live_openai_embeddings_chat_and_pgvector() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable database URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("invalid test database URL"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .expect("connect to the isolated PostgreSQL database"),
    );
    let store = Arc::new(
        Pgvector::open(
            database,
            PgvectorOptions {
                table_prefix: "rust-rag-".into(),
                ..PgvectorOptions::default()
            },
        )
        .await
        .expect("initialize the isolated pgvector store"),
    );
    let dimension = NonZeroUsize::new(32).unwrap();
    let collection = "rust-rag-qa";
    store
        .create_collection(&Collection {
            name: collection.into(),
            dimension,
            metric: None,
        })
        .await
        .unwrap();

    let registry = Arc::new(Registry::default());
    let key = std::env::var("OPENAI_API_KEY").expect("set the configured OpenAI key");
    registry.bond(VECTOR_STORE, store.clone());
    registry.bond(
        EMBEDDINGS,
        Arc::new(
            OpenAiEmbeddings::new(
                Some(&key),
                OpenAiOptions {
                    dimensions: Some(dimension),
                    ..OpenAiOptions::default()
                },
            )
            .unwrap(),
        ),
    );
    AiClient::new(&registry)
        .set_named_provider(
            "rust-openai",
            Arc::new(
                OpenAi::new(
                    Some(&key),
                    Options {
                        model: "gpt-4o-mini".into(),
                        api: Some(Api::Responses),
                        max_tokens: 64,
                        timeout: Duration::from_secs(30),
                        ..Options::default()
                    },
                )
                .unwrap(),
            ),
        )
        .unwrap();
    drop(key);

    for (id, text, scope) in [
        (
            "rust-lamp",
            "The color of the fictional Rust Harbor lamp is blue.",
            "rust-public",
        ),
        (
            "rust-decoy",
            "The color of a different fictional lamp is red.",
            "rust-decoy",
        ),
    ] {
        assert_eq!(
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
            .expect("embed and insert the RAG source"),
            [format!("{id}::0")]
        );
    }
    let question = "Which color is the fictional Rust Harbor lamp? Cite [1].";
    let filter = vec![Filter {
        field: "scope".into(),
        condition: Condition::Eq(Scalar::Text("rust-public".into())),
    }];
    let answer = qa::answer_question(
        &registry,
        Ask {
            retrieval: Retrieve {
                collection: collection.into(),
                query: question.into(),
                filter: filter.clone(),
                ..Retrieve::default()
            },
            temperature: Some(0.0),
            ..Ask::default()
        },
    )
    .await
    .expect("retrieve from pgvector and stream an answer with OpenAI Responses");
    assert_eq!(answer.sources.len(), 1);
    assert_eq!(answer.sources[0].id, "rust-lamp::0");
    assert!(answer.context_tokens.is_some_and(|tokens| tokens > 0));
    assert!(answer.answer.to_ascii_lowercase().contains("blue"));
    assert!(answer.answer.contains("[1]"));

    registry.bond_named(RAG, "rust-llm", Arc::new(Llm::new(&registry)));
    let bonded = rag::provider(&registry, Some("rust-llm"))
        .unwrap()
        .query(Question {
            collection: collection.into(),
            query: question.into(),
            filter,
            provider: Some("rust-openai".into()),
            ..Question::default()
        })
        .await
        .expect("complete a grounded answer through the named RAG bond");
    assert_eq!(bonded.sources.len(), 1);
    assert_eq!(bonded.sources[0].id, "rust-lamp::0");
    assert!(bonded.answer.to_ascii_lowercase().contains("blue"));
    assert!(bonded.answer.contains("[1]"));
    assert!(bonded.usage.is_some_and(|usage| usage.input_tokens > 0));

    qa::delete_document(&registry, collection, "rust-lamp", Some(1))
        .await
        .unwrap();
    let survivors = store
        .fetch(
            collection,
            &["rust-lamp::0".to_owned(), "rust-decoy::0".to_owned()],
        )
        .await
        .unwrap();
    assert_eq!(survivors.len(), 1);
    assert_eq!(survivors[0].id, "rust-decoy::0");
    store.delete_collection(collection).await.unwrap();
}
