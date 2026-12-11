//! MySQL queries bound through the driver, with session-aware positional markers.

use std::{num::NonZeroU32, str::FromStr, sync::Arc, time::Duration};

use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use futures_util::TryStreamExt;
use molecule_api::{
    config::ConfigProvider,
    database::{
        Cell, DatabaseError, Field, Parameter, QueryResult, Row,
        sql_compatibility::{SqlCapabilities, SqlCapability, SqlFeature, SqlSupport},
    },
    process_lifecycle::{LifecycleClient, Unregister},
    secrets::{ConfigNotConfigured, Definition, Definitions, SecretValue, environment},
};
use sqlx::mysql::types::MySqlTime;
use sqlx::mysql::{MySqlConnectOptions, MySqlDatabaseError, MySqlPool, MySqlPoolOptions, MySqlRow};
use sqlx::{Column, ConnectOptions, Either, Executor, Row as _, TypeInfo, ValueRef};
use tokio::sync::Mutex;
use url::Url;

use crate::FailureReporter;
use crate::InspectionResult;
use crate::adapter::{implement_pool, register_database_lifecycle};

mod inspection;
mod migrator;
mod parameters;
mod preflight;
mod schema;
pub use inspection::is_read_only_mysql_statement;
use parameters::{Invalid, Syntax};
pub use preflight::{MysqlMigrationIssue, MysqlMigrationRestriction};
pub use schema::translate_ddl_to_mysql;

/// Connection limits and pool timeouts for a MySQL bond.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MysqlSettings {
    pub max_connections: NonZeroU32,
    pub acquire_timeout: Duration,
}

impl Default for MysqlSettings {
    fn default() -> Self {
        Self {
            max_connections: NonZeroU32::new(10).expect("default MySQL pool size is positive"),
            acquire_timeout: Duration::from_secs(10),
        }
    }
}

/// An application-scoped MySQL pool resolved lazily on first use.
pub struct ConfiguredMysqlPool {
    config: Arc<dyn ConfigProvider>,
    settings: MysqlSettings,
    reporter: FailureReporter,
    connection: Mutex<Option<Arc<Mysql>>>,
}

impl ConfiguredMysqlPool {
    pub fn new(config: Arc<dyn ConfigProvider>, reporter: FailureReporter) -> Self {
        Self::with_settings(config, MysqlSettings::default(), reporter)
    }

    pub fn with_settings(
        config: Arc<dyn ConfigProvider>,
        settings: MysqlSettings,
        reporter: FailureReporter,
    ) -> Self {
        Self {
            config,
            settings,
            reporter,
            connection: Mutex::new(None),
        }
    }

    pub async fn is_open(&self) -> bool {
        self.connection
            .lock()
            .await
            .as_ref()
            .is_some_and(|database| !database.pool.is_closed())
    }

    pub async fn pool(&self) -> Result<Arc<Mysql>, DatabaseError> {
        let mut connection = self.connection.lock().await;
        if let Some(pool) = connection
            .as_ref()
            .filter(|database| !database.pool.is_closed())
        {
            return Ok(pool.clone());
        }
        let options = environment_options(|key| self.config.get(key))
            .map_err(|error| self.reporter.driver(Operation::Open, error))?;
        let pool = Arc::new(
            Mysql::open_with_settings(options, self.settings, self.reporter.clone()).await?,
        );
        *connection = Some(pool.clone());
        Ok(pool)
    }

    pub async fn close(&self) {
        let mut connection = self.connection.lock().await;
        if let Some(database) = connection.take() {
            database.pool.close().await;
        }
    }

    pub fn register_lifecycle(self: &Arc<Self>, lifecycle: &LifecycleClient<'_>) -> Unregister {
        let probe = self.clone();
        let close = self.clone();
        register_database_lifecycle(
            lifecycle,
            move || {
                let database = probe.clone();
                Box::pin(async move {
                    match database.pool().await {
                        Ok(pool) => pool.query("SELECT 1", &[]).await.is_ok().into(),
                        Err(_) => false.into(),
                    }
                })
            },
            Arc::new(move |_| {
                let database = close.clone();
                Box::pin(async move {
                    database.close().await;
                    Ok(())
                })
            }),
        )
    }
}

/// MySQL 8.4 pool with native prepared values.
pub struct Mysql {
    pool: MySqlPool,
    reporter: FailureReporter,
}

impl Mysql {
    /// Register the MySQL secret definition matching TypeScript `@molecule/api-database-mysql`.
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(Definition {
            example: Some("mysql://user:pass@localhost:3306/myapp".to_owned()),
            ..Definition::required(
                "MYSQL_URL",
                "MySQL connection URL — connection string for your database instance. Alternatively, set the discrete MYSQL_HOST / MYSQL_PORT / MYSQL_DATABASE / MYSQL_USER / MYSQL_PASSWORD vars instead — either form fully configures the connection on its own.",
            )
        });
    }

    pub fn is_closed(&self) -> bool {
        self.pool.is_closed()
    }

    /// SQL features supported when applying PostgreSQL-dialect migration files.
    pub fn sql_capabilities() -> SqlCapabilities {
        SqlCapabilities::from([
            (SqlFeature::FkReferentialAction, SqlCapability::native(
                "InnoDB enforces CASCADE, SET NULL, RESTRICT and NO ACTION. The runner hoists inline references and refuses SET DEFAULT.",
            )),
            (SqlFeature::PartialIndex, SqlCapability {
                support: SqlSupport::Translated,
                note: Some("The runner applies a full non-unique index on the same columns.".to_owned()),
            }),
            (SqlFeature::UniquePartialIndex, SqlCapability {
                support: SqlSupport::Unsupported,
                note: Some("MySQL cannot preserve the uniqueness predicate. The runner rejects the migration before executing SQL.".to_owned()),
            }),
        ])
    }

    /// Open a MySQL pool using the URL's TLS policy and disable SQL logging.
    pub async fn open(url: &str, reporter: FailureReporter) -> Result<Self, DatabaseError> {
        let options = MySqlConnectOptions::from_str(url)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Self::open_with(options, reporter).await
    }

    /// Open the configured MySQL database, preferring the URL over discrete settings.
    pub async fn from_environment(reporter: FailureReporter) -> Result<Self, DatabaseError> {
        let options = environment_options(environment)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Self::open_with(options, reporter).await
    }

    async fn open_with(
        options: MySqlConnectOptions,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        Self::open_with_settings(options, MysqlSettings::default(), reporter).await
    }

    async fn open_with_settings(
        options: MySqlConnectOptions,
        settings: MysqlSettings,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let pool = standard_pool(settings, reporter.clone())
            .connect_with(isolated_options(options))
            .await
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Ok(Self { pool, reporter })
    }

    /// Open the selected database, provisioning it when MySQL confirms it is absent.
    pub async fn open_for_migrations(
        url: &str,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let configuration = |error| reporter.driver(Operation::Open, error);
        let mut server_url = Url::parse(url)
            .map_err(|error| configuration(sqlx::Error::Configuration(Box::new(error))))?;
        let options =
            isolated_options(MySqlConnectOptions::from_url(&server_url).map_err(configuration)?);
        let initial = match standard_pool(MysqlSettings::default(), reporter.clone())
            .connect_with(options.clone())
            .await
        {
            Ok(pool) => return Ok(Self { pool, reporter }),
            Err(error) => error,
        };
        let Some(database) = options.get_database().filter(|name| {
            error_number(&initial) == Some(1049)
                && (1..=64).contains(&name.chars().count())
                && !name.contains(['\0', '/', '\\', '.'])
                && !name.ends_with(' ')
        }) else {
            return Err(configuration(initial));
        };
        server_url.set_path("");
        let server_options = MySqlConnectOptions::from_url(&server_url).map_err(configuration)?;
        let mut admin = isolated_options(server_options)
            .connect()
            .await
            .map_err(configuration)?;
        let identifier = database.replace('`', "``");
        admin
            .execute(format!("CREATE DATABASE IF NOT EXISTS `{identifier}`").as_str())
            .await
            .map_err(|error| reporter.driver(Operation::Migrate, error))?;
        let pool = standard_pool(MysqlSettings::default(), reporter.clone())
            .connect_with(options)
            .await
            .map_err(configuration)?;
        Ok(Self { pool, reporter })
    }
}

fn environment_options(
    lookup: impl Fn(&str) -> Option<SecretValue>,
) -> Result<MySqlConnectOptions, sqlx::Error> {
    if let Some(url) = lookup("MYSQL_URL").filter(|value| !value.expose().is_empty()) {
        return MySqlConnectOptions::from_str(url.expose());
    }

    let database = lookup("MYSQL_DATABASE")
        .filter(|value| !value.expose().is_empty())
        .ok_or_else(|| {
            sqlx::Error::Configuration(Box::new(ConfigNotConfigured::new(
                "MYSQL_URL",
                Some("the MySQL database connection"),
            )))
        })?;
    let mut options = MySqlConnectOptions::new().database(database.expose());
    if let Some(host) = lookup("MYSQL_HOST").filter(|value| !value.expose().trim().is_empty()) {
        options = options.host(host.expose().trim());
    }
    if let Some(port) = lookup("MYSQL_PORT").filter(|value| !value.expose().trim().is_empty()) {
        options = options.port(
            port.expose()
                .trim()
                .parse()
                .map_err(|error| sqlx::Error::Configuration(Box::new(error)))?,
        );
    }
    if let Some(username) = lookup("MYSQL_USER").filter(|value| !value.expose().trim().is_empty()) {
        options = options.username(username.expose().trim());
    }
    if let Some(password) = lookup("MYSQL_PASSWORD").filter(|value| !value.expose().is_empty()) {
        options = options.password(password.expose());
    }
    Ok(options)
}

fn isolated_options(options: MySqlConnectOptions) -> MySqlConnectOptions {
    options
        .timezone(Some("+00:00".to_owned()))
        .disable_statement_logging()
}

#[cfg(test)]
mod environment_tests {
    use super::*;

    #[test]
    fn mysql_url_overrides_discrete_environment_settings() {
        let options = environment_options(|key| {
            Some(SecretValue::new(match key {
                "MYSQL_URL" => "mysql://rust-fixture@127.0.0.1:3307/rust-primary",
                _ => panic!("unexpected discrete setting"),
            }))
        })
        .unwrap();
        assert_eq!(options.get_database(), Some("rust-primary"));
        assert_eq!(options.get_port(), 3307);
        assert_eq!(options.get_username(), "rust-fixture");
    }

    #[test]
    fn mysql_discrete_environment_uses_an_explicit_database_and_port() {
        let options = environment_options(|key| {
            Some(SecretValue::new(match key {
                "MYSQL_DATABASE" => "rust-discrete",
                "MYSQL_PORT" => "3308",
                _ => return None,
            }))
        })
        .unwrap();
        assert_eq!(options.get_database(), Some("rust-discrete"));
        assert_eq!(options.get_port(), 3308);
        assert_eq!(options.get_username(), "root");
        assert!(environment_options(|_| None).is_err());
    }
}

fn standard_pool(settings: MysqlSettings, reporter: FailureReporter) -> MySqlPoolOptions {
    MySqlPoolOptions::new()
        .max_connections(settings.max_connections.get())
        .acquire_timeout(settings.acquire_timeout)
        .after_release(move |connection, _| {
            let reporter = reporter.clone();
            Box::pin(async move {
                for statement in [
                    "ROLLBACK",
                    "SET SESSION autocommit = 1, sql_mode = DEFAULT, time_zone = '+00:00'",
                ] {
                    if let Err(error) = (&mut *connection).execute(statement).await {
                        reporter.driver(Operation::Reset, error);
                        return Ok(false);
                    }
                }
                Ok(true)
            })
        })
}

fn error_number(error: &sqlx::Error) -> Option<u16> {
    error
        .as_database_error()?
        .try_downcast_ref::<MySqlDatabaseError>()
        .map(MySqlDatabaseError::number)
}

implement_pool!(Mysql, sqlx::MySql, Mysql);

async fn query_on<'a>(
    connection: &'a mut sqlx::MySqlConnection,
    reporter: &'a FailureReporter,
    text: &'a str,
    values: &'a [Parameter<'a>],
) -> Result<QueryResult, DatabaseError> {
    Ok(query_with_limit(connection, reporter, text, values, None)
        .await?
        .result)
}

async fn query_with_limit<'a>(
    connection: &'a mut sqlx::MySqlConnection,
    reporter: &'a FailureReporter,
    text: &'a str,
    values: &'a [Parameter<'a>],
    max_rows: Option<usize>,
) -> Result<InspectionResult, DatabaseError> {
    let has_placeholder = text.contains('$') || text.contains('?');
    let syntax = if has_placeholder
        && (text.contains('\\') || text.contains("/*!") || text.contains("/*M!"))
    {
        let (mode, version): (String, String) =
            sqlx::query_as("SELECT @@SESSION.sql_mode, VERSION()")
                .fetch_one(&mut *connection)
                .await
                .map_err(|error| reporter.driver(Operation::Query, error))?;
        Syntax::from_server(&mode, &version)
    } else {
        Syntax::from_server("", "")
    };
    let (text, values) = parameters::bind(text, values, &syntax).map_err(|error| match error {
        Invalid::Parameters => reporter.parameters(),
        Invalid::Transaction => reporter.transaction_required(
            "use a Molecule transaction handle for MySQL transaction control",
        ),
    })?;
    let fields = if max_rows.is_some() {
        use sqlx::Statement as _;
        connection
            .prepare(text.as_ref())
            .await
            .map_err(|error| reporter.driver(Operation::Query, error))?
            .columns()
            .iter()
            .map(|column| Field {
                name: column.name().to_owned(),
                data_type_id: inspection::type_code(column.type_info().name()),
            })
            .collect()
    } else {
        Vec::new()
    };
    let mut query = sqlx::query(text.as_ref()).persistent(false);
    for parameter in values {
        query = match parameter {
            Parameter::Null(_) => query.bind(None::<String>),
            Parameter::Boolean(value) => query.bind(value),
            Parameter::Integer(value) => query.bind(value),
            Parameter::Float(value) => query.bind(value),
            Parameter::Text(value) => query.bind(value),
            Parameter::Bytes(value) => query.bind(value),
            Parameter::Uuid(value) => query.bind(value.to_string()),
            Parameter::Date(value) => query.bind(value),
            Parameter::Timestamp(value) => query.bind(value),
            Parameter::Json(value) => query.bind(sqlx::types::Json(value)),
        };
    }
    let mut rows = connection.fetch_many(query);
    let mut output = QueryResult {
        fields,
        ..QueryResult::default()
    };
    let mut truncated = false;
    while let Some(item) = rows
        .try_next()
        .await
        .map_err(|error| reporter.driver(Operation::Query, error))?
    {
        match item {
            Either::Left(result) => {
                output.row_count = Some(if output.fields.is_empty() {
                    result.rows_affected()
                } else {
                    output.rows.len() as u64
                });
            }
            Either::Right(row) => {
                if max_rows.is_some_and(|limit| output.rows.len() >= limit) {
                    truncated = true;
                    output.row_count = Some(output.rows.len() as u64);
                    break;
                }
                if output.fields.is_empty() {
                    output.fields = row
                        .columns()
                        .iter()
                        .map(|column| Field {
                            name: column.name().to_owned(),
                            data_type_id: None,
                        })
                        .collect();
                }
                output.rows.push(
                    parse_row(&row).map_err(|error| reporter.driver(Operation::Query, error))?,
                );
            }
        }
    }
    Ok(InspectionResult {
        result: output,
        truncated,
    })
}

fn parse_row(row: &MySqlRow) -> Result<Row, sqlx::Error> {
    row.columns()
        .iter()
        .enumerate()
        .map(|(index, column)| {
            let raw = row.try_get_raw(index)?;
            let cell = if raw.is_null() {
                Cell::Null
            } else {
                match column.type_info().name() {
                    "BOOLEAN" => Cell::Boolean(row.try_get(index)?),
                    "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "BIGINT" => {
                        Cell::Integer(row.try_get(index)?)
                    }
                    "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "MEDIUMINT UNSIGNED"
                    | "INT UNSIGNED" | "BIGINT UNSIGNED" | "YEAR" | "BIT" => {
                        let number = row.try_get_unchecked::<u64, _>(index)?;
                        i64::try_from(number)
                            .map_or_else(|_| Cell::Text(number.to_string()), Cell::Integer)
                    }
                    "FLOAT" => Cell::Float(f64::from(row.try_get::<f32, _>(index)?)),
                    "DOUBLE" => Cell::Float(row.try_get(index)?),
                    "TIMESTAMP" => Cell::Text(
                        row.try_get::<DateTime<Utc>, _>(index)?
                            .to_rfc3339_opts(SecondsFormat::Millis, true),
                    ),
                    "DATETIME" => Cell::Text(row.try_get::<NaiveDateTime, _>(index)?.to_string()),
                    "DATE" => Cell::Text(row.try_get::<NaiveDate, _>(index)?.to_string()),
                    "TIME" => Cell::Text(row.try_get::<MySqlTime, _>(index)?.to_string()),
                    "DECIMAL" => Cell::Text(
                        row.try_get::<sqlx::types::BigDecimal, _>(index)?
                            .to_string(),
                    ),
                    "JSON" => Cell::Json(
                        row.try_get::<sqlx::types::Json<serde_json::Value>, _>(index)?
                            .0,
                    ),
                    "BINARY" | "VARBINARY" | "TINYBLOB" | "BLOB" | "MEDIUMBLOB" | "LONGBLOB"
                    | "GEOMETRY" => Cell::Bytes(row.try_get_unchecked(index)?),
                    _ => Cell::Text(row.try_get_unchecked(index)?),
                }
            };
            Ok((column.name().to_owned(), cell))
        })
        .collect()
}
