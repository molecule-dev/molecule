use std::{path::Path, process::Stdio};

use molecule_api::project_archive::Error;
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

pub(super) struct Connection {
    pub database: String,
    host: Option<String>,
    port: Option<u16>,
    user: Option<String>,
    password: Option<String>,
    ssl_mode: Option<String>,
}

impl Connection {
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
            password: url.password().map(decode).transpose()?,
            ssl_mode,
        })
    }

    pub fn command(&self, program: &Path) -> Command {
        let mut command = tool(program);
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

pub(super) fn tool(program: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(path) = std::env::var_os("PATH") {
        command.env("PATH", path);
    }
    command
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
