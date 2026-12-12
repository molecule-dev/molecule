use std::{fmt, path::Path};

use molecule_api::project_archive::Error;
use molecule_api_project_archive_process::command;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use tokio::process::Command;
use url::{Host, Url};

const PATH_ENCODE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// Parsed PostgreSQL connection parameters with redacted password formatting.
#[derive(Clone, Eq, PartialEq)]
pub struct Connection {
    pub database: String,
    host: Option<String>,
    port: Option<u16>,
    user: Option<String>,
    password: Option<String>,
    ssl_mode: Option<String>,
}

impl fmt::Debug for Connection {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Connection")
            .field("database", &self.database)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("user", &self.user)
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .field("ssl_mode", &self.ssl_mode)
            .finish()
    }
}

/// Parse a `postgres://` or `postgresql://` connection URL into validated tool parameters.
pub fn parse_connection(raw: &str) -> Result<Connection, Error> {
    Connection::parse(raw)
}

impl Connection {
    pub fn database(&self) -> &str {
        &self.database
    }

    pub fn host(&self) -> Option<&str> {
        self.host.as_deref()
    }

    pub fn port(&self) -> Option<u16> {
        self.port
    }

    pub fn user(&self) -> Option<&str> {
        self.user.as_deref()
    }

    pub fn has_password(&self) -> bool {
        self.password.is_some()
    }

    pub fn ssl_mode(&self) -> Option<&str> {
        self.ssl_mode.as_deref()
    }

    pub fn parse(raw: &str) -> Result<Self, Error> {
        let url = Url::parse(raw).map_err(|_| Error::InvalidInput)?;
        if !matches!(url.scheme(), "postgres" | "postgresql") || url.fragment().is_some() {
            return Err(Error::InvalidInput);
        }
        let database = decode(url.path().strip_prefix('/').ok_or(Error::InvalidInput)?)?;
        if database.is_empty() {
            return Err(Error::InvalidInput);
        }
        let host = match url.host() {
            Some(Host::Domain(host)) => {
                let decoded = decode(host)?;
                if decoded.contains(',') || decoded.chars().any(char::is_whitespace) {
                    return Err(Error::InvalidInput);
                }
                Some(decoded)
            }
            Some(Host::Ipv4(host)) => Some(host.to_string()),
            Some(Host::Ipv6(host)) => Some(host.to_string()),
            None => None,
        };
        let mut ssl_mode = None;
        for (name, value) in url.query_pairs() {
            if name != "sslmode"
                || ssl_mode.is_some()
                || !matches!(
                    value.as_ref(),
                    "disable" | "allow" | "prefer" | "require" | "verify-ca" | "verify-full"
                )
            {
                return Err(Error::InvalidInput);
            }
            ssl_mode = Some(value.into_owned());
        }
        Ok(Self {
            database,
            host,
            port: url.port(),
            user: (!url.username().is_empty())
                .then(|| decode(url.username()))
                .transpose()?,
            password: url
                .password()
                .filter(|value| !value.is_empty())
                .map(decode)
                .transpose()?,
            ssl_mode,
        })
    }

    pub fn command(&self, program: &Path) -> Command {
        let mut command = command(program);
        command.env("PGDATABASE", &self.database);
        let fields = [
            ("PGHOST", self.host.as_deref()),
            ("PGUSER", self.user.as_deref()),
            ("PGPASSWORD", self.password.as_deref()),
            ("PGSSLMODE", self.ssl_mode.as_deref()),
        ];
        for (key, value) in fields {
            if let Some(value) = value {
                command.env(key, value);
            }
        }
        if let Some(port) = self.port {
            command.env("PGPORT", port.to_string());
        }
        command
    }

    pub fn database_dsn(&self) -> String {
        // libpq can interpret a bare database argument as a full connection string.
        let escaped = self.database.replace('\\', "\\\\").replace('\'', "\\'");
        format!("dbname='{escaped}'")
    }
}

pub(super) fn part_path(database: &str) -> String {
    format!(
        "database/postgresql/{}.dump",
        utf8_percent_encode(database, PATH_ENCODE)
    )
}

fn decode(value: &str) -> Result<String, Error> {
    let decoded = percent_decode_str(value)
        .decode_utf8()
        .map_err(|_| Error::InvalidInput)?;
    if decoded.contains('\0') {
        return Err(Error::InvalidInput);
    }
    Ok(decoded.into_owned())
}
