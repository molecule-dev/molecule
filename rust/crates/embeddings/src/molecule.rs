use std::fmt;
use std::num::NonZeroUsize;
use std::ops::Range;
use std::time::Duration;

use async_trait::async_trait;
use http::{Method, header};
use molecule_api::embeddings::{Batch, Embedder, Options, Usage};
use molecule_api::http::HttpError;
use molecule_api_http::{ServiceClient, json, send};
use serde::{Deserialize, Serialize};
use url::{Host, Url};

use crate::{Result, add};

const DEFAULT_SERVICES_URL: &str = "https://api.molecule.dev/api/v1/services";
const MAX_INPUTS: usize = 256;
const MAX_INPUT_CHARS: usize = 32_000;
const MAX_BATCH_CHARS: usize = 400_000;

/// Hosted service URL, default model and dimensions, and per-request timeout.
pub struct MoleculeOptions {
    pub services_url: String,
    pub model: String,
    pub dimensions: Option<NonZeroUsize>,
    pub timeout: Duration,
}

impl Default for MoleculeOptions {
    fn default() -> Self {
        Self {
            services_url: DEFAULT_SERVICES_URL.to_owned(),
            model: "text-embedding-3-small".to_owned(),
            dimensions: None,
            timeout: Duration::from_secs(60),
        }
    }
}

/// A hosted error retains the service status and stable key without its raw response body.
#[derive(Debug)]
pub struct MoleculeError {
    error: HttpError,
    error_key: Option<String>,
}

impl MoleculeError {
    fn rejected(status: u16, error_key: Option<String>) -> Self {
        Self {
            error: HttpError::Rejected(status),
            error_key,
        }
    }

    /// HTTP status for a service refusal, including local key and input limit checks.
    pub fn status(&self) -> Option<u16> {
        match self.error {
            HttpError::Rejected(status) => Some(status),
            _ => None,
        }
    }

    /// A recognized service error key for localization or caller policy.
    pub fn error_key(&self) -> Option<&str> {
        self.error_key.as_deref()
    }
}

impl From<HttpError> for MoleculeError {
    fn from(error: HttpError) -> Self {
        Self {
            error,
            error_key: None,
        }
    }
}

impl fmt::Display for MoleculeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let guidance = match self.status() {
            Some(401) => "Check the project key and its broker or broker:embeddings scope.",
            Some(402) => "Check the project's included usage and billing configuration.",
            Some(413) => "Split long documents before embedding them.",
            Some(429) => "Slow down and retry after the service's rate limit resets.",
            Some(503) => "The service is temporarily paused. Retry after its requested delay.",
            _ => return self.error.fmt(formatter),
        };
        write!(formatter, "{}. {guidance}", self.error)
    }
}

impl std::error::Error for MoleculeError {}

/// The Molecule project service. Each request is limited by input count and UTF-16 length.
pub struct Molecule {
    http: ServiceClient,
    options: MoleculeOptions,
    authenticated: bool,
}

impl Molecule {
    /// Bind an explicit project key. Plain HTTP is permitted on local or private hosts.
    pub fn new(key: Option<&str>, options: MoleculeOptions) -> Result<Self> {
        let endpoint =
            Url::parse(&options.services_url).map_err(|_| HttpError::InvalidConfiguration)?;
        let private = match endpoint.host() {
            Some(Host::Ipv4(address)) => address.is_loopback() || address.is_private(),
            Some(Host::Ipv6(address)) => address.is_loopback(),
            Some(Host::Domain(host)) => host == "localhost" || host.ends_with(".docker.internal"),
            None => false,
        };
        if options.model.is_empty()
            || !(endpoint.scheme() == "https" || endpoint.scheme() == "http" && private)
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key
            .filter(|value| !value.is_empty())
            .map(|value| (header::AUTHORIZATION, format!("Bearer {value}")));
        let authenticated = credential.is_some();
        let http = ServiceClient::new(endpoint.as_str(), credential, options.timeout)?;
        Ok(Self {
            http,
            options,
            authenticated,
        })
    }

    /// Resolve the Molecule project key and hosted services URL.
    pub fn from_env() -> Result<Self> {
        let key = std::env::var("MOLECULE_API_KEY").ok();
        let mut options = MoleculeOptions::default();
        if let Ok(url) = std::env::var("MOLECULE_SERVICES_URL") {
            options.services_url = url;
        }
        Self::new(key.as_deref(), options)
    }

    /// Embed texts and preserve hosted service refusal details for application error handling.
    pub async fn embed_text(
        &self,
        inputs: &[String],
        options: Options,
    ) -> std::result::Result<Batch, MoleculeError> {
        if !self.authenticated {
            return Err(MoleculeError::rejected(
                401,
                Some("hostedServices.error.tokenInvalid".to_owned()),
            ));
        }
        let model = options.model.as_deref().unwrap_or(&self.options.model);
        if model.is_empty() {
            return Err(HttpError::InvalidRequest.into());
        }
        let dimensions = options.dimensions.or(self.options.dimensions);
        let mut batch = Batch {
            embeddings: Vec::new(),
            model: model.to_owned(),
            usage: Usage::default(),
        };
        for range in batches(inputs)? {
            let body = Request {
                input: &inputs[range],
                model,
                dimensions,
            };
            let response = send(
                self.http
                    .request(Method::POST, &["embeddings", "embed"])?
                    .json(&body),
            )
            .await?;
            let status = response.status();
            if !status.is_success() {
                let key = json::<ErrorReply>(response)
                    .await
                    .ok()
                    .and_then(|refusal| refusal.error_key)
                    .filter(|key| is_service_key(key));
                return Err(MoleculeError::rejected(status.as_u16(), key));
            }
            let reply: Batch = json(response).await?;
            if reply.model.is_empty() {
                return Err(HttpError::InvalidResponse.into());
            }
            add(
                &mut batch,
                reply.embeddings,
                body.input.len(),
                dimensions,
                reply.usage.prompt_tokens,
                reply.usage.total_tokens,
            )?;
            batch.model = reply.model;
        }
        Ok(batch)
    }
}

#[async_trait]
impl Embedder for Molecule {
    fn name(&self) -> &'static str {
        "molecule"
    }

    async fn embed(&self, inputs: &[String], options: Options) -> Result<Batch> {
        self.embed_text(inputs, options)
            .await
            .map_err(|error| error.error)
    }
}

#[derive(Serialize)]
struct Request<'a> {
    input: &'a [String],
    model: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    dimensions: Option<NonZeroUsize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorReply {
    error_key: Option<String>,
}

fn is_service_key(key: &str) -> bool {
    key.len() <= 100
        && ["broker.error.", "hostedServices.error."]
            .iter()
            .filter_map(|prefix| key.strip_prefix(prefix))
            .any(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}

fn batches(inputs: &[String]) -> std::result::Result<Vec<Range<usize>>, MoleculeError> {
    let mut groups = Vec::new();
    let mut start = 0;
    let mut chars = 0;
    for (index, input) in inputs.iter().enumerate() {
        let length = input.encode_utf16().count();
        if length > MAX_INPUT_CHARS {
            return Err(MoleculeError::rejected(
                413,
                Some("hostedServices.error.inputTooLarge".to_owned()),
            ));
        }
        if index - start == MAX_INPUTS || chars + length > MAX_BATCH_CHARS {
            groups.push(start..index);
            start = index;
            chars = 0;
        }
        chars += length;
    }
    if start < inputs.len() {
        groups.push(start..inputs.len());
    }
    Ok(groups)
}
