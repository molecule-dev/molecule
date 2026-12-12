use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use rusqlite::{
    Batch, Connection, OpenFlags, OptionalExtension,
    config::DbConfig,
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
    params_from_iter,
    types::ValueRef,
};
use serde_json::{Map, Value, json};
use tokio::sync::Mutex;

use crate::{
    ColumnSchema, ForeignKeySchema, IndexSchema, QueryColumn, QueryResult, RemoteDbError,
    RemoteDbType, RunQueryOptions, SchemaInfo, SqliteValue, TableInfo, TableSchema, TableType,
    is_mutating,
};

const SCHEMA_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_QUERY_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, Default)]
pub struct SqliteRoots(Vec<PathBuf>);

impl SqliteRoots {
    /// Register canonical directories provided by the application.
    /// Keep directory write access limited to the application and its operators.
    pub fn new(roots: impl IntoIterator<Item = impl AsRef<Path>>) -> Result<Self, RemoteDbError> {
        let mut paths = Vec::new();
        for root in roots {
            let root = root.as_ref();
            if root.exists() && !root.is_dir() {
                return Err(RemoteDbError::InvalidConfig);
            }
            let resolved = resolve_nearest_ancestor(root)?;
            paths.push(resolved);
        }
        Ok(Self(paths))
    }

    /// Resolve `path` and verify that it stays strictly inside one of the configured roots.
    pub fn resolve(&self, path: impl AsRef<Path>) -> Result<PathBuf, RemoteDbError> {
        self.checked_file(path.as_ref())
    }

    fn checked_file(&self, path: &Path) -> Result<PathBuf, RemoteDbError> {
        let resolved = match fs::symlink_metadata(path) {
            Ok(_) => path
                .canonicalize()
                .map_err(|_| RemoteDbError::InvalidConfig)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                resolve_nearest_ancestor(path)?
            }
            Err(_) => return Err(RemoteDbError::InvalidConfig),
        };
        if self.0.iter().any(|root| resolved.starts_with(root))
            && (!resolved.exists() || resolved.is_file())
        {
            Ok(resolved)
        } else {
            Err(RemoteDbError::InvalidConfig)
        }
    }
}

fn resolve_nearest_ancestor(path: &Path) -> Result<PathBuf, RemoteDbError> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|_| RemoteDbError::InvalidConfig)?
            .join(path)
    };
    let mut missing = Vec::new();
    let mut current = absolute.as_path();
    loop {
        match fs::symlink_metadata(current) {
            Ok(_) => {
                let mut canonical = current
                    .canonicalize()
                    .map_err(|_| RemoteDbError::InvalidConfig)?;
                for component in missing.into_iter().rev() {
                    canonical.push(component);
                }
                return Ok(canonical);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let name = current.file_name().ok_or(RemoteDbError::InvalidConfig)?;
                missing.push(name.to_os_string());
                current = current.parent().ok_or(RemoteDbError::InvalidConfig)?;
            }
            Err(_) => return Err(RemoteDbError::InvalidConfig),
        }
    }
}

#[derive(Clone)]
pub struct SqliteRemote {
    connection: Arc<Mutex<Option<Connection>>>,
    readonly: bool,
}

impl SqliteRemote {
    pub async fn connect(
        path: impl AsRef<Path>,
        readonly: bool,
        roots: &SqliteRoots,
    ) -> Result<Self, RemoteDbError> {
        let path = path.as_ref();
        let path = if path == Path::new(":memory:") {
            None
        } else {
            Some(roots.checked_file(path)?)
        };
        let connection = tokio::task::spawn_blocking(move || {
            let flags = if readonly {
                OpenFlags::SQLITE_OPEN_READ_ONLY
            } else {
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
            };
            let connection = match path {
                Some(path) => {
                    Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)
                }
                None => Connection::open_in_memory(),
            }?;
            connection.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)?;
            connection.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)?;
            connection.set_limit(Limit::SQLITE_LIMIT_LENGTH, 8 * 1024 * 1024);
            connection.authorizer(Some(authorize));
            Ok::<_, rusqlite::Error>(connection)
        })
        .await
        .map_err(|_| RemoteDbError::ConnectionFailed)?
        .map_err(|_| RemoteDbError::ConnectionFailed)?;
        Ok(Self {
            connection: Arc::new(Mutex::new(Some(connection))),
            readonly,
        })
    }

    pub const fn engine_type(&self) -> RemoteDbType {
        RemoteDbType::Sqlite
    }

    pub fn readonly(&self) -> bool {
        self.readonly
    }

    pub async fn disconnect(&self) {
        let connection = self.connection.lock().await.take();
        if let Some(connection) = connection {
            let _ = tokio::task::spawn_blocking(move || drop(connection)).await;
        }
    }

    pub async fn list_schemas(&self) -> Result<Vec<SchemaInfo>, RemoteDbError> {
        self.with_connection(SCHEMA_TIMEOUT, |_| {
            Ok(vec![SchemaInfo {
                name: "main".into(),
            }])
        })
        .await
    }

    pub async fn list_tables(
        &self,
        _schema: Option<&str>,
    ) -> Result<Vec<TableInfo>, RemoteDbError> {
        self.with_connection(SCHEMA_TIMEOUT, |connection| {
            let mut statement = connection.prepare(
                "SELECT name, type FROM sqlite_schema
                 WHERE type IN ('table', 'view') AND name NOT GLOB 'sqlite_*' ORDER BY name",
            )?;
            statement
                .query_map([], |row| {
                    Ok(TableInfo {
                        schema: "main".into(),
                        name: row.get(0)?,
                        kind: if row.get::<_, String>(1)? == "view" {
                            TableType::View
                        } else {
                            TableType::Table
                        },
                    })
                })?
                .collect::<Result<_, _>>()
                .map_err(Into::into)
        })
        .await
    }

    pub async fn describe_table(
        &self,
        _schema: &str,
        table: &str,
    ) -> Result<TableSchema, RemoteDbError> {
        let table = table.to_owned();
        self.with_connection(SCHEMA_TIMEOUT, move |connection| {
            describe_table(connection, &table)
        })
        .await
    }

    pub async fn run_query(
        &self,
        sql: &str,
        params: Vec<SqliteValue>,
        options: RunQueryOptions,
    ) -> Result<QueryResult, RemoteDbError> {
        let readonly = self.readonly;
        let sql = sql.to_owned();
        let timeout = Duration::from_millis(options.timeout_ms).min(MAX_QUERY_TIMEOUT);
        self.with_connection(timeout, move |connection| {
            run_query(connection, &sql, params, options.max_rows, readonly)
        })
        .await
    }

    async fn with_connection<T: Send + 'static>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&Connection) -> Result<T, RemoteDbError> + Send + 'static,
    ) -> Result<T, RemoteDbError> {
        let deadline = Instant::now() + timeout;
        let guard = tokio::time::timeout(timeout, self.connection.clone().lock_owned())
            .await
            .map_err(|_| RemoteDbError::Timeout)?;
        tokio::task::spawn_blocking(move || {
            let connection = guard.as_ref().ok_or(RemoteDbError::NotConnected)?;
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or(RemoteDbError::Timeout)?;
            connection.busy_timeout(remaining.min(Duration::from_secs(5)))?;
            connection.progress_handler(1_000, Some(move || Instant::now() >= deadline));
            let result = operation(connection);
            connection.progress_handler(0, None::<fn() -> bool>);
            if Instant::now() >= deadline {
                return Err(RemoteDbError::Timeout);
            }
            result
        })
        .await
        .map_err(|_| RemoteDbError::QueryFailed)?
    }
}

fn authorize(context: AuthContext<'_>) -> Authorization {
    match context.action {
        AuthAction::Attach { .. } | AuthAction::Detach { .. } | AuthAction::Unknown { .. } => {
            Authorization::Deny
        }
        AuthAction::Pragma {
            pragma_name,
            pragma_value,
        } if !matches!(
            pragma_name.to_ascii_lowercase().as_str(),
            "table_info"
                | "table_xinfo"
                | "index_list"
                | "index_info"
                | "index_xinfo"
                | "foreign_key_list"
        ) && (pragma_value.is_some()
            || !matches!(
                pragma_name.to_ascii_lowercase().as_str(),
                "compile_options"
                    | "database_list"
                    | "foreign_keys"
                    | "integrity_check"
                    | "user_version"
                    | "journal_mode"
                    | "page_count"
                    | "page_size"
                    | "encoding"
                    | "table_list"
                    | "auto_vacuum"
                    | "synchronous"
                    | "cache_size"
                    | "schema_version"
            )) =>
        {
            Authorization::Deny
        }
        AuthAction::Function { function_name }
            if function_name.eq_ignore_ascii_case("load_extension") =>
        {
            Authorization::Deny
        }
        _ => Authorization::Allow,
    }
}

fn run_query(
    connection: &Connection,
    sql: &str,
    params: Vec<SqliteValue>,
    max_rows: usize,
    readonly: bool,
) -> Result<QueryResult, RemoteDbError> {
    let start = Instant::now();
    if readonly && is_mutating(sql) {
        return Err(RemoteDbError::ReadonlyViolation);
    }
    let mut batch = Batch::new(connection, sql);
    let mut statement = batch.next()?.ok_or(RemoteDbError::QueryFailed)?;
    if batch.next()?.is_some() {
        return Err(RemoteDbError::QueryFailed);
    }
    if readonly && !statement.readonly() {
        return Err(RemoteDbError::ReadonlyViolation);
    }
    let columns = statement
        .columns()
        .into_iter()
        .map(|column| QueryColumn {
            name: column.name().into(),
            data_type: column.decl_type().map(str::to_owned),
        })
        .collect::<Vec<_>>();
    let mut result = QueryResult {
        columns,
        rows: Vec::new(),
        row_count: 0,
        execution_time_ms: 0,
        truncated: false,
    };
    if result.columns.is_empty() {
        result.row_count = statement.execute(params_from_iter(params))? as u64;
    } else {
        let mut rows = statement.query(params_from_iter(params))?;
        let mut size = 0usize;
        while let Some(row) = rows.next()? {
            if result.rows.len() == max_rows {
                result.truncated = true;
                break;
            }
            let mut object = Map::new();
            for (index, column) in result.columns.iter().enumerate() {
                let value = row.get_ref(index)?;
                size = size.saturating_add(column.name.len() + cell_size(value));
                if size > MAX_RESULT_BYTES {
                    break;
                }
                object.insert(column.name.clone(), cell_json(value)?);
            }
            if size > MAX_RESULT_BYTES {
                result.truncated = true;
                break;
            }
            result.rows.push(object);
        }
        result.row_count = result.rows.len() as u64;
    }
    result.execution_time_ms = start.elapsed().as_millis() as u64;
    Ok(result)
}

fn cell_size(value: ValueRef<'_>) -> usize {
    match value {
        ValueRef::Text(bytes) => 32 + bytes.len() * 6,
        ValueRef::Blob(bytes) => 96 + bytes.len() * std::mem::size_of::<Value>(),
        _ => 32,
    }
}

fn cell_json(value: ValueRef<'_>) -> Result<Value, RemoteDbError> {
    Ok(match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) => json!(number),
        ValueRef::Real(number) => json!(number),
        ValueRef::Text(bytes) => {
            json!(std::str::from_utf8(bytes).map_err(|_| RemoteDbError::QueryFailed)?)
        }
        ValueRef::Blob(bytes) => json!({"type": "Buffer", "data": bytes}),
    })
}

fn describe_table(connection: &Connection, table: &str) -> Result<TableSchema, RemoteDbError> {
    let found = connection
        .query_row(
            "SELECT name FROM sqlite_schema WHERE type IN ('table', 'view') AND name = ?1",
            [table],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let name = found.ok_or(RemoteDbError::TableNotFound)?;
    let mut columns_query = connection.prepare(
        "SELECT name, type, \"notnull\", pk, dflt_value FROM pragma_table_info(?1) ORDER BY cid",
    )?;
    let columns = columns_query
        .query_map([table], |row| {
            Ok(ColumnSchema {
                name: row.get(0)?,
                data_type: row.get(1)?,
                nullable: row.get::<_, i64>(2)? == 0,
                primary_key: row.get::<_, i64>(3)? > 0,
                default_value: row.get(4)?,
            })
        })?
        .collect::<Result<_, _>>()?;
    let mut index_query =
        connection.prepare("SELECT name, \"unique\" FROM pragma_index_list(?1) ORDER BY seq")?;
    let mut index_columns =
        connection.prepare("SELECT name FROM pragma_index_info(?1) ORDER BY seqno")?;
    let mut indexes = Vec::new();
    let mut index_rows = index_query.query([table])?;
    while let Some(row) = index_rows.next()? {
        let name: String = row.get(0)?;
        indexes.push(IndexSchema {
            columns: index_columns
                .query_map([&name], |column| {
                    Ok(column
                        .get::<_, Option<String>>(0)?
                        .unwrap_or_else(|| "null".into()))
                })?
                .collect::<Result<_, _>>()?,
            unique: row.get::<_, i64>(1)? == 1,
            name,
        });
    }
    let mut foreign_query = connection.prepare(
        "SELECT id, \"table\", \"from\", \"to\" FROM pragma_foreign_key_list(?1) ORDER BY id, seq",
    )?;
    let mut foreign_rows = foreign_query.query([table])?;
    let mut foreign_keys = BTreeMap::new();
    while let Some(row) = foreign_rows.next()? {
        let id: i64 = row.get(0)?;
        let entry = foreign_keys.entry(id).or_insert(ForeignKeySchema {
            name: format!("fk_{id}"),
            columns: Vec::new(),
            referenced_schema: None,
            referenced_table: row.get(1)?,
            referenced_columns: Vec::new(),
        });
        entry.columns.push(row.get(2)?);
        entry.referenced_columns.push(
            row.get::<_, Option<String>>(3)?
                .unwrap_or_else(|| "null".into()),
        );
    }
    Ok(TableSchema {
        schema: "main".into(),
        name,
        columns,
        indexes,
        foreign_keys: foreign_keys.into_values().collect(),
    })
}

impl From<rusqlite::Error> for RemoteDbError {
    fn from(error: rusqlite::Error) -> Self {
        if error.sqlite_error_code() == Some(rusqlite::ErrorCode::OperationInterrupted) {
            Self::Timeout
        } else {
            Self::QueryFailed
        }
    }
}
