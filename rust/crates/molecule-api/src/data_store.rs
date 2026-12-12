//! Provider-independent row access with validated names and bound values.

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt::{self, Write};
use std::num::NonZeroU32;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::database::{
    Cell, Database, DatabaseError, ErrorKind, Field, Parameter, QueryResult, Row, SqlDialect,
    Transaction,
};
use crate::i18n::{TranslateOptions, translate};

mod mysql;
mod sqlite;

/// A table or column name that is safe to quote in a store query.
#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Identifier(String);

impl Identifier {
    pub fn new(name: impl Into<String>) -> Result<Self, DatabaseError> {
        let name = name.into();
        let mut bytes = name.bytes();
        let valid_first = bytes
            .next()
            .is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_');
        if !valid_first
            || !bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
        }
        Ok(Self(name))
    }

    fn sql(&self, dialect: SqlDialect) -> QuotedIdentifier<'_> {
        QuotedIdentifier(self, dialect.identifier_quote())
    }
}

impl fmt::Display for Identifier {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.sql(SqlDialect::default()).fmt(formatter)
    }
}

struct QuotedIdentifier<'a>(&'a Identifier, char);

impl fmt::Display for QuotedIdentifier<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let Self(identifier, quote) = self;
        write!(formatter, "{quote}{}{quote}", identifier.0)
    }
}

impl SqlDialect {
    fn identifier_quote(self) -> char {
        match self {
            Self::Postgres | Self::Sqlite | Self::DuckDb => '"',
            Self::Mysql => '`',
        }
    }
}

/// A bound comparison for a database column.
#[derive(Clone, Copy)]
pub enum Comparison<'a> {
    Equal(Parameter<'a>),
    NotEqual(Parameter<'a>),
    LessThan(Parameter<'a>),
    GreaterThan(Parameter<'a>),
    AtLeast(Parameter<'a>),
    AtMost(Parameter<'a>),
    /// Case-insensitive raw SQL pattern with backslash escaping.
    Like(&'a str),
    /// Case-insensitive literal substring, including any wildcard characters.
    ILike(&'a str),
    Between(Parameter<'a>, Parameter<'a>),
    In(&'a [Parameter<'a>]),
    /// Exclude the supplied values. An empty exclusion matches every row, including NULL.
    NotIn(&'a [Parameter<'a>]),
    IsNull,
    IsNotNull,
}

/// One constraint in an AND-filtered store query.
pub struct Filter<'a> {
    pub column: Identifier,
    pub comparison: Comparison<'a>,
}

/// Column ordering for a bounded result set.
pub struct Order {
    pub column: Identifier,
    pub descending: bool,
}

/// Pagination with a nonzero row limit.
#[derive(Clone, Copy)]
pub struct Page {
    pub limit: NonZeroU32,
    pub offset: u32,
}

impl Page {
    /// Parse legacy decimal query parameters with safe bounds on limit and offset.
    pub fn from_query(
        limit: Option<&str>,
        offset: Option<&str>,
        default: NonZeroU32,
        maximum: NonZeroU32,
    ) -> Self {
        let limit = query_integer(limit)
            .filter(|limit| *limit != 0)
            .unwrap_or(i64::from(default.get()));
        Self {
            limit: NonZeroU32::new(limit.clamp(1, i64::from(maximum.get())) as u32)
                .expect("bounded page size is positive"),
            offset: query_integer(offset)
                .unwrap_or(0)
                .clamp(0, i64::from(u32::MAX)) as u32,
        }
    }
}

/// Read the leading signed decimal integer used by legacy resource query parameters.
pub fn query_integer(value: Option<&str>) -> Option<i64> {
    let value = crate::middleware::validation::trim_coercion_whitespace(value?);
    let sign = usize::from(value.starts_with(['+', '-']));
    let length = value.as_bytes()[sign..]
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    if length == 0 {
        return None;
    }
    let end = sign + length;
    Some(value[..end].parse().unwrap_or(if value.starts_with('-') {
        i64::MIN
    } else {
        i64::MAX
    }))
}

impl Default for Page {
    fn default() -> Self {
        Self {
            limit: NonZeroU32::new(100).expect("fixed page size is nonzero"),
            offset: 0,
        }
    }
}

/// Portable data access over one application database.
/// SQL stays in the database layer and constructed clauses contain validated
/// identifiers only. Caller-supplied values always go through binding.
pub struct DataStore<'a> {
    access: Access<'a>,
    dialect: SqlDialect,
}

enum Access<'a> {
    Pool(Arc<dyn Database>),
    Transaction(tokio::sync::Mutex<&'a mut dyn Transaction>),
}

impl DataStore<'static> {
    pub fn new(database: Arc<dyn Database>) -> Self {
        Self {
            dialect: database.sql_dialect(),
            access: Access::Pool(database),
        }
    }
}

impl<'a> DataStore<'a> {
    /// Keep a series of resource operations on the caller's existing transaction.
    pub fn in_transaction(transaction: &'a mut dyn Transaction) -> Self {
        Self {
            dialect: transaction.sql_dialect(),
            access: Access::Transaction(tokio::sync::Mutex::new(transaction)),
        }
    }

    pub async fn find_one(
        &self,
        table: &Identifier,
        filters: &[Filter<'_>],
    ) -> Result<Option<Row>, DatabaseError> {
        let page = Page {
            limit: NonZeroU32::MIN,
            offset: 0,
        };
        let rows = self.find_many(table, filters, &[], page).await?;
        Ok(rows.into_iter().next())
    }

    pub async fn find_by_id(
        &self,
        table: &Identifier,
        id: Parameter<'_>,
    ) -> Result<Option<Row>, DatabaseError> {
        self.find_one(
            table,
            &[Filter {
                column: Identifier("id".to_owned()),
                comparison: Comparison::Equal(id),
            }],
        )
        .await
    }

    async fn is_postgres_uuid_id(&self, table: &Identifier) -> Result<bool, DatabaseError> {
        if self.dialect != SqlDialect::Postgres {
            return Ok(false);
        }
        let qualified = table.sql(self.dialect);
        let query = Query::new(
            self.dialect,
            format!(
                "SELECT target.id FROM (SELECT 1) AS one LEFT JOIN {qualified} AS target ON FALSE"
            ),
        );
        Ok(query
            .execute(&self.access)
            .await?
            .fields
            .first()
            .is_some_and(Field::is_postgres_uuid))
    }

    /// Read a UUID identifier stored either as PostgreSQL UUID or as portable text.
    /// Bind the column's actual type so the database can use its primary-key index.
    pub async fn find_by_uuid_id(
        &self,
        table: &Identifier,
        id: Uuid,
    ) -> Result<Option<Row>, DatabaseError> {
        if self.is_postgres_uuid_id(table).await? {
            return self.find_by_id(table, Parameter::Uuid(id)).await;
        }
        let mut text = [0; uuid::fmt::Hyphenated::LENGTH];
        self.find_by_id(
            table,
            Parameter::Text(id.hyphenated().encode_lower(&mut text)),
        )
        .await
    }

    pub async fn find_many(
        &self,
        table: &Identifier,
        filters: &[Filter<'_>],
        order: &[Order],
        page: Page,
    ) -> Result<Vec<Row>, DatabaseError> {
        self.project_page(table, &[], filters, order, page).await
    }

    /// Fetch a bounded page of validated columns. An empty projection selects all columns.
    pub async fn project_page(
        &self,
        table: &Identifier,
        columns: &[Identifier],
        filters: &[Filter<'_>],
        order: &[Order],
        page: Page,
    ) -> Result<Vec<Row>, DatabaseError> {
        Ok(self
            .project_page_with_fields(table, columns, filters, order, page)
            .await?
            .rows)
    }

    /// Fetch a bounded page and its field metadata in database projection order.
    pub async fn project_page_with_fields(
        &self,
        table: &Identifier,
        columns: &[Identifier],
        filters: &[Filter<'_>],
        order: &[Order],
        page: Page,
    ) -> Result<QueryResult, DatabaseError> {
        let mut query = if columns.is_empty() {
            select(self.dialect, table, filters, order)
        } else {
            let table = table.sql(self.dialect);
            let mut query = Query::new(self.dialect, "SELECT ".to_owned());
            query.columns(columns.iter());
            write!(query.sql, " FROM {table}").expect("writing SQL into a String succeeds");
            query.filters(filters);
            query.order(order);
            query
        };
        query.sql.push_str(" LIMIT ");
        query.bind(Parameter::Integer(i64::from(page.limit.get())));
        query.sql.push_str(" OFFSET ");
        query.bind(Parameter::Integer(i64::from(page.offset)));
        self.result(table, query).await
    }

    /// Fetch a page and its total in one database snapshot, including an empty page.
    /// The column names `_molecule_total` and `_molecule_present` are reserved here.
    pub async fn find_many_with_count(
        &self,
        table: &Identifier,
        filters: &[Filter<'_>],
        order: &[Order],
        page: Page,
    ) -> Result<(Vec<Row>, u64), DatabaseError> {
        let mut query = Query::new(
            self.dialect,
            format!(
                "WITH matching_rows AS (SELECT * FROM {}",
                table.sql(self.dialect)
            ),
        );
        query.filters(filters);
        query.sql.push_str(
            ") SELECT page_rows.*, totals._molecule_total              FROM (SELECT COUNT(*) AS _molecule_total FROM matching_rows) AS totals              LEFT JOIN (SELECT matching_rows.*, 1 AS _molecule_present FROM matching_rows",
        );
        query.order(order);
        query.sql.push_str(" LIMIT ");
        query.bind(Parameter::Integer(i64::from(page.limit.get())));
        query.sql.push_str(" OFFSET ");
        query.bind(Parameter::Integer(i64::from(page.offset)));
        query.sql.push_str(") AS page_rows ON TRUE");
        query.order(order);

        let mut rows = self.rows(table, query).await?;
        let decode = || DatabaseError::new(ErrorKind::Decode, None, None);
        let total = match rows.first().and_then(|row| row.get("_molecule_total")) {
            Some(Cell::Integer(total)) => u64::try_from(*total).map_err(|_| decode())?,
            _ => return Err(decode()),
        };
        rows.retain_mut(|row| {
            row.remove("_molecule_total");
            !matches!(row.remove("_molecule_present"), Some(Cell::Null) | None)
        });
        Ok((rows, total))
    }

    /// Return the complete ordered result when the resource contract exposes an unpaged list.
    pub async fn find_all(
        &self,
        table: &Identifier,
        filters: &[Filter<'_>],
        order: &[Order],
    ) -> Result<Vec<Row>, DatabaseError> {
        self.rows(table, select(self.dialect, table, filters, order))
            .await
    }

    /// Fetch rows with optional column projection, ordering, limit, and offset.
    ///
    /// Unlike `find_many` and `project_page`, `limit` is optional so callers can express
    /// `SELECT col1, col2 FROM t ORDER BY ...` without forcing a `LIMIT` clause.
    pub async fn find_with_options(
        &self,
        table: &Identifier,
        columns: Option<&[Identifier]>,
        filters: &[Filter<'_>],
        order: &[Order],
        limit: Option<NonZeroU32>,
        offset: Option<u32>,
    ) -> Result<Vec<Row>, DatabaseError> {
        self.find_with_u32_options(
            table,
            columns,
            filters,
            order,
            limit.map(NonZeroU32::get),
            offset,
        )
        .await
    }

    async fn find_with_u32_options(
        &self,
        table: &Identifier,
        columns: Option<&[Identifier]>,
        filters: &[Filter<'_>],
        order: &[Order],
        limit: Option<u32>,
        offset: Option<u32>,
    ) -> Result<Vec<Row>, DatabaseError> {
        let mut query = match columns {
            Some(cols) if !cols.is_empty() => {
                let mut q = Query::new(self.dialect, "SELECT ".to_owned());
                q.columns(cols.iter());
                write!(q.sql, " FROM {}", table.sql(self.dialect))
                    .expect("writing SQL into a string cannot fail");
                q
            }
            Some(_) => return Err(invalid_parameters()),
            None => Query::new(
                self.dialect,
                format!("SELECT * FROM {}", table.sql(self.dialect)),
            ),
        };
        query.filters(filters);
        query.order(order);
        if let Some(limit) = limit {
            query.sql.push_str(" LIMIT ");
            query.bind(Parameter::Integer(i64::from(limit)));
        }
        if let Some(offset) = offset
            && (offset > 0 || limit.is_some())
        {
            if limit.is_none() && self.dialect == SqlDialect::Mysql {
                query.sql.push_str(" LIMIT 18446744073709551615");
            }
            query.sql.push_str(" OFFSET ");
            query.bind(Parameter::Integer(i64::from(offset)));
        }
        self.rows(table, query).await
    }

    /// Fetch only the requested columns, for example when projecting a public user profile.
    pub async fn project(
        &self,
        table: &Identifier,
        columns: &[Identifier],
        filters: &[Filter<'_>],
    ) -> Result<Vec<Row>, DatabaseError> {
        if columns.is_empty() {
            return Err(invalid_parameters());
        }
        let mut query = Query::new(self.dialect, "SELECT ".to_owned());
        query.columns(columns.iter());
        write!(query.sql, " FROM {}", table.sql(self.dialect))
            .expect("writing SQL into a string cannot fail");
        query.filters(filters);
        self.rows(table, query).await
    }

    pub async fn count(
        &self,
        table: &Identifier,
        filters: &[Filter<'_>],
    ) -> Result<u64, DatabaseError> {
        let table = table.sql(self.dialect);
        let quote = self.dialect.identifier_quote();
        let mut query = Query::new(
            self.dialect,
            format!("SELECT COUNT(*) AS {quote}count{quote} FROM {table}"),
        );
        query.filters(filters);
        let result = query.execute(&self.access).await?;
        let Some(Cell::Integer(count)) = result.rows.first().and_then(|row| row.get("count"))
        else {
            return Err(DatabaseError::new(ErrorKind::Decode, None, None));
        };
        u64::try_from(*count).map_err(|_| DatabaseError::new(ErrorKind::Decode, None, None))
    }

    /// Count matching rows grouped by a non-null text column.
    pub async fn count_by(
        &self,
        table: &Identifier,
        column: &Identifier,
        filters: &[Filter<'_>],
    ) -> Result<BTreeMap<String, u64>, DatabaseError> {
        let table = table.sql(self.dialect);
        let column = column.sql(self.dialect);
        let quote = self.dialect.identifier_quote();
        let value = match self.dialect {
            SqlDialect::Mysql => {
                format!("CAST({column} AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_0900_ai_ci")
            }
            _ => column.to_string(),
        };
        let mut query = Query::new(
            self.dialect,
            format!(
                "SELECT {value} AS {quote}group_value{quote}, COUNT(*) AS {quote}count{quote} FROM {table}"
            ),
        );
        query.filters(filters);
        write!(query.sql, " GROUP BY {column}").expect("writing SQL into a string cannot fail");
        query
            .execute(&self.access)
            .await?
            .rows
            .into_iter()
            .map(|mut row| {
                let invalid = || DatabaseError::new(ErrorKind::Decode, None, None);
                let (Some(Cell::Text(value)), Some(Cell::Integer(count))) =
                    (row.remove("group_value"), row.remove("count"))
                else {
                    return Err(invalid());
                };
                Ok((value, u64::try_from(count).map_err(|_| invalid())?))
            })
            .collect()
    }

    /// Insert a record. If a conflict key was provided, an existing row yields `None`.
    pub async fn create(
        &self,
        table: &Identifier,
        fields: &[(Identifier, Parameter<'_>)],
        conflict: &[Identifier],
    ) -> Result<Option<Row>, DatabaseError> {
        if fields.is_empty() && !conflict.is_empty() {
            return Err(invalid_parameters());
        }
        if self.dialect == SqlDialect::Mysql {
            let rows = self
                .mysql_write(table, mysql::Write::Insert { fields, conflict })
                .await?;
            return Ok(rows.into_iter().next());
        }
        let mut query = insert(self.dialect, table, fields);
        if !conflict.is_empty() {
            query.sql.push_str(" ON CONFLICT (");
            query.columns(conflict.iter());
            query.sql.push_str(") DO NOTHING");
        }
        query.sql.push_str(" RETURNING *");
        Ok(self.rows(table, query).await?.into_iter().next())
    }

    /// Update one row. An empty field set performs a read without a write.
    pub async fn update_by_id(
        &self,
        table: &Identifier,
        id: Parameter<'_>,
        fields: &[(Identifier, Parameter<'_>)],
    ) -> Result<Option<Row>, DatabaseError> {
        let filters = [Filter {
            column: Identifier("id".to_owned()),
            comparison: Comparison::Equal(id),
        }];
        if fields.is_empty() {
            return self.find_one(table, &filters).await;
        }
        Ok(self
            .update_where(table, &filters, fields)
            .await?
            .into_iter()
            .next())
    }

    /// Update matching rows. Callers must supply at least one predicate and one field.
    pub async fn update_where(
        &self,
        table: &Identifier,
        filters: &[Filter<'_>],
        fields: &[(Identifier, Parameter<'_>)],
    ) -> Result<Vec<Row>, DatabaseError> {
        if self.dialect == SqlDialect::Mysql {
            return self
                .mysql_write(table, mysql::Write::Update { filters, fields })
                .await;
        }
        let mut query = update(self.dialect, table, filters, fields)?;
        query.sql.push_str(" RETURNING *");
        self.rows(table, query).await
    }

    /// Update matching rows without fetching their contents into memory.
    pub async fn update_count(
        &self,
        table: &Identifier,
        filters: &[Filter<'_>],
        fields: &[(Identifier, Parameter<'_>)],
    ) -> Result<u64, DatabaseError> {
        if self.dialect == SqlDialect::Mysql {
            let coerced = mysql::coerce_update_fields(&self.access, table, fields).await?;
            return update(self.dialect, table, filters, &coerced)?
                .execute(&self.access)
                .await?
                .row_count
                .ok_or_else(|| DatabaseError::new(ErrorKind::Decode, None, None));
        }
        update(self.dialect, table, filters, fields)?
            .execute(&self.access)
            .await?
            .row_count
            .ok_or_else(|| DatabaseError::new(ErrorKind::Decode, None, None))
    }

    /// Remove one row and return its previous values.
    pub async fn delete_by_id(
        &self,
        table: &Identifier,
        id: Parameter<'_>,
    ) -> Result<Option<Row>, DatabaseError> {
        let filters = [Filter {
            column: Identifier("id".to_owned()),
            comparison: Comparison::Equal(id),
        }];
        Ok(self.delete_where(table, &filters).await?.into_iter().next())
    }

    /// Delete only rows covered by application-provided predicates.
    pub async fn delete_where(
        &self,
        table: &Identifier,
        filters: &[Filter<'_>],
    ) -> Result<Vec<Row>, DatabaseError> {
        if self.dialect == SqlDialect::Mysql {
            return self
                .mysql_write(table, mysql::Write::Delete { filters })
                .await;
        }
        let mut query = delete(self.dialect, table, filters)?;
        query.sql.push_str(" RETURNING *");
        self.rows(table, query).await
    }

    /// Delete scoped rows without materializing the removed records.
    pub async fn delete_count(
        &self,
        table: &Identifier,
        filters: &[Filter<'_>],
    ) -> Result<u64, DatabaseError> {
        delete(self.dialect, table, filters)?
            .execute(&self.access)
            .await?
            .row_count
            .ok_or_else(|| DatabaseError::new(ErrorKind::Decode, None, None))
    }

    async fn rows(&self, table: &Identifier, query: Query<'_>) -> Result<Vec<Row>, DatabaseError> {
        Ok(self.result(table, query).await?.rows)
    }

    async fn result(
        &self,
        table: &Identifier,
        query: Query<'_>,
    ) -> Result<QueryResult, DatabaseError> {
        if self.dialect == SqlDialect::Sqlite {
            return sqlite::query_result(&self.access, table, query).await;
        }
        let mut result = query.execute(&self.access).await?;
        if self.dialect == SqlDialect::Mysql {
            mysql::normalize_text_columns(&self.access, table, &mut result.rows).await?;
        }
        Ok(result)
    }
}

fn insert<'a>(
    dialect: SqlDialect,
    table: &Identifier,
    fields: &[(Identifier, Parameter<'a>)],
) -> Query<'a> {
    let table = table.sql(dialect);
    let mut query = Query::new(dialect, format!("INSERT INTO {table}"));
    if fields.is_empty() {
        query.sql.push_str(match dialect {
            SqlDialect::Mysql => " () VALUES ()",
            _ => " DEFAULT VALUES",
        });
        return query;
    }
    query.sql.push_str(" (");
    query.columns(fields.iter().map(|(key, _)| key));
    query.sql.push_str(") VALUES (");
    for (index, (_, value)) in fields.iter().enumerate() {
        if index > 0 {
            query.sql.push_str(", ");
        }
        query.bind(*value);
    }
    query.sql.push(')');
    query
}

fn delete<'a>(
    dialect: SqlDialect,
    table: &Identifier,
    filters: &[Filter<'a>],
) -> Result<Query<'a>, DatabaseError> {
    if filters.is_empty() {
        return Err(invalid_parameters());
    }
    let table = table.sql(dialect);
    let mut query = Query::new(dialect, format!("DELETE FROM {table}"));
    query.filters(filters);
    Ok(query)
}

fn update<'a>(
    dialect: SqlDialect,
    table: &Identifier,
    filters: &[Filter<'a>],
    fields: &[(Identifier, Parameter<'a>)],
) -> Result<Query<'a>, DatabaseError> {
    if fields.is_empty() || filters.is_empty() {
        return Err(invalid_parameters());
    }
    let table = table.sql(dialect);
    let mut query = Query::new(dialect, format!("UPDATE {table} SET "));
    for (index, (column, value)) in fields.iter().enumerate() {
        if index > 0 {
            query.sql.push_str(", ");
        }
        write!(query.sql, "{} = ", column.sql(dialect))
            .expect("writing SQL into a string cannot fail");
        query.bind(*value);
    }
    query.filters(filters);
    Ok(query)
}

struct Query<'a> {
    dialect: SqlDialect,
    sql: String,
    values: Vec<Parameter<'a>>,
}

impl<'a> Query<'a> {
    fn new(dialect: SqlDialect, sql: String) -> Self {
        Self {
            dialect,
            sql,
            values: Vec::new(),
        }
    }

    fn columns<'b>(&mut self, columns: impl IntoIterator<Item = &'b Identifier>) {
        for (index, column) in columns.into_iter().enumerate() {
            if index > 0 {
                self.sql.push_str(", ");
            }
            write!(self.sql, "{}", column.sql(self.dialect))
                .expect("writing SQL into a string cannot fail");
        }
    }

    fn bind(&mut self, value: Parameter<'a>) {
        if matches!(value, Parameter::Null(_)) {
            self.sql.push_str("NULL");
            return;
        }
        self.values.push(value);
        write!(self.sql, "${}", self.values.len()).expect("writing SQL into a string cannot fail");
    }

    fn filters(&mut self, filters: &[Filter<'a>]) {
        for (index, filter) in filters.iter().enumerate() {
            let column = filter.column.sql(self.dialect);
            self.sql
                .push_str(if index == 0 { " WHERE " } else { " AND " });
            match filter.comparison {
                Comparison::In([]) => {
                    self.sql.push_str("1 = 0");
                    continue;
                }
                Comparison::NotIn([]) => {
                    self.sql.push_str("1 = 1");
                    continue;
                }
                Comparison::Like(_) | Comparison::ILike(_) => {
                    write!(self.sql, "LOWER({column}) ")
                }
                _ => write!(self.sql, "{column} "),
            }
            .expect("writing SQL into a string cannot fail");
            let (operator, value) = match filter.comparison {
                Comparison::Equal(Parameter::Null(_)) | Comparison::IsNull => ("IS NULL", None),
                Comparison::NotEqual(Parameter::Null(_)) | Comparison::IsNotNull => {
                    ("IS NOT NULL", None)
                }
                Comparison::Equal(value) => ("= ", Some(value)),
                Comparison::NotEqual(value) => ("<> ", Some(value)),
                Comparison::LessThan(value) => ("< ", Some(value)),
                Comparison::GreaterThan(value) => ("> ", Some(value)),
                Comparison::AtLeast(value) => (">= ", Some(value)),
                Comparison::AtMost(value) => ("<= ", Some(value)),
                Comparison::Like(pattern) => {
                    self.sql.push_str("LIKE LOWER(");
                    self.bind(Parameter::Text(pattern));
                    self.sql.push_str(") ESCAPE ");
                    self.bind(Parameter::Text("\\"));
                    continue;
                }
                Comparison::ILike(needle) => {
                    // Escape the literal escape character before either wildcard.
                    self.sql
                        .push_str("LIKE CONCAT('%', REPLACE(REPLACE(REPLACE(LOWER(");
                    self.bind(Parameter::Text(needle));
                    self.sql
                        .push_str("), '!', '!!'), '%', '!%'), '_', '!_'), '%') ESCAPE '!'");
                    continue;
                }
                Comparison::Between(start, end) => {
                    self.sql.push_str("BETWEEN ");
                    self.bind(start);
                    self.sql.push_str(" AND ");
                    self.bind(end);
                    continue;
                }
                Comparison::In(values) | Comparison::NotIn(values) => {
                    if matches!(filter.comparison, Comparison::NotIn(_)) {
                        self.sql.push_str("NOT ");
                    }
                    self.sql.push_str("IN (");
                    for (index, value) in values.iter().enumerate() {
                        if index > 0 {
                            self.sql.push_str(", ");
                        }
                        self.bind(*value);
                    }
                    self.sql.push(')');
                    continue;
                }
            };
            self.sql.push_str(operator);
            if let Some(value) = value {
                self.bind(value);
            }
        }
    }

    fn order(&mut self, order: &[Order]) {
        for (index, order) in order.iter().enumerate() {
            self.sql
                .push_str(if index == 0 { " ORDER BY " } else { ", " });
            write!(
                self.sql,
                "{}{}",
                order.column.sql(self.dialect),
                if order.descending { " DESC" } else { " ASC" }
            )
            .expect("writing SQL into a string cannot fail");
        }
    }

    async fn execute(self, access: &Access<'_>) -> Result<QueryResult, DatabaseError> {
        match access {
            Access::Pool(database) => {
                crate::database::query_in_context(database.as_ref(), &self.sql, &self.values).await
            }
            Access::Transaction(transaction) => {
                transaction
                    .lock()
                    .await
                    .query(&self.sql, &self.values)
                    .await
            }
        }
    }
}

fn invalid_parameters() -> DatabaseError {
    DatabaseError::new(ErrorKind::InvalidParameters, None, None)
}

fn select<'a>(
    dialect: SqlDialect,
    table: &Identifier,
    filters: &[Filter<'a>],
    order: &[Order],
) -> Query<'a> {
    let table = table.sql(dialect);
    let mut query = Query::new(dialect, format!("SELECT * FROM {table}"));
    query.filters(filters);
    query.order(order);
    query
}

/// Application category for the swappable `DataStoreProvider` bond (`"datastore"`).
pub const DATASTORE: Category<dyn DataStoreProvider> = Category::new("datastore");

/// Comparison operators supported by the portable `DataStoreProvider` query contract.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum WhereOperator {
    #[serde(rename = "=")]
    Eq,
    #[serde(rename = "!=")]
    Ne,
    #[serde(rename = "<")]
    Lt,
    #[serde(rename = ">")]
    Gt,
    #[serde(rename = "<=")]
    Lte,
    #[serde(rename = ">=")]
    Gte,
    #[serde(rename = "in")]
    In,
    #[serde(rename = "not_in")]
    NotIn,
    #[serde(rename = "like")]
    Like,
    #[serde(rename = "ilike")]
    ILike,
    #[serde(rename = "is_null")]
    IsNull,
    #[serde(rename = "is_not_null")]
    IsNotNull,
}

/// Portable filter clause for `DataStoreProvider` queries.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct WhereCondition {
    pub field: String,
    pub operator: WhereOperator,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
}

/// Sort direction for `OrderBy`.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderDirection {
    #[default]
    Asc,
    Desc,
}

/// Portable column sort clause.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct OrderBy {
    pub field: String,
    pub direction: OrderDirection,
}

/// Unified options for `DataStoreProvider::find_many`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindManyOptions {
    #[serde(rename = "where", default, skip_serializing_if = "Option::is_none")]
    pub conditions: Option<Vec<WhereCondition>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_by: Option<Vec<OrderBy>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub select: Option<Vec<String>>,
}

/// Outcome of a `create`, `update`, or `delete` mutation on a `DataStoreProvider`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct MutationResult<T = Map<String, Value>> {
    pub data: Option<T>,
    pub affected: u64,
}

/// Swappable backend-agnostic record store contract (`@molecule/api-database` `DataStore`).
#[async_trait]
pub trait DataStoreProvider: Send + Sync {
    async fn find_by_id(
        &self,
        table: &str,
        id: &Value,
    ) -> Result<Option<Map<String, Value>>, DatabaseError>;

    async fn find_one(
        &self,
        table: &str,
        conditions: &[WhereCondition],
    ) -> Result<Option<Map<String, Value>>, DatabaseError>;

    async fn find_many(
        &self,
        table: &str,
        options: FindManyOptions,
    ) -> Result<Vec<Map<String, Value>>, DatabaseError>;

    async fn count(
        &self,
        table: &str,
        conditions: Option<&[WhereCondition]>,
    ) -> Result<u64, DatabaseError>;

    async fn create(
        &self,
        table: &str,
        data: &Map<String, Value>,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError>;

    async fn update_by_id(
        &self,
        table: &str,
        id: &Value,
        data: &Map<String, Value>,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError>;

    async fn update_many(
        &self,
        table: &str,
        conditions: &[WhereCondition],
        data: &Map<String, Value>,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError>;

    async fn delete_by_id(
        &self,
        table: &str,
        id: &Value,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError>;

    async fn delete_many(
        &self,
        table: &str,
        conditions: &[WhereCondition],
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError>;
}

/// Error returned when a required `DataStoreProvider` bond is missing.
#[derive(Debug)]
pub struct DataStoreNotConfigured {
    message: String,
    cause: MissingBond,
}

impl DataStoreNotConfigured {
    pub fn cause(&self) -> &MissingBond {
        &self.cause
    }
}

impl fmt::Display for DataStoreNotConfigured {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl Error for DataStoreNotConfigured {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        Some(&self.cause)
    }
}

/// Register the application's bonded `DataStoreProvider`.
pub fn set_store(
    registry: &Registry,
    store: Arc<dyn DataStoreProvider>,
) -> Result<(), AlreadyBonded> {
    registry.register(DATASTORE, store).map(|_| ())
}

/// Retrieve the application's bonded `DataStoreProvider` or return a localized error.
pub fn get_store(
    registry: &Registry,
) -> Result<Arc<dyn DataStoreProvider>, DataStoreNotConfigured> {
    registry.require(DATASTORE).map_err(|cause| {
        let message = translate(
            registry,
            "database.error.storeNotConfigured",
            None,
            TranslateOptions {
                default_value: Some("DataStore not configured. Call setStore() first."),
                ..TranslateOptions::default()
            },
        );
        DataStoreNotConfigured { message, cause }
    })
}

/// Return whether a `DataStoreProvider` is currently bonded.
pub fn has_store(registry: &Registry) -> bool {
    registry.is_bonded(DATASTORE)
}

/// Scoped accessor for `DataStoreProvider` bonds in one application registry.
pub struct DataStoreClient<'a>(&'a Registry);

impl<'a> DataStoreClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(DATASTORE);
        Self(registry)
    }

    pub fn set_store(&self, store: Arc<dyn DataStoreProvider>) -> Result<(), AlreadyBonded> {
        set_store(self.0, store)
    }

    pub fn get_store(&self) -> Result<Arc<dyn DataStoreProvider>, DataStoreNotConfigured> {
        get_store(self.0)
    }

    pub fn has_store(&self) -> bool {
        has_store(self.0)
    }
}

/// Safety cap applied when `FindManyOptions::limit` is omitted or exceeds the bound.
pub const MAX_DEFAULT_LIMIT: u32 = 10_000;

/// Default SQL `DataStoreProvider` backed by any bonded `Database`.
pub struct SqlDataStore {
    database: Arc<dyn Database>,
}

impl SqlDataStore {
    pub fn new(database: Arc<dyn Database>) -> Self {
        Self { database }
    }
}

async fn resolve_id_parameter<'a>(
    store: &DataStore<'_>,
    table: &Identifier,
    id: &'a Value,
) -> Result<Option<Parameter<'a>>, DatabaseError> {
    if store.dialect == SqlDialect::Postgres
        && let Value::String(text) = id
        && store.is_postgres_uuid_id(table).await?
    {
        return Ok(Uuid::parse_str(text).ok().map(Parameter::Uuid));
    }
    value_to_parameter(id).map(Some)
}

fn value_to_parameter(value: &Value) -> Result<Parameter<'_>, DatabaseError> {
    match value {
        Value::Null => Ok(Parameter::Null(crate::database::ParameterType::Text)),
        Value::Bool(flag) => Ok(Parameter::Boolean(*flag)),
        Value::Number(num) => {
            if let Some(int) = num.as_i64() {
                Ok(Parameter::Integer(int))
            } else if let Some(float) = num.as_f64() {
                Ok(Parameter::Float(float))
            } else {
                Err(invalid_parameters())
            }
        }
        Value::String(text) => Ok(Parameter::Text(text.as_str())),
        Value::Array(_) | Value::Object(_) => Ok(Parameter::Json(value)),
    }
}

fn row_to_json(row: Row) -> Map<String, Value> {
    row.into_iter()
        .map(|(column, cell)| {
            let value = match cell {
                Cell::Null => Value::Null,
                Cell::Boolean(flag) => Value::Bool(flag),
                Cell::Integer(int) => Value::Number(int.into()),
                Cell::Float(float) => {
                    serde_json::Number::from_f64(float).map_or(Value::Null, Value::Number)
                }
                Cell::Text(text) => Value::String(text),
                Cell::Bytes(bytes) => Value::String(hex::encode(bytes)),
                Cell::Json(json) => json,
            };
            (column, value)
        })
        .collect()
}

struct CompiledConditions<'a> {
    columns: Vec<Identifier>,
    operators: Vec<WhereOperator>,
    lists: Vec<Vec<Parameter<'a>>>,
    singles: Vec<Option<Parameter<'a>>>,
    texts: Vec<Option<&'a str>>,
}

impl<'a> CompiledConditions<'a> {
    fn compile(conditions: &'a [WhereCondition]) -> Result<Self, DatabaseError> {
        let mut columns = Vec::with_capacity(conditions.len());
        let mut operators = Vec::with_capacity(conditions.len());
        let mut lists = Vec::with_capacity(conditions.len());
        let mut singles = Vec::with_capacity(conditions.len());
        let mut texts = Vec::with_capacity(conditions.len());
        for condition in conditions {
            columns.push(Identifier::new(condition.field.as_str())?);
            operators.push(condition.operator);
            match condition.operator {
                WhereOperator::In | WhereOperator::NotIn => {
                    let items = condition
                        .value
                        .as_ref()
                        .and_then(Value::as_array)
                        .ok_or_else(invalid_parameters)?;
                    let mut params = Vec::with_capacity(items.len());
                    for item in items {
                        params.push(value_to_parameter(item)?);
                    }
                    lists.push(params);
                    singles.push(None);
                    texts.push(None);
                }
                WhereOperator::Like | WhereOperator::ILike => {
                    let pattern = condition
                        .value
                        .as_ref()
                        .and_then(Value::as_str)
                        .ok_or_else(invalid_parameters)?;
                    lists.push(Vec::new());
                    singles.push(None);
                    texts.push(Some(pattern));
                }
                WhereOperator::IsNull | WhereOperator::IsNotNull => {
                    lists.push(Vec::new());
                    singles.push(None);
                    texts.push(None);
                }
                _ => {
                    let value = condition.value.as_ref().ok_or_else(invalid_parameters)?;
                    lists.push(Vec::new());
                    singles.push(Some(value_to_parameter(value)?));
                    texts.push(None);
                }
            }
        }
        Ok(Self {
            columns,
            operators,
            lists,
            singles,
            texts,
        })
    }

    fn filters(&self) -> Vec<Filter<'_>> {
        self.columns
            .iter()
            .enumerate()
            .map(|(index, column)| {
                let comparison = match self.operators[index] {
                    WhereOperator::Eq => Comparison::Equal(self.singles[index].unwrap()),
                    WhereOperator::Ne => Comparison::NotEqual(self.singles[index].unwrap()),
                    WhereOperator::Lt => Comparison::LessThan(self.singles[index].unwrap()),
                    WhereOperator::Gt => Comparison::GreaterThan(self.singles[index].unwrap()),
                    WhereOperator::Lte => Comparison::AtMost(self.singles[index].unwrap()),
                    WhereOperator::Gte => Comparison::AtLeast(self.singles[index].unwrap()),
                    WhereOperator::In => Comparison::In(&self.lists[index]),
                    WhereOperator::NotIn => Comparison::NotIn(&self.lists[index]),
                    WhereOperator::Like => Comparison::Like(self.texts[index].unwrap()),
                    WhereOperator::ILike => Comparison::ILike(self.texts[index].unwrap()),
                    WhereOperator::IsNull => Comparison::IsNull,
                    WhereOperator::IsNotNull => Comparison::IsNotNull,
                };
                Filter {
                    column: column.clone(),
                    comparison,
                }
            })
            .collect()
    }
}

#[async_trait]
impl DataStoreProvider for SqlDataStore {
    async fn find_by_id(
        &self,
        table: &str,
        id: &Value,
    ) -> Result<Option<Map<String, Value>>, DatabaseError> {
        let store = DataStore::new(Arc::clone(&self.database));
        let table = Identifier::new(table)?;
        let Some(param) = resolve_id_parameter(&store, &table, id).await? else {
            return Ok(None);
        };
        Ok(store.find_by_id(&table, param).await?.map(row_to_json))
    }

    async fn find_one(
        &self,
        table: &str,
        conditions: &[WhereCondition],
    ) -> Result<Option<Map<String, Value>>, DatabaseError> {
        let store = DataStore::new(Arc::clone(&self.database));
        let table = Identifier::new(table)?;
        let compiled = CompiledConditions::compile(conditions)?;
        let filters = compiled.filters();
        Ok(store.find_one(&table, &filters).await?.map(row_to_json))
    }

    async fn find_many(
        &self,
        table: &str,
        options: FindManyOptions,
    ) -> Result<Vec<Map<String, Value>>, DatabaseError> {
        let store = DataStore::new(Arc::clone(&self.database));
        let table = Identifier::new(table)?;
        let conditions = options.conditions.unwrap_or_default();
        let compiled = CompiledConditions::compile(&conditions)?;
        let filters = compiled.filters();
        let order: Vec<Order> = options
            .order_by
            .unwrap_or_default()
            .into_iter()
            .map(|item| {
                Ok(Order {
                    column: Identifier::new(item.field)?,
                    descending: item.direction == OrderDirection::Desc,
                })
            })
            .collect::<Result<_, DatabaseError>>()?;
        let select: Option<Vec<Identifier>> = options
            .select
            .map(|cols| {
                cols.into_iter()
                    .map(Identifier::new)
                    .collect::<Result<Vec<_>, _>>()
            })
            .transpose()?;
        let effective_limit = options
            .limit
            .unwrap_or(MAX_DEFAULT_LIMIT)
            .min(MAX_DEFAULT_LIMIT);
        let offset = options.offset.filter(|&offset| offset > 0);
        let rows = store
            .find_with_u32_options(
                &table,
                select.as_deref(),
                &filters,
                &order,
                Some(effective_limit),
                offset,
            )
            .await?;
        Ok(rows.into_iter().map(row_to_json).collect())
    }

    async fn count(
        &self,
        table: &str,
        conditions: Option<&[WhereCondition]>,
    ) -> Result<u64, DatabaseError> {
        let store = DataStore::new(Arc::clone(&self.database));
        let table = Identifier::new(table)?;
        let compiled = CompiledConditions::compile(conditions.unwrap_or(&[]))?;
        let filters = compiled.filters();
        store.count(&table, &filters).await
    }

    async fn create(
        &self,
        table: &str,
        data: &Map<String, Value>,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError> {
        let store = DataStore::new(Arc::clone(&self.database));
        let table = Identifier::new(table)?;
        let mut fields = Vec::with_capacity(data.len());
        for (key, value) in data {
            fields.push((Identifier::new(key.as_str())?, value_to_parameter(value)?));
        }
        let created = store.create(&table, &fields, &[]).await?;
        Ok(MutationResult {
            affected: u64::from(created.is_some()),
            data: created.map(row_to_json),
        })
    }

    async fn update_by_id(
        &self,
        table: &str,
        id: &Value,
        data: &Map<String, Value>,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError> {
        let store = DataStore::new(Arc::clone(&self.database));
        let table = Identifier::new(table)?;
        let Some(id_param) = resolve_id_parameter(&store, &table, id).await? else {
            return Ok(MutationResult {
                data: None,
                affected: 0,
            });
        };
        let mut fields = Vec::with_capacity(data.len());
        for (key, value) in data {
            fields.push((Identifier::new(key.as_str())?, value_to_parameter(value)?));
        }
        let updated = store.update_by_id(&table, id_param, &fields).await?;
        Ok(MutationResult {
            affected: u64::from(updated.is_some()),
            data: updated.map(row_to_json),
        })
    }

    async fn update_many(
        &self,
        table: &str,
        conditions: &[WhereCondition],
        data: &Map<String, Value>,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError> {
        let store = DataStore::new(Arc::clone(&self.database));
        let table = Identifier::new(table)?;
        let compiled = CompiledConditions::compile(conditions)?;
        let filters = compiled.filters();
        let mut fields = Vec::with_capacity(data.len());
        for (key, value) in data {
            fields.push((Identifier::new(key.as_str())?, value_to_parameter(value)?));
        }
        let affected = store.update_count(&table, &filters, &fields).await?;
        Ok(MutationResult {
            data: None,
            affected,
        })
    }

    async fn delete_by_id(
        &self,
        table: &str,
        id: &Value,
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError> {
        let store = DataStore::new(Arc::clone(&self.database));
        let table = Identifier::new(table)?;
        let Some(id_param) = resolve_id_parameter(&store, &table, id).await? else {
            return Ok(MutationResult {
                data: None,
                affected: 0,
            });
        };
        let deleted = store.delete_by_id(&table, id_param).await?;
        Ok(MutationResult {
            data: deleted.clone().map(row_to_json),
            affected: u64::from(deleted.is_some()),
        })
    }

    async fn delete_many(
        &self,
        table: &str,
        conditions: &[WhereCondition],
    ) -> Result<MutationResult<Map<String, Value>>, DatabaseError> {
        let store = DataStore::new(Arc::clone(&self.database));
        let table = Identifier::new(table)?;
        let compiled = CompiledConditions::compile(conditions)?;
        let filters = compiled.filters();
        let affected = store.delete_count(&table, &filters).await?;
        Ok(MutationResult {
            data: None,
            affected,
        })
    }
}
