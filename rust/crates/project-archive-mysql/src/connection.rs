use std::path::Path;

use molecule_api::project_archive::Error;
use molecule_api_project_archive_process::command;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use tokio::process::Command;
use url::{Host, Url};

const PART_NAME: &AsciiSet = &NON_ALPHANUMERIC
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
    host: String,
    port: u16,
    user: Option<String>,
    password: Option<String>,
    ssl: Option<String>,
}

impl Connection {
    pub fn parse(raw: &str) -> Result<Self, Error> {
        let url = Url::parse(raw).map_err(|_| Error::InvalidInput)?;
        if url.scheme() != "mysql" || url.fragment().is_some() {
            return Err(Error::InvalidInput);
        }
        let database = decode(url.path().strip_prefix('/').ok_or(Error::InvalidInput)?)?;
        if database.is_empty() {
            return Err(Error::InvalidInput);
        }
        let host = match url.host() {
            Some(Host::Ipv4(host)) => host.to_string(),
            Some(Host::Ipv6(host)) => host.to_string(),
            Some(Host::Domain(host)) => decode(host)?,
            None => return Err(Error::InvalidInput),
        };
        if host.chars().any(|ch| ch.is_whitespace() || ch.is_control())
            || host.contains(['/', ',', '\\'])
        {
            return Err(Error::InvalidInput);
        }
        let mut ssl = None;
        for (key, value) in url.query_pairs() {
            let mode = value.to_ascii_uppercase().replace('-', "_");
            if key != "ssl-mode"
                || ssl.is_some()
                || !matches!(
                    mode.as_str(),
                    "DISABLED" | "PREFERRED" | "REQUIRED" | "VERIFY_CA" | "VERIFY_IDENTITY"
                )
            {
                return Err(Error::InvalidInput);
            }
            ssl = Some(mode);
        }
        let user = (!url.username().is_empty())
            .then(|| decode(url.username()))
            .transpose()?;
        let password = url
            .password()
            .filter(|value| !value.is_empty())
            .map(decode)
            .transpose()?;
        Ok(Self {
            database,
            host,
            port: url.port().unwrap_or(3306),
            user,
            password,
            ssl,
        })
    }

    pub fn command(&self, program: &Path) -> Command {
        let mut child = command(program);
        child
            .args(["--no-defaults", "--no-login-paths", "--protocol=TCP"])
            .arg(format!("--host={}", self.host))
            .arg(format!("--port={}", self.port));
        if let Some(user) = &self.user {
            child.arg(format!("--user={user}"));
        }
        if let Some(ssl) = &self.ssl {
            child.arg(format!("--ssl-mode={ssl}"));
        }
        if let Some(password) = &self.password {
            child.env("MYSQL_PWD", password);
        }
        child
    }
}

pub(super) fn part_path(database: &str) -> String {
    format!(
        "database/mysql/{}.sql",
        utf8_percent_encode(database, PART_NAME)
    )
}

fn decode(input: &str) -> Result<String, Error> {
    let result = percent_decode_str(input)
        .decode_utf8()
        .map_err(|_| Error::InvalidInput)?;
    if result.contains('\0') {
        return Err(Error::InvalidInput);
    }
    Ok(result.into_owned())
}
