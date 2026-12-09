//! Grounded generation over the application's registered retrieval and chat providers.

mod generation;
pub mod qa;

use std::{
    num::NonZeroUsize,
    sync::{Arc, Weak},
};

use async_trait::async_trait;
use molecule_api::{
    ai::{self, Chat},
    bond::Registry,
    i18n::{Interpolation, TranslateOptions, Values, translate},
    rag::{Answer, Error, Indexed, Ingest, Question, RagProvider},
};
use molecule_api_utilities::semantic_search::{
    self, IndexDocuments, SearchParams, index_documents, remove_documents, search,
};

const TOP_K: NonZeroUsize = NonZeroUsize::new(5).expect("nonzero RAG top K");
const GROUNDING: &str = "Answer the question using ONLY the provided context. Cite sources as [n]. If the context is insufficient, say so.";
const EMPTY_CONTEXT: &str = "The context is empty — no relevant documents were retrieved. Tell the user you do not have information on that rather than guessing.";

pub struct Llm {
    registry: Weak<Registry>,
}

impl Llm {
    pub fn new(registry: &Arc<Registry>) -> Self {
        Self {
            registry: Arc::downgrade(registry),
        }
    }

    fn registry(&self) -> Result<Arc<Registry>, Error> {
        self.registry.upgrade().ok_or(Error::MissingProvider)
    }
}

#[async_trait]
impl RagProvider for Llm {
    fn name(&self) -> &str {
        "llm"
    }

    async fn ingest(&self, input: Ingest) -> Result<Indexed, Error> {
        let registry = self.registry()?;
        index_documents(
            &registry,
            IndexDocuments {
                collection: input.collection,
                documents: input.documents,
                model: input.model,
            },
        )
        .await
        .map_err(retrieval)
    }

    async fn query(&self, input: Question) -> Result<Answer, Error> {
        let registry = self.registry()?;
        let sources = tokio::select! {
            biased;
            () = input.cancellation.cancelled() => return Err(Error::Cancelled),
            result = search(&registry, SearchParams {
                collection: input.collection,
                query: input.query.clone(),
                top_k: input.top_k.or(Some(TOP_K)),
                filter: input.filter,
                min_score: input.min_score,
                model: None,
            }) => result.map_err(retrieval)?,
        };
        let chat = if let Some(name) = input.provider.as_deref().filter(|name| !name.is_empty()) {
            ai::provider(&registry, Some(name)).ok_or_else(|| {
                Error::ChatConfiguration(translate(
                    &registry,
                    "ai-rag.error.aiProviderNotBonded",
                    Some(&Values::from([(
                        "name".to_owned(),
                        Interpolation::Text(name.to_owned()),
                    )])),
                    TranslateOptions {
                        default_value: Some(
                            "AI provider \"{{name}}\" is not bonded. Bond it before querying.",
                        ),
                        ..TranslateOptions::default()
                    },
                ))
            })?
        } else {
            ai::require_provider(&registry)
                .map_err(|error| Error::ChatConfiguration(error.to_string()))?
        };
        let mut system = GROUNDING.to_owned();
        let context = if sources.is_empty() {
            system.push_str("\n\n");
            system.push_str(EMPTY_CONTEXT);
            "(no relevant documents were found)".into()
        } else {
            generation::numbered_context(
                sources
                    .iter()
                    .map(|source| source.content.as_deref().unwrap_or_default()),
            )?
        };
        if let Some(guidance) = input.system.filter(|value| !value.is_empty()) {
            system.push_str("\n\n");
            system.push_str(&guidance);
        }
        let (answer, usage) = generation::complete(
            chat.as_ref(),
            Chat {
                messages: vec![generation::user(format!(
                    "Context:\n{context}\n\nQuestion: {}",
                    input.query
                ))],
                system: Some(system),
                model: input.model,
                stream: false,
                cancellation: input.cancellation,
                ..Chat::default()
            },
            generation::InBandErrors::Fail,
        )
        .await?;
        Ok(Answer {
            answer,
            sources,
            usage,
        })
    }

    async fn remove(&self, collection: &str, ids: &[String]) -> Result<(), Error> {
        let registry = self.registry()?;
        remove_documents(&registry, collection, ids)
            .await
            .map_err(retrieval)
    }
}

fn retrieval(error: semantic_search::Error) -> Error {
    match error {
        semantic_search::Error::MissingBond(_) => Error::MissingRetrieval,
        _ => Error::RetrievalFailed,
    }
}
