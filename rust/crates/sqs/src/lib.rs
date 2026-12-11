//! Amazon SQS queues with provider-owned receipts and optional name scoping.

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use aws_config::{
    default_provider::credentials::DefaultCredentialsChain, provider_config::ProviderConfig,
};
use aws_credential_types::provider::{ProvideCredentials, future};
use aws_sdk_sqs::Client;
use aws_sdk_sqs::config::{
    Credentials, Region, SharedHttpClient, retry::RetryConfig, timeout::TimeoutConfig,
};
use aws_sdk_sqs::types::QueueAttributeName;
use aws_smithy_http_client::pool::{Client as HttpClient, ConnectionPool};
use aws_smithy_http_client::proxy::ProxyConfig;
use aws_smithy_http_client::tls::{Provider, rustls_provider::CryptoMode};
pub use molecule_api::queue::{
    Attribute, CreateOptions, DeadLetterQueue, Delivery, Message, Queue, QueueClient,
    QueueClientError, QueueError, QueueFuture, QueueName, QueueProvider, ReceiveOptions,
    SubscribeConfig, Subscription, subscribe, subscribe_with_config,
};
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use serde_json::json;
use tokio::sync::OnceCell;
use url::Url;

mod queue;
use queue::SqsQueue;

type Result<T> = std::result::Result<T, QueueError>;

/// Register the public AWS configuration metadata for the queue bond.
pub fn register_secrets(definitions: &Definitions) {
    let mut region = Definition::required(
        "AWS_REGION",
        "AWS region — The AWS region your resources live in.",
    );
    region.example = Some("us-east-1".to_owned());
    region.default = Some(SecretValue::new("us-east-1"));
    definitions.register(region);

    let mut key = Definition::required(
        "AWS_ACCESS_KEY_ID",
        "AWS access key ID — Create an IAM user with the needed policy (SES/S3/SQS) and create an access key under Security credentials.",
    );
    key.help_url = Some("https://console.aws.amazon.com/iam/".to_owned());
    key.example = Some("AKIA...".to_owned());
    definitions.register(key);

    let mut secret = Definition::required(
        "AWS_SECRET_ACCESS_KEY",
        "AWS secret access key — Shown once when creating the IAM access key — store it immediately.",
    );
    secret.help_url = Some("https://console.aws.amazon.com/iam/".to_owned());
    definitions.register(secret);

    let mut endpoint = Definition::required(
        "SQS_ENDPOINT",
        "SQS endpoint override — Only for LocalStack or a custom SQS-compatible endpoint. Leave unset for real AWS — queues are addressed by NAME (the queue must exist, or pass { autoCreateQueues: true } to createProvider()).",
    );
    endpoint.required = false;
    endpoint.example = Some("http://localhost:4566".to_owned());
    definitions.register(endpoint);
}

/// Queue access policy for a particular SQS client.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SqsOptions {
    /// Create a queue only when a name lookup reports that it is missing.
    pub auto_create: bool,
    /// Restrict every lookup and listing to names with this prefix.
    pub queue_prefix: Option<String>,
}

/// Programmatic configuration for creating an SQS queue provider.
#[derive(Clone, Default)]
pub struct SqsConfig {
    /// AWS region (falls back to `AWS_REGION`, then `"us-east-1"`).
    pub region: Option<String>,
    /// Optional explicit AWS access key ID (used when paired with `secret_access_key`).
    pub access_key_id: Option<String>,
    /// Optional explicit AWS secret access key (used when paired with `access_key_id`).
    pub secret_access_key: Option<String>,
    /// Optional custom SQS endpoint URL (falls back to `SQS_ENDPOINT`).
    pub endpoint: Option<String>,
    /// Create a queue automatically when `GetQueueUrl` reports `QueueDoesNotExist`.
    pub auto_create: bool,
    /// Restrict every lookup and listing to names with this prefix.
    pub queue_prefix: Option<String>,
}

impl fmt::Debug for SqsConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SqsConfig")
            .field("region", &self.region)
            .field(
                "access_key_id",
                &self.access_key_id.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "secret_access_key",
                &self.secret_access_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field("endpoint", &self.endpoint)
            .field("auto_create", &self.auto_create)
            .field("queue_prefix", &self.queue_prefix)
            .finish()
    }
}

/// Default SQS subscription long-poll wait (20 s) and error backoff (5 s),
/// matching `@molecule/api-queue-sqs`.
pub const DEFAULT_SUBSCRIBE_CONFIG: SubscribeConfig = SubscribeConfig {
    default_wait: Duration::from_secs(20),
    empty_poll_delay: Duration::from_millis(25),
    error_backoff: Duration::from_secs(5),
};

/// A queue provider backed by the official AWS SQS SDK.
pub struct Sqs {
    client: Client,
    options: SqsOptions,
    subscribe_config: SubscribeConfig,
    urls: RwLock<HashMap<String, String>>,
    closed: Arc<AtomicBool>,
}

impl Sqs {
    /// Use a configured AWS client with an explicit queue access policy.
    pub fn new(client: Client, options: SqsOptions) -> Result<Self> {
        if options
            .queue_prefix
            .as_deref()
            .is_some_and(|prefix| !valid_name(prefix))
        {
            return Err(QueueError::InvalidName);
        }
        Ok(Self {
            client,
            options,
            subscribe_config: DEFAULT_SUBSCRIBE_CONFIG,
            urls: RwLock::new(HashMap::new()),
            closed: Arc::new(AtomicBool::new(false)),
        })
    }

    /// Override the default long-poll wait, empty-poll delay, and error backoff used for
    /// subscriptions created from this SQS provider. `default_wait` must not exceed SQS's
    /// 20-second `WaitTimeSeconds` maximum.
    pub fn with_subscribe_config(mut self, config: SubscribeConfig) -> Result<Self> {
        queue::seconds(config.default_wait, 20)?;
        self.subscribe_config = config;
        Ok(self)
    }

    /// Return the configured subscription long-poll and backoff defaults for this provider.
    pub fn subscribe_config(&self) -> SubscribeConfig {
        self.subscribe_config
    }

    /// Create an SQS provider from explicit configuration, falling back to environment variables.
    pub fn from_config(config: SqsConfig) -> Result<Self> {
        let region = config
            .region
            .or_else(|| std::env::var("AWS_REGION").ok())
            .unwrap_or_else(|| "us-east-1".to_owned());
        if region.is_empty() {
            return Err(QueueError::Unavailable);
        }
        let endpoint = config
            .endpoint
            .or_else(|| std::env::var("SQS_ENDPOINT").ok())
            .filter(|value| !value.is_empty());
        if endpoint
            .as_deref()
            .is_some_and(|url| parse_url(url).is_none())
        {
            return Err(QueueError::Unavailable);
        }
        let static_credentials = match (
            config.access_key_id.filter(|v| !v.is_empty()),
            config.secret_access_key.filter(|v| !v.is_empty()),
        ) {
            (Some(key), Some(secret)) => {
                Some(Credentials::new(key, secret, None, None, "sqs-config"))
            }
            _ => None,
        };
        let options = SqsOptions {
            auto_create: config.auto_create,
            queue_prefix: config.queue_prefix,
        };
        Self::new(
            configure_client(
                region,
                endpoint.as_deref(),
                static_credentials,
                ProxyConfig::from_env(),
            )?,
            options,
        )
    }

    /// Use the standard AWS credential chain and optional SQS_ENDPOINT override.
    /// AWS_REGION defaults to us-east-1. Credential lookup waits for the first request.
    pub fn from_environment(options: SqsOptions) -> Result<Self> {
        Self::from_config(SqsConfig {
            auto_create: options.auto_create,
            queue_prefix: options.queue_prefix,
            ..SqsConfig::default()
        })
    }

    fn cached_url(&self, name: &str) -> Option<String> {
        self.urls
            .read()
            .ok()
            .and_then(|cache| cache.get(name).cloned())
    }

    fn cache_url(&self, name: &str, url: &str) {
        if let Ok(mut cache) = self.urls.write() {
            cache.insert(name.to_owned(), url.to_owned());
        }
    }

    fn evict_url(&self, name: &str) {
        if let Ok(mut cache) = self.urls.write() {
            cache.remove(name);
        }
    }

    /// Explicitly provision a permitted queue, even when lookup-only mode is enabled.
    pub async fn create_queue(&self, name: QueueName) -> Result<Arc<dyn Queue>> {
        self.open_queue(name, true).await
    }

    /// List permitted queues visible to this SQS provider.
    pub async fn list_queues(&self) -> Result<Vec<QueueName>> {
        self.list_queues_inner().await
    }

    /// Delete a permitted queue if it exists and evict its cached URL.
    pub async fn delete_queue(&self, name: QueueName) -> Result<()> {
        self.delete_queue_inner(name).await
    }

    /// Verify connectivity to SQS with a bounded `ListQueues` call.
    pub async fn ping(&self) -> Result<()> {
        self.ping_inner().await
    }

    /// Mark this provider and its leased queue handles closed and clear cached URLs.
    pub async fn close(&self) -> Result<()> {
        self.close_inner()
    }

    /// Subscribe to a named queue using this provider's configured long-poll and backoff defaults.
    pub async fn subscribe(
        &self,
        name: QueueName,
        options: ReceiveOptions,
        handler: impl for<'a> Fn(&'a Delivery) -> QueueFuture<'a, ()> + Send + Sync + 'static,
    ) -> Result<Subscription> {
        self.subscribe_with_config(name, options, self.subscribe_config, handler)
            .await
    }

    /// Subscribe to a named queue using explicit long-poll and backoff settings.
    pub async fn subscribe_with_config(
        &self,
        name: QueueName,
        options: ReceiveOptions,
        config: SubscribeConfig,
        handler: impl for<'a> Fn(&'a Delivery) -> QueueFuture<'a, ()> + Send + Sync + 'static,
    ) -> Result<Subscription> {
        queue::seconds(config.default_wait, 20)?;
        if !options.wait.is_zero() {
            queue::seconds(options.wait, 20)?;
        }
        let queue = self.open_queue(name, self.options.auto_create).await?;
        Ok(subscribe_with_config(queue, options, config, handler))
    }

    async fn list_queues_inner(&self) -> Result<Vec<QueueName>> {
        check_open(&self.closed)?;
        let mut names = Vec::new();
        let mut token = None;
        loop {
            let page = self
                .client
                .list_queues()
                .set_queue_name_prefix(self.options.queue_prefix.clone())
                .set_next_token(token.clone())
                .max_results(1000)
                .send()
                .await
                .map_err(|_| QueueError::Unavailable)?;
            for url in page.queue_urls() {
                let url = parse_url(url).ok_or(QueueError::Unavailable)?;
                let name = last_segment(&url).ok_or(QueueError::Unavailable)?;
                if self.permitted(name) {
                    names.push(QueueName::new(name)?);
                }
            }
            let Some(next) = page.next_token() else {
                break;
            };
            if token.as_deref() == Some(next) {
                return Err(QueueError::Unavailable);
            }
            token = Some(next.to_owned());
        }
        names.sort();
        names.dedup();
        Ok(names)
    }

    async fn delete_queue_inner(&self, name: QueueName) -> Result<()> {
        if let Some(url) = self.lookup(&name, false).await? {
            match self.client.delete_queue().queue_url(url).send().await {
                Ok(_) => {
                    self.evict_url(name.as_str());
                }
                Err(error)
                    if error
                        .as_service_error()
                        .is_some_and(|service| service.is_queue_does_not_exist()) =>
                {
                    self.evict_url(name.as_str());
                }
                Err(_) => return Err(QueueError::Unavailable),
            }
        }
        Ok(())
    }

    async fn ping_inner(&self) -> Result<()> {
        check_open(&self.closed)?;
        self.client
            .list_queues()
            .set_queue_name_prefix(self.options.queue_prefix.clone())
            .max_results(1)
            .send()
            .await
            .map_err(|_| QueueError::Unavailable)?;
        Ok(())
    }

    fn close_inner(&self) -> Result<()> {
        self.closed.store(true, Ordering::Release);
        if let Ok(mut cache) = self.urls.write() {
            cache.clear();
        }
        Ok(())
    }

    async fn open_queue(&self, name: QueueName, allow_create: bool) -> Result<Arc<dyn Queue>> {
        let url = self
            .lookup(&name, allow_create)
            .await?
            .ok_or(QueueError::Unavailable)?;
        Ok(self.queue_handle(name, url))
    }

    fn queue_handle(&self, name: QueueName, url: String) -> Arc<dyn Queue> {
        Arc::new(SqsQueue {
            client: self.client.clone(),
            closed: self.closed.clone(),
            name,
            url: url.into(),
        })
    }

    async fn provision(&self, name: QueueName, options: CreateOptions) -> Result<Arc<dyn Queue>> {
        check_open(&self.closed)?;
        if !self.permitted(name.as_str()) {
            return Err(QueueError::InvalidName);
        }
        let mut attributes = queue_attributes(&name, &options)?;
        if let Some(dead_letter) = options.dead_letter_queue {
            if !self.permitted(dead_letter.name.as_str())
                || dead_letter.name == name
                || dead_letter.name.as_str().ends_with(".fifo") != name.as_str().ends_with(".fifo")
            {
                return Err(QueueError::InvalidName);
            }
            let target = self
                .lookup(&dead_letter.name, false)
                .await?
                .ok_or(QueueError::Unavailable)?;
            let response = self
                .client
                .get_queue_attributes()
                .queue_url(target)
                .attribute_names(QueueAttributeName::QueueArn)
                .send()
                .await
                .map_err(|_| QueueError::Unavailable)?;
            let arn = response
                .attributes()
                .and_then(|attributes| attributes.get(&QueueAttributeName::QueueArn))
                .ok_or(QueueError::Unavailable)?;
            if arn.rsplit(':').next() != Some(dead_letter.name.as_str()) {
                return Err(QueueError::Unavailable);
            }
            attributes.insert(
                QueueAttributeName::RedrivePolicy,
                json!({
                    "deadLetterTargetArn":arn,
                    "maxReceiveCount":dead_letter.max_receive_count.get()
                })
                .to_string(),
            );
        }
        let created = self
            .client
            .create_queue()
            .queue_name(name.as_str())
            .set_attributes((!attributes.is_empty()).then_some(attributes))
            .send()
            .await
            .map_err(|_| QueueError::Unavailable)?;
        let url = queue_url(created.queue_url(), &name)?;
        self.cache_url(name.as_str(), &url);
        // Newly created queues may reject operations until they have propagated.
        tokio::time::sleep(Duration::from_secs(1)).await;
        Ok(self.queue_handle(name, url))
    }

    fn permitted(&self, name: &str) -> bool {
        valid_name(name)
            && self
                .options
                .queue_prefix
                .as_deref()
                .is_none_or(|prefix| name.starts_with(prefix))
    }

    async fn lookup(&self, name: &QueueName, allow_create: bool) -> Result<Option<String>> {
        check_open(&self.closed)?;
        if !self.permitted(name.as_str()) {
            return Err(QueueError::InvalidName);
        }
        if let Some(url) = self.cached_url(name.as_str()) {
            return Ok(Some(url));
        }
        match self
            .client
            .get_queue_url()
            .queue_name(name.as_str())
            .send()
            .await
        {
            Ok(response) => {
                let url = queue_url(response.queue_url(), name)?;
                self.cache_url(name.as_str(), &url);
                Ok(Some(url))
            }
            Err(error)
                if error
                    .as_service_error()
                    .is_some_and(|service| service.is_queue_does_not_exist()) =>
            {
                if allow_create {
                    let mut request = self.client.create_queue().queue_name(name.as_str());
                    if name.as_str().ends_with(".fifo") {
                        request = request.attributes(QueueAttributeName::FifoQueue, "true");
                    }
                    let created = request.send().await.map_err(|_| QueueError::Unavailable)?;
                    let url = queue_url(created.queue_url(), name)?;
                    self.cache_url(name.as_str(), &url);
                    // SQS may reject operations during the first second after creation.
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    Ok(Some(url))
                } else {
                    Ok(None)
                }
            }
            Err(_) => Err(QueueError::Unavailable),
        }
    }
}

/// Creates an AWS SQS queue provider from programmatic configuration.
pub fn create_provider(config: SqsConfig) -> Result<Sqs> {
    Sqs::from_config(config)
}

fn queue_attributes(
    name: &QueueName,
    options: &CreateOptions,
) -> Result<HashMap<QueueAttributeName, String>> {
    let fifo = name.as_str().ends_with(".fifo");
    if options.fifo.is_some_and(|configured| configured != fifo) {
        return Err(QueueError::UnsupportedOption);
    }
    let mut attributes = HashMap::new();
    if fifo {
        attributes.insert(QueueAttributeName::FifoQueue, "true".to_owned());
    }
    for (attribute, value, min, max) in [
        (
            QueueAttributeName::VisibilityTimeout,
            options.visibility_timeout,
            0,
            43_200,
        ),
        (
            QueueAttributeName::MessageRetentionPeriod,
            options.message_retention_seconds,
            60,
            1_209_600,
        ),
        (
            QueueAttributeName::MaximumMessageSize,
            options.max_message_size.map(std::num::NonZeroU32::get),
            1_024,
            1_048_576,
        ),
    ] {
        if let Some(value) = value {
            if !(min..=max).contains(&value) {
                return Err(QueueError::UnsupportedOption);
            }
            attributes.insert(attribute, value.to_string());
        }
    }
    Ok(attributes)
}

fn configure_client(
    region: String,
    endpoint: Option<&str>,
    credentials: Option<Credentials>,
    proxy: ProxyConfig,
) -> Result<Client> {
    tokio::runtime::Handle::try_current().map_err(|_| QueueError::Unavailable)?;
    let pool = ConnectionPool::builder()
        .proxy_config(proxy)
        .tls_provider(Provider::Rustls(CryptoMode::AwsLc))
        .build_https()
        .map_err(|_| QueueError::Unavailable)?;
    let http = SharedHttpClient::new(HttpClient::new(&pool).map_err(|_| QueueError::Unavailable)?);
    let region = Region::new(region);
    let mut config = aws_sdk_sqs::Config::builder()
        .behavior_version_latest()
        .region(region.clone())
        .http_client(http.clone())
        .retry_config(RetryConfig::standard().with_max_attempts(3))
        .timeout_config(
            TimeoutConfig::builder()
                .connect_timeout(Duration::from_secs(5))
                .operation_attempt_timeout(Duration::from_secs(25))
                .operation_timeout(Duration::from_secs(60))
                .build(),
        );
    if let Some(credentials) = credentials {
        config = config.credentials_provider(credentials);
    } else {
        config = config.credentials_provider(DeferredCredentials {
            region,
            http,
            provider: OnceCell::new(),
        });
    }
    if let Some(endpoint) = endpoint {
        config = config.endpoint_url(endpoint);
    }
    Ok(Client::from_conf(config.build()))
}

#[derive(Debug)]
struct DeferredCredentials {
    region: Region,
    http: SharedHttpClient,
    provider: OnceCell<DefaultCredentialsChain>,
}

impl ProvideCredentials for DeferredCredentials {
    fn provide_credentials<'a>(&'a self) -> future::ProvideCredentials<'a>
    where
        Self: 'a,
    {
        future::ProvideCredentials::new(async {
            let provider = self
                .provider
                .get_or_init(|| {
                    DefaultCredentialsChain::builder()
                        .configure(
                            ProviderConfig::without_region().with_http_client(self.http.clone()),
                        )
                        .region(self.region.clone())
                        .build()
                })
                .await;
            provider.provide_credentials().await
        })
    }

    fn fallback_on_interrupt(&self) -> Option<Credentials> {
        self.provider
            .get()
            .and_then(ProvideCredentials::fallback_on_interrupt)
    }
}

impl QueueProvider for Sqs {
    fn queue(&self, name: QueueName) -> QueueFuture<'_, Arc<dyn Queue>> {
        Box::pin(self.open_queue(name, self.options.auto_create))
    }

    fn create_queue(
        &self,
        name: QueueName,
        options: CreateOptions,
    ) -> QueueFuture<'_, Arc<dyn Queue>> {
        if options == CreateOptions::default() {
            Box::pin(Sqs::create_queue(self, name))
        } else {
            Box::pin(self.provision(name, options))
        }
    }

    fn list_queues(&self) -> QueueFuture<'_, Vec<QueueName>> {
        Box::pin(self.list_queues_inner())
    }

    fn delete_queue(&self, name: QueueName) -> QueueFuture<'_, ()> {
        Box::pin(self.delete_queue_inner(name))
    }

    fn ping(&self) -> QueueFuture<'_, ()> {
        Box::pin(self.ping_inner())
    }

    fn close(&self) -> QueueFuture<'_, ()> {
        Box::pin(async { self.close_inner() })
    }
}

fn check_open(closed: &AtomicBool) -> Result<()> {
    if closed.load(Ordering::Acquire) {
        return Err(QueueError::Closed);
    }
    Ok(())
}

fn valid_name(name: &str) -> bool {
    let base = name.strip_suffix(".fifo").unwrap_or(name);
    name.len() <= 80
        && !base.is_empty()
        && base
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn parse_url(input: &str) -> Option<Url> {
    let url = Url::parse(input).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

fn last_segment(url: &Url) -> Option<&str> {
    url.path_segments()?
        .next_back()
        .filter(|name| !name.is_empty())
}

fn queue_url(url: Option<&str>, name: &QueueName) -> Result<String> {
    let url = url.and_then(parse_url).ok_or(QueueError::Unavailable)?;
    if last_segment(&url) != Some(name.as_str()) {
        return Err(QueueError::InvalidName);
    }
    Ok(url.into())
}
