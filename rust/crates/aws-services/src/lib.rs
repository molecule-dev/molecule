//! Signed AWS JSON services for translation and OCR.

mod textract;
mod translate;

use std::time::{Duration, SystemTime};

use aws_credential_types::Credentials;
use aws_sigv4::{
    http_request::{SignableBody, SignableRequest, SigningSettings, sign},
    sign::v4,
};
use http::{Method, Request, header};
use molecule_api::{
    http::{HttpClient, HttpError},
    secrets::SecretValue,
};
use molecule_api_http::{Fetch, ai_transport::secure_endpoint};
use serde::{Serialize, de::DeserializeOwned};
use url::Url;

pub use textract::Textract;
pub use translate::AmazonTranslate;

pub struct AwsCredentials {
    pub access_key_id: SecretValue,
    pub secret_access_key: SecretValue,
    pub session_token: Option<SecretValue>,
}

impl AwsCredentials {
    pub fn from_env() -> Result<Self, HttpError> {
        Ok(Self {
            access_key_id: SecretValue::new(
                std::env::var("AWS_ACCESS_KEY_ID").map_err(|_| HttpError::InvalidConfiguration)?,
            ),
            secret_access_key: SecretValue::new(
                std::env::var("AWS_SECRET_ACCESS_KEY")
                    .map_err(|_| HttpError::InvalidConfiguration)?,
            ),
            session_token: std::env::var("AWS_SESSION_TOKEN")
                .ok()
                .filter(|value| !value.is_empty())
                .map(SecretValue::new),
        })
    }
}

pub struct Config {
    pub region: String,
    pub endpoint: Option<String>,
    pub timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            region: "us-east-1".to_owned(),
            endpoint: None,
            timeout: Duration::from_secs(30),
        }
    }
}

impl Config {
    fn from_env(region: &'static str, endpoint: &'static str) -> Self {
        let config = Self::default();
        Self {
            region: std::env::var(region)
                .ok()
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    std::env::var("AWS_REGION")
                        .ok()
                        .filter(|value| !value.is_empty())
                })
                .or_else(|| {
                    std::env::var("AWS_DEFAULT_REGION")
                        .ok()
                        .filter(|value| !value.is_empty())
                })
                .unwrap_or(config.region),
            endpoint: std::env::var(endpoint)
                .ok()
                .filter(|value| !value.is_empty()),
            ..config
        }
    }
}

struct AwsJson {
    credentials: Credentials,
    region: String,
    endpoint: Url,
    service: &'static str,
    transport: Fetch,
}

impl AwsJson {
    fn new(
        service: &'static str,
        credentials: AwsCredentials,
        config: Config,
    ) -> Result<Self, HttpError> {
        if config.region.is_empty()
            || !config
                .region
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            || credentials.access_key_id.expose().is_empty()
            || credentials.secret_access_key.expose().is_empty()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let dns_suffix = if config.region.starts_with("cn-") {
            "amazonaws.com.cn"
        } else {
            "amazonaws.com"
        };
        let endpoint = config
            .endpoint
            .unwrap_or_else(|| format!("https://{service}.{}.{dns_suffix}", config.region));
        let endpoint = Url::parse(&endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint)
            || endpoint.host().is_none()
            || endpoint.query().is_some()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.fragment().is_some()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self {
            credentials: Credentials::new(
                credentials.access_key_id.expose(),
                credentials.secret_access_key.expose(),
                credentials
                    .session_token
                    .map(|token| token.expose().to_owned()),
                None,
                "molecule-config",
            ),
            region: config.region,
            endpoint,
            service,
            transport: Fetch::new(config.timeout)?,
        })
    }

    fn request(&self, target: &'static str, body: Vec<u8>) -> Result<Request<Vec<u8>>, HttpError> {
        let headers = [
            ("content-type", "application/x-amz-json-1.1"),
            ("x-amz-target", target),
        ];
        let identity = self.credentials.clone().into();
        let signing = v4::SigningParams::builder()
            .identity(&identity)
            .region(&self.region)
            .name(self.service)
            .time(SystemTime::now())
            .settings(SigningSettings::default())
            .build()
            .map_err(|_| HttpError::InvalidConfiguration)?
            .into();
        let signable = SignableRequest::new(
            "POST",
            self.endpoint.as_str(),
            headers.into_iter(),
            SignableBody::Bytes(&body),
        )
        .map_err(|_| HttpError::InvalidRequest)?;
        let (instructions, _) = sign(signable, &signing)
            .map_err(|_| HttpError::InvalidConfiguration)?
            .into_parts();
        let mut request = Request::builder()
            .method(Method::POST)
            .uri(self.endpoint.as_str())
            .header(header::CONTENT_TYPE, headers[0].1)
            .header("x-amz-target", target)
            .body(body)
            .map_err(|_| HttpError::InvalidRequest)?;
        instructions.apply_to_request_http1x(&mut request);
        if let Some(auth) = request.headers_mut().get_mut(header::AUTHORIZATION) {
            auth.set_sensitive(true);
        }
        Ok(request)
    }

    async fn call<T: DeserializeOwned>(
        &self,
        target: &'static str,
        data: &impl Serialize,
    ) -> Result<T, HttpError> {
        let body = serde_json::to_vec(data).map_err(|_| HttpError::InvalidRequest)?;
        let mut delay_ms = 80;
        loop {
            let request = self.request(target, body.clone())?;
            match self.transport.request(request, None).await {
                Err(HttpError::Rejected(429 | 500 | 502 | 503 | 504) | HttpError::Unavailable)
                    if delay_ms <= 160 =>
                {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    delay_ms *= 2;
                }
                Ok(response) => {
                    return serde_json::from_slice(response.body())
                        .map_err(|_| HttpError::InvalidResponse);
                }
                Err(error) => return Err(error),
            }
        }
    }
}
