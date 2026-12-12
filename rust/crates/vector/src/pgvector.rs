use std::fmt::Write;
use std::num::NonZeroUsize;
use std::sync::Arc;

use async_trait::async_trait;
use molecule_api::data_store::Identifier;
use molecule_api::database::{Cell, Database, Parameter, ParameterType, Row, with_transaction};
use molecule_api::vector::{
    Collection, Condition, Embedding, Filter, Match, Metric, Query, Record, Scalar, VectorError,
    VectorStore,
};
use serde_json::Value;

use crate::Result;

/// PostgreSQL schema, collection table namespace, and the default similarity metric.
pub struct PgvectorOptions {
    pub schema: String,
    pub table_prefix: String,
    pub default_metric: Metric,
}

impl Default for PgvectorOptions {
    fn default() -> Self {
        Self {
            schema: "public".to_owned(),
            table_prefix: "mol_vectors_".to_owned(),
            default_metric: Metric::Cosine,
        }
    }
}

/// Similarity search over database-backed collections with the pgvector extension.
pub struct Pgvector {
    database: Arc<dyn Database>,
    schema: Identifier,
    prefix: String,
    registry: String,
    default_metric: Metric,
}

impl Pgvector {
    /// Verify the schema and create the vector extension and collection registry.
    pub async fn open(database: Arc<dyn Database>, options: PgvectorOptions) -> Result<Self> {
        let schema = identifier(&options.schema).map_err(|_| VectorError::InvalidConfiguration)?;
        if options.table_prefix.is_empty() {
            return Err(VectorError::InvalidConfiguration);
        }
        let registry_name = identifier(&format!("{}collections", options.table_prefix))
            .map_err(|_| VectorError::InvalidConfiguration)?;
        let registry = format!("{schema}.{registry_name}");
        let create_registry = format!(
            "CREATE TABLE IF NOT EXISTS {registry} (
                name TEXT PRIMARY KEY, dimension INTEGER NOT NULL, metric TEXT NOT NULL DEFAULT 'cosine',
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )"
        );
        with_transaction(database.as_ref(), |transaction| {
            Box::pin(async move {
                transaction
                    .query(
                        "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('molecule-pgvector-bootstrap', 0))",
                        &[],
                    )
                    .await?;
                transaction
                    .query("CREATE EXTENSION IF NOT EXISTS vector", &[])
                    .await?;
                transaction.query(&create_registry, &[]).await?;
                Ok::<(), VectorError>(())
            })
        })
        .await?;
        Ok(Self {
            database,
            schema,
            prefix: options.table_prefix,
            registry,
            default_metric: options.default_metric,
        })
    }

    fn table(&self, name: &str) -> Result<String> {
        if name.is_empty() {
            return Err(VectorError::InvalidInput);
        }
        let normalized = name
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || ch == '_' {
                    ch
                } else {
                    '_'
                }
            })
            .collect::<String>();
        if normalized == "collections" {
            return Err(VectorError::InvalidInput);
        }
        let name = identifier(&format!("{}{}", self.prefix, normalized))?;
        Ok(format!("{}.{name}", self.schema))
    }

    async fn collection(&self, name: &str) -> Result<Meta> {
        let mut rows = self
            .database
            .query(
                &format!(
                    "SELECT dimension, metric FROM {} WHERE name = $1",
                    self.registry
                ),
                &[Parameter::Text(name)],
            )
            .await?
            .rows;
        let Some(row) = rows.pop() else {
            return Err(VectorError::NotFound);
        };
        Meta::read(row)
    }
}

struct Meta {
    dimension: NonZeroUsize,
    metric: Metric,
}

impl Meta {
    fn read(mut row: Row) -> Result<Self> {
        let Some(Cell::Integer(dimension)) = row.remove("dimension") else {
            return Err(VectorError::InvalidResponse);
        };
        let dimension = usize::try_from(dimension)
            .ok()
            .and_then(NonZeroUsize::new)
            .ok_or(VectorError::InvalidResponse)?;
        let metric = match text(&mut row, "metric")?.as_str() {
            "cosine" => Metric::Cosine,
            "euclidean" => Metric::Euclidean,
            "inner_product" => Metric::InnerProduct,
            _ => return Err(VectorError::InvalidResponse),
        };
        Ok(Self { dimension, metric })
    }
}

#[async_trait]
impl VectorStore for Pgvector {
    fn name(&self) -> &'static str {
        "pgvector"
    }

    async fn create_collection(&self, collection: &Collection) -> Result<()> {
        let table = self.table(&collection.name)?;
        let dimension = collection.dimension.get();
        if dimension > 16_000 {
            return Err(VectorError::InvalidEmbedding);
        }
        let metric = collection.metric.unwrap_or(self.default_metric);
        let registry = self.registry.clone();
        let name = collection.name.clone();
        let (metric_name, index_class) = metric_names(metric);
        with_transaction(self.database.as_ref(), |transaction| Box::pin(async move {
            let inserted = transaction.query(&format!("INSERT INTO {registry} (name, dimension, metric)
                 VALUES ($1,$2,$3) ON CONFLICT (name) DO NOTHING RETURNING name"),
                &[Parameter::Text(&name), Parameter::Integer(dimension as i64), Parameter::Text(metric_name)],
            ).await?;
            if inserted.rows.is_empty() {
                let mut existing = transaction.query(&format!("SELECT dimension, metric FROM {registry} WHERE name = $1 FOR SHARE"), &[Parameter::Text(&name)]).await?.rows;
                let existing = existing.pop().ok_or(VectorError::NotFound)?;
                return if Meta::read(existing)?.dimension.get() == dimension { Ok(()) } else { Err(VectorError::DimensionConflict) };
            }
            transaction.query(&format!("CREATE TABLE {table} (
                id TEXT PRIMARY KEY, embedding vector({dimension}) NOT NULL, metadata JSONB, content TEXT,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )"), &[]).await?;
            if dimension <= 2000 {
                transaction.query(&format!("CREATE INDEX ON {table} USING hnsw (embedding {index_class})"), &[]).await?;
            }
            transaction.query(&format!("CREATE INDEX ON {table} USING gin (metadata jsonb_path_ops)"), &[]).await?;
            Ok(())
        })).await
    }

    async fn delete_collection(&self, name: &str) -> Result<()> {
        let table = self.table(name)?;
        let registry = self.registry.clone();
        let name = name.to_owned();
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let deleted = transaction
                    .query(
                        &format!("DELETE FROM {registry} WHERE name = $1 RETURNING name"),
                        &[Parameter::Text(&name)],
                    )
                    .await?;
                if !deleted.rows.is_empty() {
                    transaction
                        .query(&format!("DROP TABLE {table}"), &[])
                        .await?;
                }
                Ok(())
            })
        })
        .await
    }

    async fn list_collections(&self) -> Result<Vec<String>> {
        self.database
            .query(
                &format!("SELECT name FROM {} ORDER BY name", self.registry),
                &[],
            )
            .await?
            .rows
            .into_iter()
            .map(|mut row| text(&mut row, "name"))
            .collect()
    }

    async fn upsert(&self, name: &str, records: &[Record]) -> Result<()> {
        if records.is_empty() {
            return Ok(());
        }
        let table = self.table(name)?;
        let records = records.to_vec();
        let name = name.to_owned();
        let registry = self.registry.clone();
        with_transaction(self.database.as_ref(), |transaction| Box::pin(async move {
            let mut rows = transaction.query(&format!("SELECT dimension, metric FROM {registry} WHERE name = $1 FOR SHARE"), &[Parameter::Text(&name)]).await?.rows;
            let meta = Meta::read(rows.pop().ok_or(VectorError::NotFound)?)?;
            for record in &records {
                record.embedding.validate_dimension(meta.dimension)?;
                if record.id.is_empty() { return Err(VectorError::InvalidInput); }
            }
            let sql = format!("INSERT INTO {table} (id, embedding, metadata, content) VALUES ($1,$2::vector,$3,$4)
                ON CONFLICT (id) DO UPDATE SET embedding=EXCLUDED.embedding, metadata=EXCLUDED.metadata,
                content=EXCLUDED.content, updated_at=now()");
            for record in records {
                let encoded = embedding(&record.embedding)?;
                let metadata = (!record.metadata.is_empty()).then_some(Value::Object(record.metadata));
                let metadata = metadata.as_ref().map_or(Parameter::Null(ParameterType::Json), Parameter::Json);
                transaction.query(&sql, &[
                    Parameter::Text(&record.id), Parameter::Text(&encoded), metadata,
                    record.content.as_deref().map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
                ]).await?;
            }
            Ok(())
        })).await
    }

    async fn query(&self, name: &str, query: &Query) -> Result<Vec<Match>> {
        let table = self.table(name)?;
        let meta = self.collection(name).await?;
        query.embedding.validate_dimension(meta.dimension)?;
        if query.min_score.is_some_and(|score| !score.is_finite())
            || query.filters.len() > (usize::from(u16::MAX) - 2) / 2
        {
            return Err(VectorError::InvalidInput);
        }
        let operator = match meta.metric {
            Metric::Cosine => "<=>",
            Metric::Euclidean => "<->",
            Metric::InnerProduct => "<#>",
        };
        let encoded = embedding(&query.embedding)?;
        let mut sql = format!(
            "SELECT id, embedding::text, metadata, content, embedding {operator} $1::vector AS distance FROM {table}"
        );
        let operands = query
            .filters
            .iter()
            .map(operand)
            .collect::<Result<Vec<_>>>()?;
        let mut parameters = vec![Parameter::Text(&encoded)];
        for (index, (filter, operand)) in query.filters.iter().zip(&operands).enumerate() {
            sql.push_str(if index == 0 { " WHERE " } else { " AND " });
            add_filter(&mut sql, filter, parameters.len() + 1);
            parameters.extend([Parameter::Text(&filter.field), Parameter::Text(operand)]);
        }
        write!(
            sql,
            " ORDER BY distance, id LIMIT ${}",
            parameters.len() + 1
        )
        .expect("writing SQL into a string cannot fail");
        parameters.push(Parameter::Integer(query.top_k.get().min(10_000) as i64));
        let rows = self.database.query(&sql, &parameters).await?.rows;
        let mut matches = Vec::new();
        for mut row in rows {
            let Some(Cell::Float(distance)) = row.remove("distance") else {
                return Err(VectorError::InvalidResponse);
            };
            let score = match meta.metric {
                Metric::Cosine => 1.0 - distance,
                Metric::Euclidean => 1.0 / (1.0 + distance),
                Metric::InnerProduct => -distance,
            };
            if score.is_finite() && query.min_score.is_none_or(|minimum| score >= minimum) {
                matches.push(Match {
                    record: record(row)?,
                    score,
                });
            }
        }
        Ok(matches)
    }

    async fn fetch(&self, name: &str, ids: &[String]) -> Result<Vec<Record>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let table = self.table(name)?;
        self.collection(name).await?;
        let ids = serde_json::to_value(ids).map_err(|_| VectorError::InvalidInput)?;
        self.database
            .query(
                &format!(
                    "SELECT id, embedding::text, metadata, content FROM {table}
            WHERE id IN (SELECT jsonb_array_elements_text($1)) ORDER BY id"
                ),
                &[Parameter::Json(&ids)],
            )
            .await?
            .rows
            .into_iter()
            .map(record)
            .collect()
    }

    async fn delete(&self, name: &str, ids: &[String]) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let table = self.table(name)?;
        self.collection(name).await?;
        let ids = serde_json::to_value(ids).map_err(|_| VectorError::InvalidInput)?;
        self.database
            .query(
                &format!("DELETE FROM {table} WHERE id IN (SELECT jsonb_array_elements_text($1))"),
                &[Parameter::Json(&ids)],
            )
            .await?;
        Ok(())
    }
}

fn identifier(value: &str) -> Result<Identifier> {
    if value.len() > 63 {
        return Err(VectorError::InvalidInput);
    }
    Identifier::new(value).map_err(|_| VectorError::InvalidInput)
}

fn metric_names(metric: Metric) -> (&'static str, &'static str) {
    match metric {
        Metric::Cosine => ("cosine", "vector_cosine_ops"),
        Metric::Euclidean => ("euclidean", "vector_l2_ops"),
        Metric::InnerProduct => ("inner_product", "vector_ip_ops"),
    }
}

fn embedding(vector: &Embedding) -> Result<String> {
    serde_json::to_string(vector).map_err(|_| VectorError::InvalidEmbedding)
}

fn text(row: &mut Row, field: &str) -> Result<String> {
    match row.remove(field) {
        Some(Cell::Text(value)) => Ok(value),
        _ => Err(VectorError::InvalidResponse),
    }
}

fn record(mut row: Row) -> Result<Record> {
    let embedding = serde_json::from_str(&text(&mut row, "embedding")?)
        .map_err(|_| VectorError::InvalidResponse)?;
    let metadata = match row.remove("metadata") {
        Some(Cell::Json(Value::Object(value))) => value,
        Some(Cell::Null) => serde_json::Map::new(),
        _ => return Err(VectorError::InvalidResponse),
    };
    let content = match row.remove("content") {
        Some(Cell::Text(value)) => Some(value),
        Some(Cell::Null) => None,
        _ => return Err(VectorError::InvalidResponse),
    };
    Ok(Record {
        id: text(&mut row, "id")?,
        embedding,
        metadata,
        content,
    })
}

fn operand(filter: &Filter) -> Result<String> {
    Ok(match &filter.condition {
        Condition::Eq(value) | Condition::Ne(value) => match value {
            Scalar::Boolean(value) => value.to_string(),
            Scalar::Number(value) => value.to_string(),
            Scalar::Text(value) => value.clone(),
        },
        Condition::Gt(value)
        | Condition::Gte(value)
        | Condition::Lt(value)
        | Condition::Lte(value) => value.to_string(),
        Condition::In(value) => {
            serde_json::to_string(value).map_err(|_| VectorError::InvalidInput)?
        }
    })
}

fn add_filter(sql: &mut String, filter: &Filter, field: usize) {
    let value = field + 1;
    match &filter.condition {
        Condition::Eq(_) => write!(sql, "metadata->>${field}::text = ${value}::text"),
        Condition::Ne(_) => write!(sql, "metadata->>${field}::text <> ${value}::text"),
        Condition::In(_) => write!(sql, "metadata->>${field}::text IN (SELECT jsonb_array_elements_text(${value}::jsonb))"),
        other => {
            let operator = match other {
                Condition::Gt(_) => ">", Condition::Gte(_) => ">=", Condition::Lt(_) => "<", Condition::Lte(_) => "<=", _ => unreachable!("handled metadata equality above"),
            };
            write!(sql, "CASE WHEN jsonb_typeof(metadata->${field}::text)='number'
                THEN (metadata->>${field}::text)::numeric {operator} ${value}::text::numeric ELSE false END")
        }
    }.expect("writing SQL into a string cannot fail");
}
