//! Full-text indexes over native PostgreSQL tsvector and SQLite FTS5.

mod queries;

use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write,
    future::Future,
    pin::Pin,
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    bond::Registry,
    database::{
        Cell, DATABASE, Database, DatabaseError, ErrorKind, Parameter, QueryResult, Row,
        SqlDialect, Transaction, with_transaction,
    },
    search::{
        BulkIndexResult, Document, FieldType, IndexDocument, IndexSchema, SearchError,
        SearchProvider, SearchQuery, SearchResult, SuggestOptions, Suggestion,
    },
};
use serde_json::{Map, Value, json};
use tokio::sync::Mutex;

#[derive(Clone)]
pub struct PostgresSearchOptions {
    pub language: String,
    pub table_prefix: String,
    pub gin_index: bool,
}

impl Default for PostgresSearchOptions {
    fn default() -> Self {
        Self {
            language: "english".into(),
            table_prefix: "search_".into(),
            gin_index: true,
        }
    }
}

#[derive(Clone)]
enum Backend {
    Sqlite,
    Postgres(PostgresSearchOptions),
}

/// A search provider that owns a reference to an application database pool.
pub type DatabaseSearch = DatabaseSearchBinding<'static>;

#[derive(Clone)]
enum Access<'a> {
    Pool(Arc<dyn Database>),
    Transaction(Arc<Mutex<&'a mut dyn Transaction>>),
}

/// A database search provider scoped to its underlying database or borrowed transaction.
#[derive(Clone)]
pub struct DatabaseSearchBinding<'a> {
    access: Access<'a>,
    backend: Backend,
    sqlite_indexes: Option<Arc<Mutex<BTreeSet<String>>>>,
    sqlite_failures: Option<Arc<BondFailures>>,
}

impl DatabaseSearch {
    /// Use the database bonded to this application for PostgreSQL full-text search.
    pub fn postgres_from_registry(
        registry: &Registry,
        options: PostgresSearchOptions,
    ) -> Result<Self, SearchError> {
        let database = registry
            .require(DATABASE)
            .map_err(|_| SearchError::InvalidConfiguration)?;
        Self::postgres(database, options)
    }

    pub fn sqlite(database: Arc<dyn Database>) -> Self {
        Self {
            access: Access::Pool(database),
            backend: Backend::Sqlite,
            sqlite_indexes: Some(Arc::default()),
            sqlite_failures: None,
        }
    }

    /// Use the database bonded to this application for SQLite FTS5 indexes.
    pub fn sqlite_from_registry(registry: &Registry) -> Result<Self, SearchError> {
        let database = registry
            .require(DATABASE)
            .map_err(|_| SearchError::InvalidConfiguration)?;
        if database.sql_dialect() != SqlDialect::Sqlite {
            return Err(SearchError::InvalidConfiguration);
        }
        Ok(Self::sqlite(database))
    }

    /// Borrow an open SQLite transaction without taking ownership of its commit.
    pub fn sqlite_in_transaction(
        transaction: &mut dyn Transaction,
    ) -> Result<DatabaseSearchBinding<'_>, SearchError> {
        if transaction.sql_dialect() != SqlDialect::Sqlite {
            return Err(SearchError::InvalidConfiguration);
        }
        Ok(DatabaseSearchBinding {
            access: Access::Transaction(Arc::new(Mutex::new(transaction))),
            backend: Backend::Sqlite,
            sqlite_indexes: None,
            sqlite_failures: None,
        })
    }

    pub fn postgres(
        database: Arc<dyn Database>,
        options: PostgresSearchOptions,
    ) -> Result<Self, SearchError> {
        if options.table_prefix.is_empty()
            || options.table_prefix.len() > 35
            || !options.language.splitn(2, '.').all(|part| {
                (1..=63).contains(&part.len())
                    && part
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            })
        {
            return Err(SearchError::InvalidConfiguration);
        }
        Ok(Self {
            access: Access::Pool(database),
            backend: Backend::Postgres(options),
            sqlite_indexes: None,
            sqlite_failures: None,
        })
    }
}

impl DatabaseSearchBinding<'_> {
    /// Forward SQLite search failures to application analytics with redacted classifications.
    pub fn with_sqlite_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        if matches!(self.backend, Backend::Sqlite) {
            self.sqlite_failures = Some(failures);
        }
        self
    }

    fn observe<T>(
        &self,
        operation: &'static str,
        result: Result<T, SearchError>,
    ) -> Result<T, SearchError> {
        result.inspect_err(|error| {
            observe_sqlite_failure(self.sqlite_failures.as_deref(), operation, error)
        })
    }

    async fn query(
        &self,
        text: &str,
        parameters: &[Parameter<'_>],
    ) -> Result<QueryResult, DatabaseError> {
        match &self.access {
            Access::Pool(database) => database.query(text, parameters).await,
            Access::Transaction(transaction) => {
                transaction.lock().await.query(text, parameters).await
            }
        }
    }

    async fn in_transaction<T>(
        &self,
        operation: impl for<'a> FnOnce(
            &'a mut dyn Transaction,
        ) -> Pin<
            Box<dyn Future<Output = Result<T, SearchFailure>> + Send + 'a>,
        >,
    ) -> Result<T, SearchFailure> {
        match &self.access {
            Access::Pool(database) => with_transaction(database.as_ref(), operation).await,
            Access::Transaction(transaction) => {
                let mut outer = transaction.lock().await;
                let mut nested = outer.begin_nested().await?;
                match operation(nested.as_mut()).await {
                    Ok(result) => {
                        nested.commit().await?;
                        Ok(result)
                    }
                    Err(error) => {
                        let _rollback = nested.rollback().await;
                        Err(error)
                    }
                }
            }
        }
    }

    /// Delete SQLite documents and their search entries in one statement.
    pub async fn bulk_delete(&self, name: &str, ids: &[String]) -> Result<(), SearchError> {
        self.sqlite_delete(name, ids, "bulkDelete").await
    }

    async fn sqlite_delete(
        &self,
        name: &str,
        ids: &[String],
        operation: &'static str,
    ) -> Result<(), SearchError> {
        if !matches!(self.backend, Backend::Sqlite) {
            return Err(SearchError::InvalidConfiguration);
        }
        if ids.is_empty() {
            return Ok(());
        }
        let tables = self.observe(operation, self.tables(name))?;
        let values = json!(ids);
        let result = self
            .query(
                &format!(
                    r#"DELETE FROM "{}" WHERE id IN (SELECT value FROM json_each($1))"#,
                    tables.docs
                ),
                &[Parameter::Json(&values)],
            )
            .await
            .map(|_| ())
            .map_err(|error| SearchFailure::from(error).error());
        self.observe(operation, result)
    }

    fn tables(&self, name: &str) -> Result<Tables, SearchError> {
        match &self.backend {
            Backend::Sqlite => {
                let mut encoded = String::new();
                for unit in name.encode_utf16() {
                    let [first, second] = unit.to_le_bytes();
                    write!(encoded, "{first:02x}{second:02x}").expect("infallible string write");
                }
                Ok(Tables {
                    docs: format!("molecule_search_docs_{encoded}"),
                    fts: format!("molecule_search_fts_{encoded}"),
                    meta: None,
                })
            }
            Backend::Postgres(options) => {
                if name.is_empty() || name.len() > 128 {
                    return Err(SearchError::InvalidInput);
                }
                let docs = sanitize(&format!("{}{name}", options.table_prefix));
                if docs.len() > 51
                    || docs == sanitize(&format!("{}schema_meta", options.table_prefix))
                {
                    return Err(SearchError::InvalidInput);
                }
                let meta = Some(sanitize(&format!("{}schema_meta", options.table_prefix)));
                Ok(Tables {
                    docs,
                    fts: String::new(),
                    meta,
                })
            }
        }
    }

    async fn ensure_sqlite(
        transaction: &mut dyn Transaction,
        tables: Tables,
        searchable: Option<Vec<String>>,
    ) -> Result<(), SearchFailure> {
        let Tables { docs, fts, .. } = tables;
        let filter = if let Some(fields) = searchable {
            let fields = serde_json::to_vec(&fields).map_err(|_| SearchError::InvalidInput)?;
            let mut hex = String::with_capacity(fields.len() * 2);
            for byte in fields {
                write!(hex, "{byte:02x}").expect("infallible string write");
            }
            format!("AND field.key IN (SELECT value FROM json_each(CAST(X'{hex}' AS TEXT)))")
        } else {
            String::new()
        };
        let content = format!(
            r#"(SELECT coalesce(group_concat(part.value,' '),'')
            FROM json_each(new.document) AS field,
            json_each(CASE WHEN field.type='array' THEN field.value ELSE json_array(field.atom) END) AS part
            WHERE field.type IN ('text','array') AND part.type='text' {filter})"#
        );
        for statement in [
            format!("CREATE TABLE IF NOT EXISTS {docs} (rowid INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,
                document TEXT NOT NULL CHECK(json_type(document)='object'))"),
            format!("CREATE VIRTUAL TABLE IF NOT EXISTS {fts} USING fts5(content)"),
            format!("CREATE TRIGGER IF NOT EXISTS {docs}_insert AFTER INSERT ON {docs} BEGIN
                INSERT INTO {fts}(rowid,content) VALUES (new.rowid,{content}); END"),
            format!("CREATE TRIGGER IF NOT EXISTS {docs}_update AFTER UPDATE OF document ON {docs} BEGIN
                UPDATE {fts} SET content={content} WHERE rowid=new.rowid; END"),
            format!("CREATE TRIGGER IF NOT EXISTS {docs}_delete AFTER DELETE ON {docs} BEGIN
                DELETE FROM {fts} WHERE rowid=old.rowid; END"),
        ] {
            transaction.query(&statement,&[]).await?;
        }
        Ok(())
    }

    async fn ensure_postgres(
        transaction: &mut dyn Transaction,
        tables: Tables,
        indexed: bool,
        schema: Option<Value>,
    ) -> Result<(), SearchFailure> {
        let docs = tables.docs;
        let meta = tables.meta.expect("PostgreSQL search metadata table");
        Self::lock_postgres_indexes(transaction, &meta).await?;
        for statement in [
            format!(
                "CREATE TABLE IF NOT EXISTS \"{docs}\" (id TEXT PRIMARY KEY, document JSONB NOT NULL, search_vector TSVECTOR, content TEXT NOT NULL DEFAULT '')"
            ),
            format!(
                "ALTER TABLE \"{docs}\" ADD COLUMN IF NOT EXISTS content TEXT NOT NULL DEFAULT ''"
            ),
            format!(
                "CREATE INDEX IF NOT EXISTS \"idx_{docs}_doc\" ON \"{docs}\" USING GIN(document)"
            ),
        ] {
            transaction.query(&statement, &[]).await?;
        }
        if indexed {
            transaction.query(&format!("CREATE INDEX IF NOT EXISTS \"idx_{docs}_fts\" ON \"{docs}\" USING GIN(search_vector)"),&[]).await?;
        }
        if let Some(schema) = schema {
            transaction
                .query(
                    &format!("CREATE TABLE IF NOT EXISTS \"{meta}\" (table_name TEXT PRIMARY KEY, fields JSONB NOT NULL)"),
                    &[],
                )
                .await?;
            transaction.query(
                &format!("INSERT INTO \"{meta}\" (table_name,fields) VALUES ($1,$2) ON CONFLICT (table_name) DO UPDATE SET fields=excluded.fields"),
                &[Parameter::Text(&docs),Parameter::Json(&schema)],
            ).await?;
        }
        Ok(())
    }

    async fn lock_postgres_indexes(
        transaction: &mut dyn Transaction,
        metadata_table: &str,
    ) -> Result<(), DatabaseError> {
        transaction
            .query(
                "SELECT 1 FROM pg_advisory_xact_lock(hashtext(current_schema()), hashtext($1))",
                &[Parameter::Text(metadata_table)],
            )
            .await?;
        Ok(())
    }

    async fn field_types(
        &self,
        tables: &Tables,
    ) -> Result<BTreeMap<String, FieldType>, SearchFailure> {
        let Some(meta) = &tables.meta else {
            return Ok(BTreeMap::new());
        };
        let sql = format!("SELECT fields FROM \"{meta}\" WHERE table_name=$1");
        match self.query(&sql, &[Parameter::Text(&tables.docs)]).await {
            Ok(result) => result
                .rows
                .into_iter()
                .next()
                .and_then(|mut row| row.remove("fields"))
                .map(|cell| {
                    json_cell(cell).and_then(|value| {
                        serde_json::from_value(value)
                            .map_err(|_| SearchError::InvalidResponse.into())
                    })
                })
                .unwrap_or_else(|| Ok(BTreeMap::new())),
            Err(error) if error.code() == Some("42P01") => Ok(BTreeMap::new()),
            Err(error) => Err(error.into()),
        }
    }
}

#[derive(Clone)]
struct Tables {
    docs: String,
    fts: String,
    meta: Option<String>,
}

#[async_trait]
impl SearchProvider for DatabaseSearchBinding<'_> {
    async fn create_index(
        &self,
        name: &str,
        schema: Option<&IndexSchema>,
    ) -> Result<(), SearchError> {
        let tables = self.observe("createIndex", self.tables(name))?;
        let result = match &self.backend {
            Backend::Sqlite => {
                let mut ready = match &self.sqlite_indexes {
                    Some(indexes) => Some(indexes.lock().await),
                    None => None,
                };
                if ready.as_ref().is_some_and(|indexes| indexes.contains(name)) {
                    return Ok(());
                }
                let fields = schema.and_then(|schema| schema.searchable_fields.clone());
                let created = self
                    .in_transaction(|transaction| {
                        Box::pin(DatabaseSearch::ensure_sqlite(transaction, tables, fields))
                    })
                    .await;
                if created.is_ok()
                    && let Some(indexes) = ready.as_mut()
                    && indexes.len() < 1024
                {
                    indexes.insert(name.to_owned());
                }
                created
            }
            Backend::Postgres(options) => {
                let schema = schema
                    .filter(|schema| !schema.fields.is_empty())
                    .map(|schema| serde_json::to_value(&schema.fields))
                    .transpose()
                    .map_err(|_| SearchError::InvalidInput)?;
                let indexed = options.gin_index;
                self.in_transaction(|transaction| {
                    Box::pin(DatabaseSearch::ensure_postgres(
                        transaction,
                        tables,
                        indexed,
                        schema,
                    ))
                })
                .await
            }
        }
        .map_err(SearchFailure::error);
        self.observe("createIndex", result)
    }

    async fn delete_index(&self, name: &str) -> Result<(), SearchError> {
        let tables = self.observe("deleteIndex", self.tables(name))?;
        let _sqlite_indexes = match &self.sqlite_indexes {
            Some(indexes) => {
                let mut indexes = indexes.lock().await;
                indexes.remove(name);
                Some(indexes)
            }
            None => None,
        };
        let result = self
            .in_transaction(|transaction| {
                Box::pin(async move {
                    if let Some(meta) = &tables.meta {
                        Self::lock_postgres_indexes(transaction, meta).await?;
                    }
                    transaction
                        .query(&format!("DROP TABLE IF EXISTS \"{}\"", tables.docs), &[])
                        .await?;
                    if let Some(meta) = tables.meta {
                        let exists = transaction
                            .query(
                                "SELECT to_regclass($1)::text AS relation",
                                &[Parameter::Text(&format!("\"{meta}\""))],
                            )
                            .await?;
                        if exists
                            .rows
                            .first()
                            .is_some_and(|row| matches!(row.get("relation"), Some(Cell::Text(_))))
                        {
                            transaction
                                .query(
                                    &format!("DELETE FROM \"{meta}\" WHERE table_name=$1"),
                                    &[Parameter::Text(&tables.docs)],
                                )
                                .await?;
                        }
                    } else {
                        transaction
                            .query(&format!("DROP TABLE IF EXISTS \"{}\"", tables.fts), &[])
                            .await?;
                    }
                    Ok::<_, SearchFailure>(())
                })
            })
            .await
            .map_err(SearchFailure::error);
        self.observe("deleteIndex", result)
    }

    async fn index(&self, name: &str, id: &str, document: &Document) -> Result<(), SearchError> {
        let tables = self.observe("index", self.tables(name))?;
        let serialized = Value::Object(document.clone());
        let (sql, parameters) = match &self.backend {
            Backend::Sqlite => (
                sqlite_upsert(&tables.docs),
                vec![Parameter::Text(id), Parameter::Json(&serialized)],
            ),
            Backend::Postgres(options) => {
                if !valid_document_id(id) {
                    return Err(SearchError::InvalidInput);
                }
                let text = full_text(document);
                self.query(&format!(r#"INSERT INTO "{}" (id,document,search_vector,content)
                    VALUES ($1,$2,to_tsvector($3::regconfig,$4),$4) ON CONFLICT(id) DO UPDATE SET
                    document=excluded.document,search_vector=excluded.search_vector,content=excluded.content"#,tables.docs),
                    &[Parameter::Text(id),Parameter::Json(&serialized),Parameter::Text(&options.language),Parameter::Text(&text)],
                ).await.map_err(|error|SearchFailure::from(error).error())?;
                return Ok(());
            }
        };
        let result = self
            .query(&sql, &parameters)
            .await
            .map(|_| ())
            .map_err(|error| SearchFailure::from(error).error());
        self.observe("index", result)
    }

    async fn bulk_index(
        &self,
        name: &str,
        documents: &[IndexDocument],
    ) -> Result<BulkIndexResult, SearchError> {
        let tables = self.observe("bulkIndex", self.tables(name))?;
        let mut result = BulkIndexResult::default();
        if documents.is_empty() {
            return Ok(result);
        }
        if matches!(self.backend, Backend::Sqlite) {
            let sql = sqlite_upsert(&tables.docs);
            let documents: Vec<_> = documents
                .iter()
                .map(|entry| (entry.id.clone(), Value::Object(entry.document.clone())))
                .collect();
            let failures = self.sqlite_failures.clone();
            let outcome = self
                .in_transaction(|transaction| {
                    Box::pin(async move {
                        for (id, document) in documents {
                            match transaction
                                .query(&sql, &[Parameter::Text(&id), Parameter::Json(&document)])
                                .await
                            {
                                Ok(_) => result.indexed += 1,
                                Err(error) => {
                                    observe_sqlite_failure(
                                        failures.as_deref(),
                                        "bulkIndex",
                                        &SearchFailure::from(error).error(),
                                    );
                                    result.failed += 1;
                                    result
                                        .errors
                                        .insert(id, "SQLite rejected the document.".into());
                                }
                            }
                        }
                        Ok(result)
                    })
                })
                .await
                .map_err(SearchFailure::error);
            return self.observe("bulkIndex", outcome);
        }
        if let Backend::Postgres(options) = &self.backend
            && documents.iter().all(|entry| valid_document_id(&entry.id))
        {
            let batch = Value::Array(
                documents
                    .iter()
                    .map(|entry| {
                        json!({
                            "id": entry.id,
                            "document": entry.document,
                            "content": full_text(&entry.document),
                        })
                    })
                    .collect(),
            );
            let sql = format!(
                r#"INSERT INTO "{}" (id,document,search_vector,content)
                SELECT id,document,to_tsvector($2::regconfig,content),content
                FROM jsonb_to_recordset($1) AS batch(id TEXT,document JSONB,content TEXT)
                ON CONFLICT(id) DO UPDATE SET document=excluded.document,
                    search_vector=excluded.search_vector,content=excluded.content"#,
                tables.docs
            );
            if self
                .query(
                    &sql,
                    &[Parameter::Json(&batch), Parameter::Text(&options.language)],
                )
                .await
                .is_ok()
            {
                result.indexed = documents.len();
                return Ok(result);
            }
            // The failed statement leaves the batch untouched. Retry in input order
            // so duplicate IDs and row-level errors retain their individual results.
        }
        for document in documents {
            let outcome = self.index(name, &document.id, &document.document).await;
            account_for_index(&mut result, &document.id, outcome);
        }
        Ok(result)
    }

    async fn search(&self, name: &str, query: &SearchQuery) -> Result<SearchResult, SearchError> {
        let tables = self.observe("search", self.tables(name))?;
        let result = self
            .search_page(tables, query)
            .await
            .map_err(SearchFailure::error);
        self.observe("search", result)
    }

    async fn delete(&self, name: &str, id: &str) -> Result<(), SearchError> {
        if matches!(self.backend, Backend::Sqlite) {
            return self.sqlite_delete(name, &[id.to_owned()], "delete").await;
        }
        let tables = self.tables(name)?;
        self.query(
            &format!("DELETE FROM \"{}\" WHERE id=$1", tables.docs),
            &[Parameter::Text(id)],
        )
        .await
        .map_err(|error| SearchFailure::from(error).error())?;
        Ok(())
    }

    async fn suggest(
        &self,
        name: &str,
        text: &str,
        options: &SuggestOptions,
    ) -> Result<Vec<Suggestion>, SearchError> {
        let tables = self.observe("suggest", self.tables(name))?;
        let result = self
            .suggestions(tables, text, options)
            .await
            .map_err(SearchFailure::error);
        self.observe("suggest", result)
    }

    async fn get_document(&self, name: &str, id: &str) -> Result<Option<Document>, SearchError> {
        let tables = self.observe("getDocument", self.tables(name))?;
        let result = self
            .query(
                &format!("SELECT document FROM \"{}\" WHERE id=$1", tables.docs),
                &[Parameter::Text(id)],
            )
            .await
            .map_err(SearchFailure::from)
            .and_then(|result| {
                result
                    .rows
                    .into_iter()
                    .next()
                    .map(parse_document)
                    .transpose()
            })
            .map_err(SearchFailure::error);
        self.observe("getDocument", result)
    }
}

fn sqlite_upsert(table: &str) -> String {
    format!(
        r#"INSERT INTO "{table}" (id,document) VALUES ($1,$2)
        ON CONFLICT(id) DO UPDATE SET document=excluded.document"#
    )
}

fn observe_sqlite_failure(
    failures: Option<&BondFailures>,
    operation: &'static str,
    error: &SearchError,
) {
    if let Some(failures) = failures {
        let error_name = match error {
            SearchError::InvalidConfiguration => "SqliteSearchNotConfigured",
            SearchError::InvalidInput => "InvalidSqliteSearchRequest",
            SearchError::Unavailable => "SqliteSearchUnavailable",
            SearchError::InvalidResponse => "InvalidSqliteSearchResponse",
            _ => "SqliteSearchFailed",
        };
        failures.track(BondFailure {
            bond: "search-sqlite",
            operation,
            error_name,
            message: None,
            detail: None,
        });
    }
}

fn account_for_index(result: &mut BulkIndexResult, id: &str, outcome: Result<(), SearchError>) {
    match outcome {
        Ok(()) => result.indexed += 1,
        Err(error) => {
            result.failed += 1;
            result.errors.insert(id.to_owned(), error.to_string());
        }
    }
}

fn valid_document_id(id: &str) -> bool {
    (1..=4096).contains(&id.len())
}

fn sanitize(value: &str) -> String {
    value
        .chars()
        .map(|value| {
            if value.is_ascii_alphanumeric() || value == '_' {
                value.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect()
}

fn full_text(document: &Document) -> String {
    document
        .values()
        .flat_map(|value| match value {
            Value::String(value) => vec![value.as_str()],
            Value::Array(values) => values.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn words(text: &str) -> BTreeSet<&str> {
    text.split(|character: char| !character.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect()
}

fn parse_document(mut row: Row) -> Result<Map<String, Value>, SearchFailure> {
    match json_cell(row.remove("document").ok_or(SearchError::InvalidResponse)?)? {
        Value::Object(document) => Ok(document),
        _ => Err(SearchError::InvalidResponse.into()),
    }
}

fn json_cell(cell: Cell) -> Result<Value, SearchFailure> {
    match cell {
        Cell::Json(value) => Ok(value),
        Cell::Text(text) => {
            serde_json::from_str(&text).map_err(|_| SearchError::InvalidResponse.into())
        }
        _ => Err(SearchError::InvalidResponse.into()),
    }
}

enum SearchFailure {
    Database(DatabaseError),
    Search(SearchError),
}

impl SearchFailure {
    fn error(self) -> SearchError {
        match self {
            Self::Search(error) => error,
            Self::Database(error) if error.kind() == ErrorKind::Connection => {
                SearchError::Unavailable
            }
            Self::Database(error) if error.kind() == ErrorKind::InvalidParameters => {
                SearchError::InvalidInput
            }
            Self::Database(_) => SearchError::FailedTask,
        }
    }
}

impl From<DatabaseError> for SearchFailure {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl From<SearchError> for SearchFailure {
    fn from(error: SearchError) -> Self {
        Self::Search(error)
    }
}
