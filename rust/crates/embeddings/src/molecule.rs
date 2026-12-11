use std::fmt;
use std::num::NonZeroUsize;
use std::time::Duration;

use async_trait::async_trait;
use molecule_api::embeddings::{Batch, Embedder, Options, Usage};
use molecule_api::http::{HttpError, ServiceError};
use molecule_api::secrets::Definitions;
use molecule_api_http::hosted_services::{
    DEFAULT_SERVICES_URL, GatewayConfig, HostedClient, project_key_definition,
};
use serde::Serialize;
use serde_json::Value;
use url::Url;

use crate::{Result, add, token_count};

const MAX_RESPONSE_BYTES: usize = 64_000_000;
const MISSING_KEY: &str = "hostedServices.error.tokenInvalid";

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
pub struct MoleculeError(ServiceError);

impl MoleculeError {
    fn rejected(status: u16, error_key: &'static str) -> Self {
        Self(ServiceError::refused(status, Some(error_key)))
    }

    fn invalid_response(key: &'static str) -> Self {
        Self(ServiceError {
            kind: HttpError::InvalidResponse,
            error_key: Some(key.to_owned()),
            retry_after_seconds: None,
        })
    }

    /// HTTP status for a service refusal, including local key and input limit checks.
    pub fn status(&self) -> Option<u16> {
        match self.0.kind {
            HttpError::Rejected(status) => Some(status),
            HttpError::InvalidResponse | HttpError::Unavailable | HttpError::TimedOut => Some(502),
            _ => None,
        }
    }

    /// A recognized service error key for localization or caller policy.
    pub fn error_key(&self) -> Option<&str> {
        self.0.error_key.as_deref()
    }

    /// Delay from the service's Retry-After header, rounded up to seconds.
    pub fn retry_after_seconds(&self) -> Option<u64> {
        self.0.retry_after_seconds
    }
}

impl From<HttpError> for MoleculeError {
    fn from(error: HttpError) -> Self {
        Self(error.into())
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
            _ => return self.0.fmt(formatter),
        };
        write!(formatter, "{}. {guidance}", self.0)
    }
}

impl std::error::Error for MoleculeError {}

/// The Molecule project service. Each request is limited by input count and UTF-16 length.
pub struct Molecule {
    http: HostedClient,
    options: MoleculeOptions,
}

impl Molecule {
    /// Maximum number of inputs in one service request.
    pub const MAX_INPUTS_PER_REQUEST: usize = 256;
    /// Maximum size of a single input, measured in UTF-16 code units.
    pub const MAX_CHARS_PER_INPUT: usize = 32_000;
    /// Maximum combined size of a service request, measured in UTF-16 code units.
    pub const MAX_CHARS_PER_REQUEST: usize = 400_000;

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(project_key_definition());
    }

    /// Bind an explicit project key. Plain HTTP is permitted on local or private hosts.
    pub fn new(key: Option<&str>, options: MoleculeOptions) -> Result<Self> {
        let endpoint =
            Url::parse(&options.services_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if options.model.is_empty() || endpoint.query().is_some() {
            return Err(HttpError::InvalidConfiguration);
        }
        let http = HostedClient::new(
            key,
            GatewayConfig {
                services_url: endpoint.as_str().to_owned(),
                timeout: options.timeout,
            },
        )?;
        Ok(Self { http, options })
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

    /// Split texts into borrowed, ordered batches after validating every input.
    pub fn batch_inputs(inputs: &[String]) -> std::result::Result<Vec<&[String]>, MoleculeError> {
        let mut groups = Vec::new();
        let mut start = 0;
        let mut chars = 0;
        for (index, input) in inputs.iter().enumerate() {
            let length = input.encode_utf16().count();
            if length > Self::MAX_CHARS_PER_INPUT {
                return Err(MoleculeError::rejected(
                    413,
                    "hostedServices.error.inputTooLarge",
                ));
            }
            if index - start == Self::MAX_INPUTS_PER_REQUEST
                || chars + length > Self::MAX_CHARS_PER_REQUEST
            {
                groups.push(&inputs[start..index]);
                start = index;
                chars = 0;
            }
            chars += length;
        }
        if start < inputs.len() {
            groups.push(&inputs[start..]);
        }
        Ok(groups)
    }

    /// Embed texts and preserve hosted service refusal details for application error handling.
    pub async fn embed_text(
        &self,
        inputs: &[String],
        options: Options,
    ) -> std::result::Result<Batch, MoleculeError> {
        if !self.http.has_project_key() {
            return Err(MoleculeError::rejected(401, MISSING_KEY));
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
        for input in Self::batch_inputs(inputs)? {
            let body = Request {
                input,
                model,
                dimensions,
            };
            let mut reply: Value = self
                .http
                .post_with_error_key_filter(
                    "embeddings",
                    "embed",
                    &body,
                    MISSING_KEY,
                    MAX_RESPONSE_BYTES,
                    public_error_key,
                )
                .await
                .map_err(MoleculeError)?;
            let fields = reply.as_object_mut().ok_or_else(|| {
                MoleculeError::invalid_response("hostedServices.error.upstreamFailed")
            })?;
            let invalid_vectors =
                || MoleculeError::invalid_response("hostedServices.error.invalidResponse");
            let vectors = serde_json::from_value(fields.remove("embeddings").unwrap_or_default())
                .map_err(|_| invalid_vectors())?;
            let usage = fields.get("usage").unwrap_or(&Value::Null);
            add(
                &mut batch,
                vectors,
                body.input.len(),
                dimensions,
                token_count(&usage["promptTokens"]),
                token_count(&usage["totalTokens"]),
            )
            .map_err(|_| invalid_vectors())?;
            batch.model = fields
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or(model)
                .to_owned();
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
            .map_err(|error| error.0.kind)
    }
}

#[derive(Serialize)]
struct Request<'a> {
    input: &'a [String],
    model: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    dimensions: Option<NonZeroUsize>,
}

fn public_error_key(value: &str) -> bool {
    matches!(
        value,
        "hostedServices.error.invalidInput"
            | "hostedServices.error.inputTooLarge"
            | "hostedServices.error.tokenInvalid"
            | "hostedServices.error.invalidResponse"
            | "broker.error.capacityPaused"
            | "broker.error.budgetExceeded"
            | "broker.error.rateLimited"
            | "broker.error.disabled"
            | "broker.error.scopeInsufficient"
    )
}
