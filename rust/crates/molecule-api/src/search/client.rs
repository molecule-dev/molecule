use std::{fmt, sync::Arc};

use super::{
    BulkIndexResult, Document, IndexDocument, IndexSchema, SEARCH, SearchError, SearchProvider,
    SearchQuery, SearchResult, SuggestOptions, Suggestion,
};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

/// Indexing, retrieval, and full-text search through one application's provider.
pub struct SearchClient<'a>(&'a Registry);

impl<'a> SearchClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(SEARCH);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn SearchProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(SEARCH, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(SEARCH)
    }

    pub fn provider(&self) -> Result<Arc<dyn SearchProvider>, SearchClientError> {
        self.0
            .require(SEARCH)
            .map_err(|source| SearchClientError::NotConfigured {
                source,
                message: translate(
                    self.0,
                    "search.error.noProvider",
                    None,
                    TranslateOptions {
                        default_value: Some(
                            "Search provider not configured. Bond one first using bond('search', provider).",
                        ),
                        ..TranslateOptions::default()
                    },
                ),
            })
    }

    pub async fn create_index(
        &self,
        name: &str,
        schema: Option<&IndexSchema>,
    ) -> Result<(), SearchClientError> {
        Ok(self.provider()?.create_index(name, schema).await?)
    }

    pub async fn delete_index(&self, name: &str) -> Result<(), SearchClientError> {
        Ok(self.provider()?.delete_index(name).await?)
    }

    pub async fn index(
        &self,
        name: &str,
        id: &str,
        document: &Document,
    ) -> Result<(), SearchClientError> {
        Ok(self.provider()?.index(name, id, document).await?)
    }

    pub async fn bulk_index(
        &self,
        name: &str,
        documents: &[IndexDocument],
    ) -> Result<BulkIndexResult, SearchClientError> {
        Ok(self.provider()?.bulk_index(name, documents).await?)
    }

    pub async fn search(
        &self,
        name: &str,
        query: &SearchQuery,
    ) -> Result<SearchResult, SearchClientError> {
        Ok(self.provider()?.search(name, query).await?)
    }

    pub async fn delete_document(&self, name: &str, id: &str) -> Result<(), SearchClientError> {
        Ok(self.provider()?.delete(name, id).await?)
    }

    pub async fn suggest(
        &self,
        name: &str,
        text: &str,
        options: &SuggestOptions,
    ) -> Result<Vec<Suggestion>, SearchClientError> {
        Ok(self.provider()?.suggest(name, text, options).await?)
    }

    pub async fn get_document(
        &self,
        name: &str,
        id: &str,
    ) -> Result<Option<Document>, SearchClientError> {
        Ok(self.provider()?.get_document(name, id).await?)
    }
}

#[derive(Debug)]
pub enum SearchClientError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    Provider(SearchError),
}

impl From<SearchError> for SearchClientError {
    fn from(error: SearchError) -> Self {
        Self::Provider(error)
    }
}

impl fmt::Display for SearchClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for SearchClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}
