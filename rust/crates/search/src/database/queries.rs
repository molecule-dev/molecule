use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
    time::Instant,
};

use molecule_api::{
    database::{Cell, Parameter, Row, Transaction},
    middleware::validation::trim_coercion_whitespace,
    search::{
        FacetCount, FieldType, SearchError, SearchHit, SearchQuery, SearchResult, SuggestOptions,
        Suggestion,
    },
};
use regex::Regex;
use serde_json::{Map, Value};
use uuid::Uuid;

use super::{Backend, DatabaseSearchBinding, SearchFailure, Tables, parse_document, words};

static SQLITE_WORD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{M}\p{Co}]*").expect("valid Unicode word pattern")
});
const MAX_SAFE_OFFSET: u64 = (1 << 53) - 1;

#[derive(Clone)]
enum Binding {
    Text(String),
    Integer(i64),
    Json(Value),
}

#[derive(Clone, Default)]
struct Bindings(Vec<Binding>);

impl Bindings {
    fn add(&mut self, value: Binding) -> String {
        self.0.push(value);
        format!("${}", self.0.len())
    }

    fn text(&mut self, value: impl Into<String>) -> String {
        self.add(Binding::Text(value.into()))
    }

    fn integer(&mut self, value: impl Into<i64>) -> String {
        self.add(Binding::Integer(value.into()))
    }

    fn json(&mut self, value: Value) -> String {
        self.add(Binding::Json(value))
    }

    fn parameters(&self) -> Vec<Parameter<'_>> {
        self.0
            .iter()
            .map(|value| match value {
                Binding::Text(value) => Parameter::Text(value),
                Binding::Integer(value) => Parameter::Integer(*value),
                Binding::Json(value) => Parameter::Json(value),
            })
            .collect()
    }
}

#[derive(Clone)]
struct MatchSql {
    from: String,
    predicate: Vec<String>,
    bindings: Bindings,
    rank: String,
    pg_match: Option<(String, String)>,
    sqlite_match: bool,
}

impl MatchSql {
    fn new(tables: &Tables, backend: &Backend, text: &str) -> Self {
        let mut result = Self {
            from: format!("FROM \"{}\" AS d", tables.docs),
            predicate: Vec::new(),
            bindings: Bindings::default(),
            rank: "0".into(),
            pg_match: None,
            sqlite_match: false,
        };
        if trim_coercion_whitespace(text).is_empty() {
            return result;
        }
        let terms: Vec<_> = match backend {
            Backend::Sqlite => SQLITE_WORD
                .find_iter(text)
                .map(|word| word.as_str())
                .collect(),
            Backend::Postgres(_) => words(text).into_iter().collect(),
        };
        if terms.is_empty() && matches!(backend, Backend::Postgres(_)) {
            result.predicate.push("1=0".into());
            return result;
        }
        match backend {
            Backend::Sqlite => {
                let terms = if terms.is_empty() {
                    "\"\"".into()
                } else {
                    terms
                        .into_iter()
                        .map(|word| format!("\"{word}\"*"))
                        .collect::<Vec<_>>()
                        .join(" ")
                };
                let slot = result.bindings.text(terms);
                result.from.push_str(&format!(
                    " JOIN {} ON {}.rowid=d.rowid",
                    tables.fts, tables.fts
                ));
                result
                    .predicate
                    .push(format!("{} MATCH {slot}", tables.fts));
                result.rank = format!("-{}.rank", tables.fts);
                result.sqlite_match = true;
            }
            Backend::Postgres(options) => {
                let terms = terms
                    .into_iter()
                    .map(|word| format!("'{word}':*"))
                    .collect::<Vec<_>>()
                    .join(" & ");
                let config = result.bindings.text(&options.language);
                let query = result.bindings.text(terms);
                let built = format!("to_tsquery({config}::regconfig,{query})");
                result.predicate.push(format!("d.search_vector @@ {built}"));
                result.rank = format!("ts_rank(d.search_vector,{built})");
                result.pg_match = Some((config, query));
            }
        }
        result
    }

    fn add_filters(&mut self, backend: &Backend, query: &SearchQuery) -> Result<(), SearchFailure> {
        for (field, value) in &query.filters {
            let value = serde_json::to_value(value).map_err(|_| SearchError::InvalidInput)?;
            match backend {
                Backend::Sqlite => {
                    let path = self.bindings.text(path(field)?);
                    let numeric = value.is_number();
                    let value = self.bindings.text(value.to_string());
                    let comparison = if numeric {
                        format!(
                            "(json_type(d.document,{path}) IN ('integer','real') AND json_extract(d.document,{path})=json_extract({value},'$'))"
                        )
                    } else {
                        format!("(d.document -> {path}) = {value}")
                    };
                    self.predicate.push(comparison);
                }
                Backend::Postgres(_) => {
                    let text = match value {
                        Value::String(text) => text,
                        Value::Bool(value) => value.to_string(),
                        Value::Number(value) => value
                            .as_f64()
                            .map(|value| ryu_js::Buffer::new().format_finite(value).to_owned())
                            .ok_or(SearchError::InvalidInput)?,
                        Value::Null => {
                            self.predicate.push("1=0".into());
                            continue;
                        }
                        value => {
                            let value = self
                                .bindings
                                .json(Value::Object(Map::from_iter([(field.clone(), value)])));
                            self.predicate.push(format!("d.document @> {value}"));
                            continue;
                        }
                    };
                    let field = self.bindings.text(field);
                    let value = self.bindings.text(text);
                    self.predicate
                        .push(format!("d.document ->> {field}::text = {value}"));
                }
            }
        }
        Ok(())
    }

    fn filtered_from(&self) -> String {
        if self.predicate.is_empty() {
            return self.from.clone();
        }
        format!("{} WHERE {}", self.from, self.predicate.join(" AND "))
    }
}

impl DatabaseSearchBinding<'_> {
    pub(super) async fn search_page(
        &self,
        tables: Tables,
        query: &SearchQuery,
    ) -> Result<SearchResult, SearchFailure> {
        let sqlite = matches!(self.backend, Backend::Sqlite);
        if !sqlite
            && (query.text.len() > 4096
                || query.filters.len() > 64
                || query.facets.len() > 32
                || query.sort.len() > 16)
        {
            return Err(SearchError::InvalidInput.into());
        }
        let began = Instant::now();
        let page = query.page;
        let per_page = if sqlite {
            query.per_page
        } else {
            query.per_page.min(1000)
        };
        let offset = u64::from(page.get() - 1) * u64::from(per_page);
        if offset > MAX_SAFE_OFFSET {
            return Err(SearchError::InvalidInput.into());
        }
        let offset = i64::try_from(offset).map_err(|_| SearchError::InvalidInput)?;
        let backend = self.backend.clone();
        let types = self.field_types(&tables).await?;
        let mut where_sql = MatchSql::new(&tables, &backend, &query.text);
        where_sql.add_filters(&backend, query)?;
        let from = where_sql.filtered_from();
        let mut data = where_sql.bindings.clone();
        let marker = Uuid::new_v4().simple().to_string();
        let snippet = if query.highlight {
            if where_sql.sqlite_match {
                let start = data.text(format!("{marker}["));
                let end = data.text(format!("{marker}]"));
                format!(
                    ", snippet({},0,{start},{end},' ... ',24) AS snippet",
                    tables.fts
                )
            } else if let Some((config, search)) = &where_sql.pg_match {
                let settings = data.text(format!(
                    "StartSel={marker}[, StopSel={marker}], MaxWords=24"
                ));
                format!(
                    ", ts_headline({config}::regconfig,d.content,to_tsquery({config}::regconfig,{search}),{settings}) AS snippet"
                )
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        let mut ordering = Vec::new();
        for order in &query.sort {
            let field = sort_field(&mut data, &backend, &order.field, types.get(&order.field))?;
            ordering.push(format!("{field} {}", order.direction.as_str()));
        }
        if ordering.is_empty() {
            ordering.push("score DESC".into());
        }
        ordering.push("d.id ASC".into());
        let limit = data.integer(per_page);
        let offset = data.integer(offset);
        let sql = format!(
            "SELECT d.id,d.document,{} AS score{snippet} {from} ORDER BY {} LIMIT {limit} OFFSET {offset}",
            where_sql.rank,
            ordering.join(", ")
        );
        let facets = query.facets.iter().cloned().collect::<BTreeSet<_>>();
        let outcome = self
            .in_transaction(|transaction| {
                Box::pin(async move {
                    if matches!(backend, Backend::Postgres(_)) {
                        transaction
                            .query(
                                "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
                                &[],
                            )
                            .await?;
                    }
                    let rows = transaction.query(&sql, &data.parameters()).await?.rows;
                    let hits = rows
                        .into_iter()
                        .map(|mut row| {
                            let id = text(&mut row, "id")?;
                            let score = score(&mut row)?;
                            let highlights = match row.remove("snippet") {
                                Some(Cell::Text(snippet)) => BTreeMap::from([(
                                    "_content".into(),
                                    vec![escape(&snippet, &marker)],
                                )]),
                                _ => BTreeMap::new(),
                            };
                            Ok(SearchHit {
                                id,
                                score,
                                document: parse_document(row)?,
                                highlights,
                            })
                        })
                        .collect::<Result<_, SearchFailure>>()?;
                    let total = transaction
                        .query(
                            &format!("SELECT count(*) AS total {from}"),
                            &where_sql.bindings.parameters(),
                        )
                        .await?
                        .rows
                        .into_iter()
                        .next()
                        .map(|mut row| count(&mut row, "total"))
                        .transpose()?
                        .unwrap_or(0);
                    let facets = if facets.is_empty() {
                        None
                    } else {
                        Some(
                            facet_counts(transaction, &backend, &from, where_sql.bindings, facets)
                                .await?,
                        )
                    };
                    Ok::<_, SearchFailure>(SearchResult {
                        hits,
                        total,
                        page,
                        per_page,
                        facets,
                        processing_time_ms: u64::try_from(began.elapsed().as_millis())
                            .unwrap_or(u64::MAX),
                    })
                })
            })
            .await?;
        Ok(outcome)
    }

    pub(super) async fn suggestions(
        &self,
        tables: Tables,
        input: &str,
        options: &SuggestOptions,
    ) -> Result<Vec<Suggestion>, SearchFailure> {
        let fields = options.fields.as_deref();
        let sqlite = matches!(self.backend, Backend::Sqlite);
        if !sqlite && (input.len() > 4096 || fields.is_some_and(|value| value.len() > 32)) {
            return Err(SearchError::InvalidInput.into());
        }
        if options.limit == 0 {
            return Ok(Vec::new());
        }
        let matching = match &self.backend {
            Backend::Sqlite => !trim_coercion_whitespace(input).is_empty(),
            Backend::Postgres(_) => !words(input).is_empty(),
        };
        if !matching {
            return Ok(Vec::new());
        }
        let mut sql = MatchSql::new(&tables, &self.backend, input);
        let label = label(&mut sql.bindings, &self.backend, fields)?;
        sql.predicate.push(format!("({label}) IS NOT NULL"));
        let from = sql.filtered_from();
        let limit = sql.bindings.integer(if sqlite {
            options.limit
        } else {
            options.limit.min(1000)
        });
        let query = format!(
            "SELECT {label} AS text,{} AS score {from} ORDER BY score DESC,d.id ASC LIMIT {limit}",
            sql.rank
        );
        self.query(&query, &sql.bindings.parameters())
            .await?
            .rows
            .into_iter()
            .map(|mut row| {
                let text = text(&mut row, "text")?;
                let score = score(&mut row)?;
                Ok(Suggestion {
                    text,
                    score,
                    highlighted: None,
                })
            })
            .collect()
    }
}

fn sort_field(
    bindings: &mut Bindings,
    backend: &Backend,
    field: &str,
    kind: Option<&FieldType>,
) -> Result<String, SearchFailure> {
    match backend {
        Backend::Sqlite => {
            let slot = bindings.text(path(field)?);
            Ok(format!("json_extract(d.document,{slot})"))
        }
        Backend::Postgres(_) => {
            let slot = bindings.text(field);
            let cast = match kind {
                Some(FieldType::Number) => "::double precision",
                Some(FieldType::Date) => "::timestamptz",
                Some(FieldType::Boolean) => "::boolean",
                _ => "",
            };
            Ok(format!("(d.document ->> {slot}::text){cast}"))
        }
    }
}

fn label(
    bindings: &mut Bindings,
    backend: &Backend,
    fields: Option<&[String]>,
) -> Result<String, SearchFailure> {
    let label = match (backend, fields) {
        (Backend::Sqlite, Some(fields)) => {
            let fields = serde_json::to_string(fields).map_err(|_| SearchError::InvalidInput)?;
            let preferred = bindings.text(fields);
            format!("(SELECT field.value FROM json_each(d.document) AS field \
                JOIN json_each({preferred}) AS preferred ON preferred.value=field.key \
                WHERE field.type='text' ORDER BY preferred.key LIMIT 1)")
        }
        (Backend::Sqlite, None) => "(SELECT field.value FROM json_each(d.document) AS field WHERE field.type='text' AND field.key <> 'id' ORDER BY field.id LIMIT 1)".into(),
        (Backend::Postgres(_), Some(fields)) if !fields.is_empty() => {
            let mut ordered: Vec<_> = fields.iter().map(|field| {
                let slot = bindings.text(field);
                format!("CASE WHEN jsonb_typeof(d.document -> {slot}::text)='string' THEN d.document ->> {slot}::text END")
            }).collect();
            ordered.push("NULL".into());
            format!("coalesce({})", ordered.join(", "))
        }
        (Backend::Postgres(_), _) => "(SELECT field.value #>> '{}' FROM jsonb_each(d.document) AS field WHERE jsonb_typeof(field.value)='string' AND field.key <> 'id' ORDER BY field.key LIMIT 1)".into(),
    };
    Ok(label)
}

async fn facet_counts(
    transaction: &mut dyn Transaction,
    backend: &Backend,
    from: &str,
    bindings: Bindings,
    facets: BTreeSet<String>,
) -> Result<BTreeMap<String, Vec<FacetCount>>, SearchFailure> {
    let mut result = BTreeMap::new();
    for field in facets {
        let mut parameters = bindings.clone();
        let expression = match backend {
            Backend::Sqlite => {
                let slot = parameters.text(path(&field)?);
                format!("d.document -> {slot}")
            }
            Backend::Postgres(_) => {
                let slot = parameters.text(&field);
                format!("d.document ->> {slot}::text")
            }
        };
        let (bucket_value, excludes_null) = match backend {
            Backend::Sqlite => (
                "CASE json_type(bucket) WHEN 'text' THEN json_extract(bucket,'$') ELSE bucket END",
                "WHERE bucket IS NOT NULL AND bucket <> 'null'",
            ),
            Backend::Postgres(_) => ("bucket", ""),
        };
        let sql=format!("SELECT {bucket_value} AS value,count(*) AS count FROM (SELECT {expression} AS bucket {from}) AS facets
            {excludes_null} GROUP BY value ORDER BY count DESC,value ASC LIMIT 100");
        let buckets = transaction
            .query(&sql, &parameters.parameters())
            .await?
            .rows
            .into_iter()
            .filter(|row| !matches!(row.get("value"), Some(Cell::Null)))
            .map(|mut row| {
                let value = text(&mut row, "value")?;
                Ok(FacetCount {
                    value,
                    count: count(&mut row, "count")?,
                })
            })
            .collect::<Result<_, SearchFailure>>()?;
        result.insert(field, buckets);
    }
    Ok(result)
}

fn escape(input: &str, marker: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace(&format!("{marker}["), "<em>")
        .replace(&format!("{marker}]"), "</em>")
}

fn path(field: &str) -> Result<String, SearchFailure> {
    let field = serde_json::to_string(field).map_err(|_| SearchError::InvalidInput)?;
    Ok(format!("$.{field}"))
}

fn text(row: &mut Row, key: &str) -> Result<String, SearchFailure> {
    match row.remove(key) {
        Some(Cell::Text(text)) => Ok(text),
        _ => Err(SearchError::InvalidResponse.into()),
    }
}

fn score(row: &mut Row) -> Result<f64, SearchFailure> {
    match row.remove("score") {
        Some(Cell::Float(score)) if score.is_finite() => Ok(score),
        Some(Cell::Integer(score)) => Ok(score as f64),
        _ => Err(SearchError::InvalidResponse.into()),
    }
}

fn count(row: &mut Row, key: &str) -> Result<u64, SearchFailure> {
    match row.remove(key) {
        Some(Cell::Integer(count)) => {
            u64::try_from(count).map_err(|_| SearchError::InvalidResponse.into())
        }
        _ => Err(SearchError::InvalidResponse.into()),
    }
}
