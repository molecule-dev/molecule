//! S3-backed uploads and immutable static-site deployments.

use std::fmt;
use std::num::NonZeroU32;
use std::time::Duration;

use aws_sdk_s3::Client;
use aws_sdk_s3::config::{
    Credentials, Region, RequestChecksumCalculation, ResponseChecksumValidation,
    retry::RetryConfig, timeout::TimeoutConfig,
};
use aws_smithy_http_client::pool::{Client as HttpClient, ConnectionPool};
use aws_smithy_http_client::proxy::ProxyConfig;
use aws_smithy_http_client::tls::{Provider, rustls_provider::CryptoMode};
use url::Url;

mod bucket;
mod deploy;
mod storage;
mod upload;

pub use bucket::{BucketProtection, BucketVersioning, ObjectLock, ProtectionCheck, RetentionMode};
pub use deploy::{DEFAULT_SITE_PREFIX, StaticSite, content_type_for};
pub use upload::{FileHead, ObjectRetention, UploadOptions, Uploads};

/// Endpoint and credentials supplied to an S3-compatible client.
pub struct Connection {
    pub endpoint: Option<Url>,
    pub region: String,
    pub credentials: Credentials,
    pub force_path_style: bool,
}

/// Connection time limits and retry policy for a scoped S3 client.
#[derive(Clone, Copy, Debug)]
pub struct ConnectionOptions {
    /// Time allowed to establish the connection.
    pub connect_timeout: Duration,
    /// Time allowed for an initial response.
    pub read_timeout: Duration,
    /// Total number of attempts for retryable operations.
    pub max_attempts: NonZeroU32,
}

impl Default for ConnectionOptions {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(10),
            read_timeout: Duration::from_secs(60),
            max_attempts: NonZeroU32::new(3).expect("positive default retry limit"),
        }
    }
}

/// Redacted errors from S3 configuration and object operations.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum S3Error {
    InvalidConfiguration,
    InvalidKey,
    Conflict,
    Unavailable,
}

impl fmt::Display for S3Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidConfiguration => "invalid S3 configuration",
            Self::InvalidKey => "invalid key for the S3 namespace",
            Self::Conflict => "S3 object already exists",
            Self::Unavailable => "S3 storage unavailable",
        })
    }
}

impl std::error::Error for S3Error {}

type Result<T> = std::result::Result<T, S3Error>;

impl Connection {
    /// Create a client with environment proxy support and S3-compatible checksums.
    pub fn open(self) -> Result<Client> {
        self.open_with(ConnectionOptions::default())
    }

    /// Create a client with explicit time limits and retry policy.
    pub fn open_with(self, options: ConnectionOptions) -> Result<Client> {
        if self.region.trim().is_empty()
            || self.endpoint.as_ref().is_some_and(|url| !http_url(url))
            || options.connect_timeout.is_zero()
            || options.read_timeout.is_zero()
        {
            return Err(S3Error::InvalidConfiguration);
        }
        tokio::runtime::Handle::try_current().map_err(|_| S3Error::InvalidConfiguration)?;
        let pool = ConnectionPool::builder()
            .proxy_config(ProxyConfig::from_env())
            .tls_provider(Provider::Rustls(CryptoMode::AwsLc))
            .build_https()
            .map_err(|_| S3Error::InvalidConfiguration)?;
        let http = HttpClient::new(&pool).map_err(|_| S3Error::InvalidConfiguration)?;
        let mut config = aws_sdk_s3::Config::builder()
            .behavior_version_latest()
            .region(Region::new(self.region))
            .credentials_provider(self.credentials)
            .force_path_style(self.force_path_style)
            .http_client(http)
            .request_checksum_calculation(RequestChecksumCalculation::WhenRequired)
            .response_checksum_validation(ResponseChecksumValidation::WhenRequired)
            .retry_config(RetryConfig::standard().with_max_attempts(options.max_attempts.get()))
            .timeout_config(
                TimeoutConfig::builder()
                    .connect_timeout(options.connect_timeout)
                    .read_timeout(options.read_timeout)
                    .build(),
            );
        if let Some(endpoint) = self.endpoint {
            config = config.endpoint_url(endpoint.as_str());
        }
        Ok(Client::from_conf(config.build()))
    }
}

fn http_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

fn credentials(
    access: Option<String>,
    secret: Option<String>,
    token: Option<String>,
) -> Result<Credentials> {
    let access = access
        .filter(|value| !value.is_empty())
        .ok_or(S3Error::InvalidConfiguration)?;
    let secret = secret
        .filter(|value| !value.is_empty())
        .ok_or(S3Error::InvalidConfiguration)?;
    Ok(Credentials::new(
        access,
        secret,
        token,
        None,
        "molecule-s3-environment",
    ))
}

fn endpoint(value: Option<String>) -> Result<Option<Url>> {
    value
        .map(|value| Url::parse(&value).map_err(|_| S3Error::InvalidConfiguration))
        .transpose()
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}
