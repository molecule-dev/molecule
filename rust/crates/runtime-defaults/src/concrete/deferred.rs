//! Lazy/deferred concrete provider wrappers so applications can boot cleanly before every
//! optional credential is populated, surfacing actionable provider errors on first use rather than
//! silently falling back in production or blocking startup.

use std::{
    future::Future,
    num::NonZeroUsize,
    pin::Pin,
    sync::{Arc, OnceLock},
    time::Duration,
};

use axum::http::HeaderMap;
use molecule_api::{
    ai::{AiProvider, Chat, ChatError, ChatStream},
    ai_speech::{
        AudioStream, SpeechParams, SpeechProvider, SpeechRecording, SpeechResult, SynthesisParams,
        TranscribeParams, Transcription, Voice,
    },
    bond::Registry,
    config::ConfigProvider,
    database::{
        DATABASE, SqlDialect,
        migration::{MigrationError, MigrationFuture, MigrationPlan, Migrator},
    },
    email::{EmailError, EmailTransport, Message, SendFuture},
    embeddings::{Batch, Embedder, Options as EmbedOptions},
    encryption::{EncryptionError, EncryptionProvider, StreamEncryption},
    geolocation::{
        AutocompleteOptions, Capabilities as GeoCapabilities, GeoResult, GeolocationProvider,
        LatLng, PlaceSuggestion, Timezone,
    },
    http::HttpError,
    payments::{
        AppOrigin, BillingOperations, NormalizedPurchase, NotificationAuthentication,
        PAYMENT_RECORDS, PaymentError, PaymentMethod, PaymentNotification, PaymentProvider,
        SetupIntent, SetupIntentParams, VerifiedSubscription,
    },
    search::{
        BulkIndexResult, Document, IndexDocument, IndexSchema, SearchError, SearchProvider,
        SearchQuery, SearchResult, SuggestOptions, Suggestion,
    },
    secrets::{ConfigNotConfigured, SecretValue},
    uploads::{FileStream, Upload, UploadError, UploadProvider, UploadedFile},
};
use molecule_api_ai_anthropic::{Anthropic, Options as AnthropicOptions};
use molecule_api_ai_openai::{OpenAi, Options as OpenAiOptions};
use molecule_api_ai_speech_openai::{OpenAiSpeech, Options as OpenAiSpeechOptions};
use molecule_api_email::{Mailgun, MailgunOptions};
use molecule_api_embeddings::{OpenAi as OpenAiEmbedder, OpenAiOptions as OpenAiEmbedOptions};
use molecule_api_geolocation_google::GoogleMaps;
use molecule_api_geolocation_mapbox::{Mapbox, Options as MapboxOptions};
use molecule_api_http::ai_transport::chat_stream;
use molecule_api_payments_stripe::{DEFAULT_ORIGIN as STRIPE_DEFAULT_ORIGIN, Stripe};
use molecule_api_s3::{S3Error, Uploads as S3Uploads};
use molecule_api_search::database::{DatabaseSearch, PostgresSearchOptions};
use molecule_api_sqlx::ConfiguredPostgresPool;
use molecule_encryption_aes::{Aes, Config as AesConfig};

pub(crate) fn non_empty(config: &dyn ConfigProvider, key: &str) -> Option<SecretValue> {
    config
        .get(key)
        .filter(|value| !value.expose().trim().is_empty())
}

pub(crate) fn resolve_app_origin(config: &dyn ConfigProvider) -> AppOrigin {
    let app_origin = non_empty(config, "APP_ORIGIN");
    let origin = non_empty(config, "ORIGIN");
    let port =
        non_empty(config, "PORT").and_then(|value| value.expose().trim().parse::<u16>().ok());
    AppOrigin::resolve(
        app_origin.as_ref().map(SecretValue::expose),
        origin.as_ref().map(SecretValue::expose),
        port,
    )
    .unwrap_or_else(|_| AppOrigin::new("http://localhost:3000").expect("valid fallback origin"))
}

/// Lazy PostgreSQL migrator backed by [`ConfiguredPostgresPool`].
pub(crate) struct ConfiguredPostgresMigrator(pub(crate) Arc<ConfiguredPostgresPool>);

impl Migrator for ConfiguredPostgresMigrator {
    fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a> {
        Box::pin(async move {
            let pool = self.0.pool().await.map_err(MigrationError::Database)?;
            pool.migrate(plan).await
        })
    }
}

/// Build a concrete [`Mailgun`] transport from a [`ConfigProvider`].
pub(crate) fn build_mailgun(config: &dyn ConfigProvider) -> Result<Mailgun, EmailError> {
    let key = non_empty(config, "MAILGUN_API_KEY").ok_or_else(|| {
        EmailError::ConfigNotConfigured(ConfigNotConfigured::new(
            "MAILGUN_API_KEY",
            Some("email sending"),
        ))
    })?;
    let domain = non_empty(config, "MAILGUN_DOMAIN").ok_or_else(|| {
        EmailError::ConfigNotConfigured(ConfigNotConfigured::new(
            "MAILGUN_DOMAIN",
            Some("email sending"),
        ))
    })?;
    let mut options = MailgunOptions::new(domain.expose());
    options.test_mode =
        non_empty(config, "MAILGUN_TEST_MODE").is_some_and(|value| value.expose().trim() == "true");
    if let Some(host) = non_empty(config, "MAILGUN_API_HOST") {
        let host = host.expose().trim();
        options.base_url = if host.contains("://") {
            host.to_owned()
        } else {
            format!("https://{host}")
        };
    }
    if let Some(raw_timeout) = non_empty(config, "MAILGUN_TIMEOUT_MS")
        && let Ok(millis) = raw_timeout.expose().trim().parse::<u64>()
        && millis > 0
    {
        options.timeout = Duration::from_millis(millis);
    }
    Mailgun::new(key.expose(), options)
}

/// Deferred Mailgun transport wired in production when credentials are not yet present at boot.
pub(crate) struct DeferredMailgun {
    config: Arc<dyn ConfigProvider>,
    built: OnceLock<Mailgun>,
}

impl DeferredMailgun {
    pub(crate) fn new(config: Arc<dyn ConfigProvider>) -> Self {
        Self {
            config,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&Mailgun, EmailError> {
        if let Some(provider) = self.built.get() {
            return Ok(provider);
        }
        let provider = build_mailgun(self.config.as_ref())?;
        let _ = self.built.set(provider);
        Ok(self.built.get().expect("mailgun initialized"))
    }
}

impl EmailTransport for DeferredMailgun {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        Box::pin(async move { self.resolve()?.send_mail(message).await })
    }

    fn send_mail_with_headers(&self, message: Message, headers: HeaderMap) -> SendFuture<'_> {
        Box::pin(async move {
            self.resolve()?
                .send_mail_with_headers(message, headers)
                .await
        })
    }
}

/// Deferred S3 upload provider wired when credentials are absent in production or supplied only
/// through a scoped [`ConfigProvider`].
pub(crate) struct DeferredS3Uploads {
    config: Arc<dyn ConfigProvider>,
    prefix: String,
    max_bytes: NonZeroUsize,
    built: OnceLock<S3Uploads>,
}

impl DeferredS3Uploads {
    pub(crate) fn new(
        config: Arc<dyn ConfigProvider>,
        prefix: String,
        max_bytes: NonZeroUsize,
    ) -> Self {
        Self {
            config,
            prefix,
            max_bytes,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&S3Uploads, UploadError> {
        if let Some(uploads) = self.built.get() {
            return Ok(uploads);
        }
        let Some(_access_key) = non_empty(self.config.as_ref(), "AWS_ACCESS_KEY_ID") else {
            return Err(UploadError::InvalidConfiguration);
        };
        let Some(_secret_key) = non_empty(self.config.as_ref(), "AWS_SECRET_ACCESS_KEY") else {
            return Err(UploadError::InvalidConfiguration);
        };
        let Some(bucket) = non_empty(self.config.as_ref(), "AWS_S3_BUCKET") else {
            return Err(UploadError::InvalidConfiguration);
        };
        let env_bucket = std::env::var("AWS_S3_BUCKET")
            .ok()
            .or_else(|| std::env::var("BUCKET_NAME").ok());
        if env_bucket.as_deref() != Some(bucket.expose()) {
            return Err(UploadError::InvalidConfiguration);
        }
        let uploads =
            S3Uploads::from_environment(self.prefix.clone(), self.max_bytes).map_err(|error| {
                match error {
                    S3Error::InvalidConfiguration | S3Error::InvalidKey => {
                        UploadError::InvalidConfiguration
                    }
                    S3Error::Conflict | S3Error::Unavailable => UploadError::Unavailable,
                }
            })?;
        let _ = self.built.set(uploads);
        Ok(self.built.get().expect("s3 uploads initialized"))
    }
}

impl UploadProvider for DeferredS3Uploads {
    fn upload<'life0, 'async_trait>(
        &'life0 self,
        upload: Upload,
    ) -> Pin<Box<dyn Future<Output = Result<UploadedFile, UploadError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.upload(upload).await })
    }

    fn get_file<'life0, 'life1, 'async_trait>(
        &'life0 self,
        id: &'life1 str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<FileStream>, UploadError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.get_file(id).await })
    }

    fn delete_file<'life0, 'life1, 'async_trait>(
        &'life0 self,
        id: &'life1 str,
    ) -> Pin<Box<dyn Future<Output = Result<(), UploadError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.delete_file(id).await })
    }

    fn ping<'life0, 'async_trait>(
        &'life0 self,
    ) -> Pin<Box<dyn Future<Output = Result<(), UploadError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.ping().await })
    }

    fn head_exists<'life0, 'life1, 'async_trait>(
        &'life0 self,
        id: &'life1 str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<bool>, UploadError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.head_exists(id).await })
    }

    fn close<'life0, 'async_trait>(
        &'life0 self,
    ) -> Pin<Box<dyn Future<Output = Result<(), UploadError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            if let Some(uploads) = self.built.get() {
                uploads.close().await?;
            }
            Ok(())
        })
    }
}

/// Deferred SQL full-text search provider used when the Meilisearch dev fallback is wired before
/// `DATABASE` has been bonded.
pub(crate) struct DeferredDatabaseSearch {
    bonds: Arc<Registry>,
    built: OnceLock<DatabaseSearch>,
}

impl DeferredDatabaseSearch {
    pub(crate) fn new(bonds: Arc<Registry>) -> Self {
        Self {
            bonds,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&DatabaseSearch, SearchError> {
        if let Some(search) = self.built.get() {
            return Ok(search);
        }
        let database = self
            .bonds
            .require(DATABASE)
            .map_err(|_| SearchError::InvalidConfiguration)?;
        let search = match database.sql_dialect() {
            SqlDialect::Sqlite => DatabaseSearch::sqlite(database),
            _ => DatabaseSearch::postgres(database, PostgresSearchOptions::default())?,
        };
        let _ = self.built.set(search);
        Ok(self.built.get().expect("database search initialized"))
    }
}

impl SearchProvider for DeferredDatabaseSearch {
    fn create_index<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        name: &'life1 str,
        schema: Option<&'life2 IndexSchema>,
    ) -> Pin<Box<dyn Future<Output = Result<(), SearchError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.create_index(name, schema).await })
    }

    fn delete_index<'life0, 'life1, 'async_trait>(
        &'life0 self,
        name: &'life1 str,
    ) -> Pin<Box<dyn Future<Output = Result<(), SearchError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.delete_index(name).await })
    }

    fn index<'life0, 'life1, 'life2, 'life3, 'async_trait>(
        &'life0 self,
        name: &'life1 str,
        id: &'life2 str,
        document: &'life3 Document,
    ) -> Pin<Box<dyn Future<Output = Result<(), SearchError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        'life3: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.index(name, id, document).await })
    }

    fn bulk_index<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        name: &'life1 str,
        documents: &'life2 [IndexDocument],
    ) -> Pin<Box<dyn Future<Output = Result<BulkIndexResult, SearchError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.bulk_index(name, documents).await })
    }

    fn search<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        name: &'life1 str,
        query: &'life2 SearchQuery,
    ) -> Pin<Box<dyn Future<Output = Result<SearchResult, SearchError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.search(name, query).await })
    }

    fn delete<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        name: &'life1 str,
        id: &'life2 str,
    ) -> Pin<Box<dyn Future<Output = Result<(), SearchError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.delete(name, id).await })
    }

    fn suggest<'life0, 'life1, 'life2, 'life3, 'async_trait>(
        &'life0 self,
        name: &'life1 str,
        text: &'life2 str,
        options: &'life3 SuggestOptions,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<Suggestion>, SearchError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        'life3: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.suggest(name, text, options).await })
    }

    fn get_document<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        name: &'life1 str,
        id: &'life2 str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Document>, SearchError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.get_document(name, id).await })
    }
}

/// Build a concrete [`Mapbox`] geolocation provider from a [`ConfigProvider`].
pub(crate) fn build_mapbox(config: &dyn ConfigProvider) -> Result<Mapbox, HttpError> {
    let token = non_empty(config, "MAPBOX_ACCESS_TOKEN").ok_or(HttpError::InvalidConfiguration)?;
    let mut options = MapboxOptions::default();
    if let Some(url) = non_empty(config, "MAPBOX_BASE_URL") {
        options.base_url = url.expose().to_owned();
    }
    Mapbox::new(token.expose(), options)
}

/// Deferred Mapbox provider wired in production when `MAPBOX_ACCESS_TOKEN` is missing at boot.
pub(crate) struct DeferredMapbox {
    config: Arc<dyn ConfigProvider>,
    built: OnceLock<Mapbox>,
}

impl DeferredMapbox {
    pub(crate) fn new(config: Arc<dyn ConfigProvider>) -> Self {
        Self {
            config,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&Mapbox, HttpError> {
        if let Some(provider) = self.built.get() {
            return Ok(provider);
        }
        let provider = build_mapbox(self.config.as_ref())?;
        let _ = self.built.set(provider);
        Ok(self.built.get().expect("mapbox initialized"))
    }
}

impl GeolocationProvider for DeferredMapbox {
    fn capabilities(&self) -> GeoCapabilities {
        GeoCapabilities {
            autocomplete: true,
            timezone: false,
        }
    }

    fn geocode<'life0, 'life1, 'async_trait>(
        &'life0 self,
        address: &'life1 str,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<GeoResult>, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.geocode(address).await })
    }

    fn reverse_geocode<'life0, 'async_trait>(
        &'life0 self,
        point: LatLng,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<GeoResult>, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.reverse_geocode(point).await })
    }

    fn autocomplete<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        query: &'life1 str,
        options: Option<&'life2 AutocompleteOptions>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<PlaceSuggestion>, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.autocomplete(query, options).await })
    }
}

/// Deferred Google Maps provider wired in production when `GOOGLE_MAPS_API_KEY` is missing at boot.
pub(crate) struct DeferredGoogleMaps {
    config: Arc<dyn ConfigProvider>,
    built: OnceLock<GoogleMaps>,
}

impl DeferredGoogleMaps {
    pub(crate) fn new(config: Arc<dyn ConfigProvider>) -> Self {
        Self {
            config,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&GoogleMaps, HttpError> {
        if let Some(provider) = self.built.get() {
            return Ok(provider);
        }
        let provider = GoogleMaps::from_config(self.config.as_ref())?;
        let _ = self.built.set(provider);
        Ok(self.built.get().expect("google maps initialized"))
    }
}

impl GeolocationProvider for DeferredGoogleMaps {
    fn capabilities(&self) -> GeoCapabilities {
        GeoCapabilities {
            autocomplete: true,
            timezone: true,
        }
    }

    fn geocode<'life0, 'life1, 'async_trait>(
        &'life0 self,
        address: &'life1 str,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<GeoResult>, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.geocode(address).await })
    }

    fn reverse_geocode<'life0, 'async_trait>(
        &'life0 self,
        point: LatLng,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<GeoResult>, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.reverse_geocode(point).await })
    }

    fn autocomplete<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        query: &'life1 str,
        options: Option<&'life2 AutocompleteOptions>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<PlaceSuggestion>, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.autocomplete(query, options).await })
    }

    fn timezone<'life0, 'async_trait>(
        &'life0 self,
        point: LatLng,
    ) -> Pin<Box<dyn Future<Output = Result<Timezone, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.timezone(point).await })
    }
}

/// Build a concrete [`Stripe`] payment provider from [`Registry`] + [`ConfigProvider`].
pub(crate) fn build_stripe(
    bonds: &Registry,
    config: &dyn ConfigProvider,
) -> Result<Stripe, PaymentError> {
    let key = non_empty(config, "STRIPE_SECRET_KEY").ok_or_else(|| {
        PaymentError::NotConfigured(ConfigNotConfigured::new(
            "STRIPE_SECRET_KEY",
            Some("payments"),
        ))
    })?;
    let endpoint =
        non_empty(config, "STRIPE_API_ORIGIN").or_else(|| non_empty(config, "STRIPE_API_BASE_URL"));
    let mut stripe = match endpoint {
        Some(url) => Stripe::with_endpoint(key.expose(), url.expose())?,
        None => Stripe::with_endpoint(key.expose(), STRIPE_DEFAULT_ORIGIN)?,
    };
    if let Some(secret) = non_empty(config, "STRIPE_WEBHOOK_SECRET") {
        stripe = stripe.with_webhook_secret(secret)?;
    }
    if let Some(secret) = non_empty(config, "STRIPE_CONNECT_WEBHOOK_SECRET") {
        stripe = stripe.with_connect_webhook_secret(secret)?;
    }
    if let Some(records) = bonds.get(PAYMENT_RECORDS) {
        let origin = resolve_app_origin(config);
        stripe = stripe.with_payment_records(records, origin, None, None)?;
    }
    Ok(stripe)
}

/// Deferred Stripe payment provider wired when `STRIPE_SECRET_KEY` is absent at boot.
pub(crate) struct DeferredStripe {
    bonds: Arc<Registry>,
    config: Arc<dyn ConfigProvider>,
    built: OnceLock<Stripe>,
}

impl DeferredStripe {
    pub(crate) fn new(bonds: Arc<Registry>, config: Arc<dyn ConfigProvider>) -> Self {
        Self {
            bonds,
            config,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&Stripe, PaymentError> {
        if let Some(stripe) = self.built.get() {
            return Ok(stripe);
        }
        let stripe = build_stripe(&self.bonds, self.config.as_ref())?;
        let _ = self.built.set(stripe);
        Ok(self.built.get().expect("stripe initialized"))
    }
}

impl PaymentProvider for DeferredStripe {
    fn provider_name(&self) -> &'static str {
        "stripe"
    }

    fn billing(&self) -> BillingOperations<'_> {
        self.resolve()
            .map(PaymentProvider::billing)
            .unwrap_or_default()
    }

    fn notification_authentication(&self) -> NotificationAuthentication {
        NotificationAuthentication::SignedWebhook
    }

    fn verify_notification<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        headers: &'life1 HeaderMap,
        body: &'life2 [u8],
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Option<PaymentNotification>, PaymentError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.verify_notification(headers, body).await })
    }

    fn verify_subscription<'life0, 'life1, 'async_trait>(
        &'life0 self,
        subscription_id: &'life1 str,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Option<VerifiedSubscription>, PaymentError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.verify_subscription(subscription_id).await })
    }

    fn verify_receipt<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        receipt: &'life1 str,
        product_id: &'life2 str,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Option<VerifiedSubscription>, PaymentError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.verify_receipt(receipt, product_id).await })
    }

    fn verify_purchase<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        receipt: &'life1 str,
        product_id: &'life2 str,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Option<NormalizedPurchase>, PaymentError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.verify_purchase(receipt, product_id).await })
    }

    fn setup_intent<'life0, 'async_trait>(
        &'life0 self,
        options: SetupIntentParams,
    ) -> Pin<Box<dyn Future<Output = Result<SetupIntent, PaymentError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.setup_intent(options).await })
    }

    fn payment_method<'life0, 'life1, 'async_trait>(
        &'life0 self,
        method_id: &'life1 str,
    ) -> Pin<
        Box<dyn Future<Output = Result<Option<PaymentMethod>, PaymentError>> + Send + 'async_trait>,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.payment_method(method_id).await })
    }

    fn detach_payment_method<'life0, 'life1, 'async_trait>(
        &'life0 self,
        method_id: &'life1 str,
    ) -> Pin<Box<dyn Future<Output = Result<bool, PaymentError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.detach_payment_method(method_id).await })
    }
}

/// Deferred AES-256-GCM encryption provider wired when `ENCRYPTION_KEY` is absent at boot.
pub(crate) struct DeferredAes {
    config: Arc<dyn ConfigProvider>,
    built: OnceLock<Aes>,
}

impl DeferredAes {
    pub(crate) fn new(config: Arc<dyn ConfigProvider>) -> Self {
        Self {
            config,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&Aes, EncryptionError> {
        if let Some(aes) = self.built.get() {
            return Ok(aes);
        }
        let key =
            non_empty(self.config.as_ref(), "ENCRYPTION_KEY").ok_or(EncryptionError::MissingKey)?;
        let aes = Aes::new(AesConfig::new(key))?;
        let _ = self.built.set(aes);
        Ok(self.built.get().expect("aes initialized"))
    }
}

impl EncryptionProvider for DeferredAes {
    fn encrypt<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        plaintext: &'life1 str,
        context: Option<&'life2 str>,
    ) -> Pin<Box<dyn Future<Output = Result<String, EncryptionError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.encrypt(plaintext, context).await })
    }

    fn decrypt<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        ciphertext: &'life1 str,
        context: Option<&'life2 str>,
    ) -> Pin<Box<dyn Future<Output = Result<String, EncryptionError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.decrypt(ciphertext, context).await })
    }

    fn hash<'life0, 'life1, 'async_trait>(
        &'life0 self,
        data: &'life1 str,
    ) -> Pin<Box<dyn Future<Output = Result<String, EncryptionError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.hash(data).await })
    }

    fn verify<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        data: &'life1 str,
        hash: &'life2 str,
    ) -> Pin<Box<dyn Future<Output = Result<bool, EncryptionError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.verify(data, hash).await })
    }

    fn rotate_key<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        old: &'life1 SecretValue,
        new: &'life2 SecretValue,
    ) -> Pin<Box<dyn Future<Output = Result<(), EncryptionError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.rotate_key(old, new).await })
    }

    fn stream(&self) -> Option<&dyn StreamEncryption> {
        self.built.get().and_then(EncryptionProvider::stream)
    }
}

/// Build a concrete [`Anthropic`] provider from a [`ConfigProvider`].
pub(crate) fn build_anthropic(config: &dyn ConfigProvider) -> Result<Anthropic, HttpError> {
    let key = non_empty(config, "ANTHROPIC_API_KEY");
    let mut options = AnthropicOptions::default();
    if let Some(url) = non_empty(config, "ANTHROPIC_BASE_URL") {
        options.base_url = url.expose().to_owned();
    }
    if let Some(model) = non_empty(config, "ANTHROPIC_MODEL") {
        options.model = model.expose().to_owned();
    }
    Anthropic::new(key.as_ref().map(SecretValue::expose), options)
}

/// Lazy Anthropic chat provider so apps whose AI is optional still boot without `ANTHROPIC_API_KEY`.
pub(crate) struct DeferredAnthropic {
    config: Arc<dyn ConfigProvider>,
    built: OnceLock<Anthropic>,
}

impl DeferredAnthropic {
    pub(crate) fn new(config: Arc<dyn ConfigProvider>) -> Self {
        Self {
            config,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&Anthropic, HttpError> {
        if let Some(provider) = self.built.get() {
            return Ok(provider);
        }
        let provider = build_anthropic(self.config.as_ref())?;
        let _ = self.built.set(provider);
        Ok(self.built.get().expect("anthropic initialized"))
    }
}

impl AiProvider for DeferredAnthropic {
    fn name(&self) -> &str {
        "anthropic"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        match self.resolve() {
            Ok(provider) => provider.chat(params),
            Err(error) => chat_stream(params, Duration::from_secs(1), move |_, _| async move {
                Err(ChatError::Transport(error))
            }),
        }
    }
}

/// Lazy OpenAI chat provider built on first use (matching TS `setupAiOpenai`'s Proxy contract).
pub(crate) struct DeferredOpenAi {
    config: Arc<dyn ConfigProvider>,
    default_model: String,
    built: OnceLock<OpenAi>,
}

impl DeferredOpenAi {
    pub(crate) fn new(config: Arc<dyn ConfigProvider>, default_model: String) -> Self {
        Self {
            config,
            default_model,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&OpenAi, HttpError> {
        if let Some(provider) = self.built.get() {
            return Ok(provider);
        }
        let key = non_empty(self.config.as_ref(), "OPENAI_API_KEY");
        let mut options = OpenAiOptions {
            model: self.default_model.clone(),
            ..OpenAiOptions::default()
        };
        if let Some(url) = non_empty(self.config.as_ref(), "OPENAI_BASE_URL") {
            options.base_url = url.expose().to_owned();
        }
        let provider = OpenAi::new(key.as_ref().map(SecretValue::expose), options)?;
        let _ = self.built.set(provider);
        Ok(self.built.get().expect("openai initialized"))
    }
}

impl AiProvider for DeferredOpenAi {
    fn name(&self) -> &str {
        "openai"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        match self.resolve() {
            Ok(provider) => provider.chat(params),
            Err(error) => chat_stream(params, Duration::from_secs(1), move |_, _| async move {
                Err(ChatError::Transport(error))
            }),
        }
    }
}

/// Lazy OpenAI embeddings provider built on first use when `OPENAI_API_KEY` is absent at boot.
pub(crate) struct DeferredOpenAiEmbeddings {
    config: Arc<dyn ConfigProvider>,
    default_model: String,
    built: OnceLock<OpenAiEmbedder>,
}

impl DeferredOpenAiEmbeddings {
    pub(crate) fn new(config: Arc<dyn ConfigProvider>, default_model: String) -> Self {
        Self {
            config,
            default_model,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&OpenAiEmbedder, HttpError> {
        if let Some(provider) = self.built.get() {
            return Ok(provider);
        }
        let key = non_empty(self.config.as_ref(), "OPENAI_API_KEY");
        let mut options = OpenAiEmbedOptions {
            model: self.default_model.clone(),
            ..OpenAiEmbedOptions::default()
        };
        if let Some(url) = non_empty(self.config.as_ref(), "OPENAI_BASE_URL") {
            options.base_url = url.expose().to_owned();
        }
        let provider = OpenAiEmbedder::new(key.as_ref().map(SecretValue::expose), options)?;
        let _ = self.built.set(provider);
        Ok(self.built.get().expect("openai embeddings initialized"))
    }
}

impl Embedder for DeferredOpenAiEmbeddings {
    fn name(&self) -> &'static str {
        "openai"
    }

    fn embed<'life0, 'life1, 'async_trait>(
        &'life0 self,
        inputs: &'life1 [String],
        options: EmbedOptions,
    ) -> Pin<Box<dyn Future<Output = Result<Batch, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.embed(inputs, options).await })
    }
}

/// Lazy OpenAI speech provider built on first use when `OPENAI_API_KEY` is absent at boot.
pub(crate) struct DeferredOpenAiSpeech {
    config: Arc<dyn ConfigProvider>,
    default_tts_model: String,
    default_stt_model: String,
    built: OnceLock<OpenAiSpeech>,
}

impl DeferredOpenAiSpeech {
    pub(crate) fn new(
        config: Arc<dyn ConfigProvider>,
        default_tts_model: String,
        default_stt_model: String,
    ) -> Self {
        Self {
            config,
            default_tts_model,
            default_stt_model,
            built: OnceLock::new(),
        }
    }

    fn resolve(&self) -> Result<&OpenAiSpeech, HttpError> {
        if let Some(provider) = self.built.get() {
            return Ok(provider);
        }
        let key = non_empty(self.config.as_ref(), "OPENAI_API_KEY")
            .ok_or(HttpError::InvalidConfiguration)?;
        let mut options = OpenAiSpeechOptions {
            default_tts_model: self.default_tts_model.clone(),
            default_stt_model: self.default_stt_model.clone(),
            ..OpenAiSpeechOptions::default()
        };
        if let Some(url) = non_empty(self.config.as_ref(), "OPENAI_BASE_URL") {
            options.base_url = url.expose().to_owned();
        }
        let provider = OpenAiSpeech::new(key.expose(), options)?;
        let _ = self.built.set(provider);
        Ok(self.built.get().expect("openai speech initialized"))
    }
}

impl SpeechProvider for DeferredOpenAiSpeech {
    fn name(&self) -> &str {
        "openai"
    }

    fn synthesize<'life0, 'life1, 'async_trait>(
        &'life0 self,
        params: &'life1 SpeechParams,
    ) -> Pin<Box<dyn Future<Output = Result<SpeechResult, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.synthesize(params).await })
    }

    fn stream<'life0, 'life1, 'async_trait>(
        &'life0 self,
        params: &'life1 SpeechParams,
    ) -> Pin<Box<dyn Future<Output = Result<AudioStream, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.stream(params).await })
    }

    fn list_voices<'life0, 'async_trait>(
        &'life0 self,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<Voice>, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.list_voices().await })
    }

    fn synthesize_text<'life0, 'life1, 'async_trait>(
        &'life0 self,
        params: &'life1 SynthesisParams,
    ) -> Pin<Box<dyn Future<Output = Result<SpeechResult, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.synthesize_text(params).await })
    }

    fn transcribe<'life0, 'life1, 'async_trait>(
        &'life0 self,
        params: &'life1 TranscribeParams,
    ) -> Pin<Box<dyn Future<Output = Result<Transcription, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.transcribe(params).await })
    }

    fn translate<'life0, 'life1, 'async_trait>(
        &'life0 self,
        params: &'life1 SpeechRecording,
    ) -> Pin<Box<dyn Future<Output = Result<Transcription, HttpError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.resolve()?.translate(params).await })
    }
}
