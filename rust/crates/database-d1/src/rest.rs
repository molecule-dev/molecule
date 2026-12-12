use std::time::Duration;

use async_trait::async_trait;
use http::{Method, header};
use molecule_api::{
    database::{DatabaseError, ErrorKind},
    http::HttpError,
};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint, json, send};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::Url;

use crate::{BindingResult, D1Binding, Result};

pub const DEFAULT_API_URL: &str = "https://api.cloudflare.com/client/v4";

pub struct RestOptions {
    pub base_url: String,
    pub account_id: String,
    pub database_id: String,
    pub timeout: Duration,
}

impl RestOptions {
    pub fn new(account_id: impl Into<String>, database_id: impl Into<String>) -> Self {
        Self {
            base_url: DEFAULT_API_URL.into(),
            account_id: account_id.into(),
            database_id: database_id.into(),
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct RestBinding {
    client: ServiceClient,
    account_id: String,
    database_id: String,
}

impl RestBinding {
    pub fn new(token: &str, options: RestOptions) -> Result<Self> {
        let endpoint = Url::parse(&options.base_url)
            .map_err(|_| from_http(HttpError::InvalidConfiguration))?;
        if token.trim().is_empty()
            || !secure_endpoint(&endpoint)
            || !valid_id(&options.account_id)
            || !valid_id(&options.database_id)
        {
            return Err(from_http(HttpError::InvalidConfiguration));
        }
        let client = ServiceClient::new(
            endpoint.as_str(),
            Some((header::AUTHORIZATION, format!("Bearer {token}"))),
            options.timeout,
        )
        .map_err(from_http)?;
        Ok(Self {
            client,
            account_id: options.account_id,
            database_id: options.database_id,
        })
    }
}

#[derive(Serialize)]
struct Request<'a> {
    sql: &'a str,
    params: &'a [Value],
}

#[derive(Deserialize)]
struct Envelope {
    success: bool,
    #[serde(default)]
    result: Vec<Statement>,
    #[serde(default)]
    errors: Vec<Failure>,
}

#[derive(Deserialize)]
struct Statement {
    success: bool,
    #[serde(default)]
    results: Vec<Map<String, Value>>,
    meta: Option<Metadata>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct Metadata {
    changes: Option<u64>,
}

#[derive(Deserialize)]
struct Failure {
    code: Option<u32>,
    message: Option<String>,
}

#[async_trait]
impl D1Binding for RestBinding {
    async fn query(&self, sql: &str, parameters: &[Value]) -> Result<BindingResult> {
        let path = [
            "accounts",
            &self.account_id,
            "d1",
            "database",
            &self.database_id,
            "query",
        ];
        let request = self
            .client
            .request(Method::POST, &path)
            .map_err(from_http)?
            .json(&Request {
                sql,
                params: parameters,
            });
        let response = send(request).await.map_err(from_http)?;
        let status = response.status();
        let payload: Envelope = json(response).await.map_err(|error| {
            if status.is_success() {
                from_http(error)
            } else {
                from_http(HttpError::Rejected(status.as_u16()))
            }
        })?;
        if !payload.success || !status.is_success() {
            let error = payload.errors.first();
            let message = error.and_then(|value| value.message.as_deref());
            let code = error
                .and_then(|value| value.code)
                .map(|value| value.to_string());
            return Err(failure(message, code, status.as_u16()));
        }
        let [statement] = <[Statement; 1]>::try_from(payload.result)
            .map_err(|_| from_http(HttpError::InvalidResponse))?;
        if !statement.success {
            return Err(failure(statement.error.as_deref(), None, status.as_u16()));
        }
        Ok(BindingResult {
            rows: statement.results,
            changes: statement.meta.and_then(|meta| meta.changes),
        })
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn from_http(error: HttpError) -> DatabaseError {
    let kind = match error {
        HttpError::InvalidRequest => ErrorKind::InvalidParameters,
        HttpError::InvalidResponse => ErrorKind::Decode,
        HttpError::Rejected(401 | 403) => ErrorKind::Connection,
        HttpError::Rejected(400..=499) => ErrorKind::Query,
        _ => ErrorKind::Connection,
    };
    DatabaseError::new(kind, None, Some(Box::new(error)))
}

fn failure(message: Option<&str>, code: Option<String>, status: u16) -> DatabaseError {
    let message = message.unwrap_or_default();
    let kind = if status == 401 || status == 403 || status >= 500 {
        ErrorKind::Connection
    } else if message.contains("UNIQUE constraint failed") {
        ErrorKind::UniqueViolation
    } else if message.contains("FOREIGN KEY constraint failed") {
        ErrorKind::ForeignKeyViolation
    } else if message.contains("NOT NULL constraint failed") {
        ErrorKind::NotNullViolation
    } else if message.contains("CHECK constraint failed") {
        ErrorKind::CheckViolation
    } else {
        ErrorKind::Query
    };
    DatabaseError::new(kind, code, None)
}
