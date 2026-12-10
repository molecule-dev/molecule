//! Provider-independent row access with validated names and bound values.

use std::collections::BTreeMap;
use std::fmt::{self, Write};
use std::num::NonZeroU32;
use std::sync::Arc;
use uuid::Uuid;

use crate::database::{
    Cell, Database, DatabaseError, ErrorKind, Field, Parameter, QueryResult, Row, SqlDialect,
    Transaction,
};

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
            Self::Postgres | Self::Sqlite => '"',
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

    /// Read a UUID identifier stored either as PostgreSQL UUID or as portable text.
    /// Bind the column's actual type so the database can use its primary-key index.
    pub async fn find_by_uuid_id(
        &self,
        table: &Identifier,
        id: Uuid,
    ) -> Result<Option<Row>, DatabaseError> {
        if self.dialect == SqlDialect::Postgres {
            let qualified = table.sql(self.dialect);
            let query = Query::new(
                self.dialect,
                format!(
                    "SELECT target.id FROM (SELECT 1) AS one LEFT JOIN {qualified} AS target ON FALSE"
                ),
            );
            if query
                .execute(&self.access)
                .await?
                .fields
                .first()
                .is_some_and(Field::is_postgres_uuid)
            {
                return self.find_by_id(table, Parameter::Uuid(id)).await;
            }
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
            Access::Pool(database) => database.query(&self.sql, &self.values).await,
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
