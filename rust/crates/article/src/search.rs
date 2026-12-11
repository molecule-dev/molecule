use std::{
    collections::BTreeSet,
    sync::{Arc, LazyLock},
};

use molecule_api::{
    bond::Registry,
    database::{DatabaseError, ErrorKind},
    search::{FieldType, IndexSchema, SEARCH, SearchError, SearchQuery},
};
use regex::Regex;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::store::{ArticlesStore, find_id};

const FIELDS: [&str; 4] = ["title", "description", "body", "tagList"];
const PER_PAGE: u32 = 1000;
static SCHEMA: LazyLock<IndexSchema> = LazyLock::new(|| IndexSchema {
    fields: FIELDS
        .into_iter()
        .map(|field| (field.to_owned(), FieldType::Text))
        .collect(),
    searchable_fields: Some(FIELDS.map(str::to_owned).to_vec()),
    ..IndexSchema::default()
});
static SEARCH_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]").expect("valid search token pattern"));

pub(crate) struct ArticleSearch {
    registry: Arc<Registry>,
    index: String,
    writes: Mutex<()>,
}

impl ArticleSearch {
    pub(crate) fn new(registry: Arc<Registry>, index: String) -> Self {
        Self {
            registry,
            index,
            writes: Mutex::new(()),
        }
    }

    pub(crate) async fn sync(&self, store: &ArticlesStore, id: Uuid) -> Result<(), DatabaseError> {
        let Some(provider) = self.registry.get(SEARCH) else {
            return Ok(());
        };
        let _write = self.writes.lock().await;
        // Read the committed state after acquiring the lock so a delayed request
        // cannot overwrite a newer update from another request to this store.
        let id_text = id.to_string();
        if let Some(row) = find_id(&store.data(), id).await? {
            provider
                .create_index(&self.index, Some(&SCHEMA))
                .await
                .map_err(search_error)?;
            provider
                .index(&self.index, &id_text, &row.search_document())
                .await
                .map_err(search_error)?;
        } else {
            let _ = provider.delete(&self.index, &id_text).await;
        }
        Ok(())
    }

    pub(crate) async fn matching_ids(
        &self,
        text: &str,
    ) -> Result<Option<BTreeSet<Uuid>>, DatabaseError> {
        let Some(provider) = self
            .registry
            .get(SEARCH)
            .filter(|_| SEARCH_TOKEN.is_match(text))
        else {
            return Ok(None);
        };
        provider
            .create_index(&self.index, Some(&SCHEMA))
            .await
            .map_err(search_error)?;
        let mut query = SearchQuery {
            text: text.to_owned(),
            per_page: PER_PAGE,
            ..SearchQuery::default()
        };
        let mut ids = BTreeSet::new();
        let mut seen = 0;
        loop {
            let result = provider
                .search(&self.index, &query)
                .await
                .map_err(search_error)?;
            let received = result.hits.len();
            seen += received as u64;
            ids.extend(
                result
                    .hits
                    .into_iter()
                    .filter_map(|hit| hit.id.parse::<Uuid>().ok()),
            );
            if seen >= result.total || received < PER_PAGE as usize {
                break;
            }
            query.page = query
                .page
                .checked_add(1)
                .ok_or_else(|| search_error(SearchError::InvalidResponse))?;
        }
        Ok(Some(ids))
    }
}

fn search_error(error: SearchError) -> DatabaseError {
    DatabaseError::new(ErrorKind::Query, None, Some(Box::new(error)))
}
