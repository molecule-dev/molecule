//! Bond setup helpers and development zero-credential fallback rules matching
//! `@molecule/api-bonds-default-express`.

use std::{future::Future, pin::Pin, sync::Arc};

use molecule_api::{
    activity::ACTIVITY,
    ai::{AI, AiProvider},
    analytics::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, User},
    bond::{Category, Registry},
    cache::{CACHE, Cache},
    config::{CONFIG, ConfigProvider},
    database::{
        DATABASE, Database,
        migration::{MIGRATOR, Migrator},
    },
    email::{EMAILS, EmailTransport},
    error_tracking::{ERROR_TRACKING, ErrorTrackingProvider},
    geolocation::{GEOLOCATION, GeolocationProvider},
    jwt::JWT,
    logger::{Entry, Level, Log},
    middleware::{
        body::{AxumBodyParser, BODY_PARSER, BodyParser, JSON_PARSER_FACTORY, JsonParserFactory},
        cookies::{
            AxumCookieParser, COOKIE_PARSER, COOKIE_PARSER_FACTORY, CookieOptions,
            CookieParserFactory,
        },
        cors::{AxumCors, CORS, CORS_FACTORY, Cors},
        upload::{AxumUploadParser, UPLOAD_PARSER_FACTORY},
    },
    password::PASSWORD,
    payments::{PAYMENT_RECORDS, PAYMENTS, PLANS, PaymentProvider},
    push::{PUSH, PushProvider},
    queue::{QUEUE, QueueProvider},
    rate_limit::{Options as RateOptions, RATE_LIMIT},
    search::{SEARCH, SearchProvider},
    secrets::SECRETS,
    two_factor::TWO_FACTOR,
    uploads::{UPLOADS, UploadProvider},
};
use molecule_api_auth::Auth;
use molecule_api_email::Capture;
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_password_scrypt::Scrypt;
use molecule_api_payment_resource::{PaymentRecords, Plans, RecordError};
use molecule_api_rate_limit::Memory;
use molecule_api_secrets_env::{Env as EnvironmentSecrets, Options as SecretOptions};
use molecule_api_two_factor::Totp;

use crate::{CapturedEmail, Error, PortableJson, Profile, configured_jwt};

/// Whether zero-credential development fallbacks are allowed (`NODE_ENV != "production"`).
///
/// In production the credentialed provider is ALWAYS wired so missing env surfaces as loud,
/// actionable errors rather than a silent provider swap.
pub fn dev_fallback_allowed(config: &dyn ConfigProvider) -> bool {
    config
        .get("NODE_ENV")
        .is_none_or(|env| env.expose() != "production")
}

/// Resolve the default OpenAI model for a category: explicit env var wins; outside production falls
/// back to `cheap_model`; in production returns `None` so the provider's own default applies.
pub fn non_prod_default_model(
    config: &dyn ConfigProvider,
    env_var: &str,
    cheap_model: &str,
) -> Option<String> {
    if let Some(explicit) = config
        .get(env_var)
        .filter(|value| !value.expose().is_empty())
    {
        return Some(explicit.expose().to_owned());
    }
    dev_fallback_allowed(config).then(|| cheap_model.to_owned())
}

/// Wire `primary` or, outside production when any `required_env` key is absent/empty, wire
/// `fallback` and log the swap. Returns `true` when the development fallback was wired.
pub fn setup_with_dev_fallback<T: ?Sized + Send + Sync + 'static>(
    bonds: &Arc<Registry>,
    config: &dyn ConfigProvider,
    category: Category<T>,
    required_env: &[&str],
    fallback_package: &str,
    primary: impl FnOnce() -> Arc<T>,
    fallback: impl FnOnce() -> Arc<T>,
) -> bool {
    let any_missing = required_env.iter().any(|key| {
        config
            .get(key)
            .is_none_or(|value| value.expose().is_empty())
    });
    if dev_fallback_allowed(config) && any_missing {
        let missing_label = required_env.join("/");
        let message = format!(
            "bonds: {missing_label} not set — wiring {fallback_package} for {} (zero-credential development default; the boot config report lists what production needs)",
            category.name()
        );
        Log::from_env(Arc::clone(bonds)).emit(Entry {
            level: Level::Info,
            message: &message,
            fields: &Default::default(),
        });
        bonds.bond(category, fallback());
        return true;
    }
    bonds.bond(category, primary());
    false
}

/// Wire a config provider into `CONFIG` (`setupConfigEnv`).
pub fn setup_config_env(bonds: &Registry, config: Arc<dyn ConfigProvider>) {
    bonds.bond(CONFIG, config);
}

/// Wire environment secrets into `SECRETS` (`setupSecretsEnv`).
pub fn setup_secrets_env(bonds: &Registry, config: Arc<dyn ConfigProvider>) -> Result<(), Error> {
    let env = EnvironmentSecrets::with_environment(
        SecretOptions::default(),
        Arc::new(move |name| config.get(name)),
    )
    .map_err(|_| Error::EnvironmentSecrets)?;
    bonds.bond(SECRETS, Arc::new(env));
    Ok(())
}

/// Wire bcrypt password hashing into `PASSWORD` (`setupPasswordBcrypt`).
pub fn setup_password_bcrypt(bonds: &Registry) {
    bonds.bond(PASSWORD, Arc::new(Bcrypt::from_environment()));
}

/// Wire TOTP two-factor authentication into `TWO_FACTOR` (`setupTwoFactorOtplib`).
pub fn setup_two_factor_otplib(bonds: &Registry) {
    bonds.bond(TWO_FACTOR, Arc::new(Totp));
}

/// Wire in-memory rate limiting into `RATE_LIMIT` (`setupRateLimitMemory`).
pub fn setup_rate_limit_memory(bonds: &Registry) {
    bonds.bond(RATE_LIMIT, Arc::new(Memory::new(RateOptions::default())));
}

/// Wire in-memory email capture unconditionally (`setupEmailsCapture`).
pub fn setup_emails_capture(bonds: &Registry) -> Arc<CapturedEmail> {
    let captured = Arc::new(CapturedEmail::new());
    bonds.bond(ACTIVITY, captured.clone());
    bonds.bond(EMAILS, Arc::new(Capture::with_sink(captured.clone(), None)));
    captured
}

/// Wire Mailgun or, outside production when `MAILGUN_API_KEY`/`MAILGUN_DOMAIN` is unset, fall back
/// to in-memory email capture (`setupEmailsMailgun`). Returns the capture sink when fallback ran.
pub fn setup_emails_mailgun_or_capture(
    bonds: &Arc<Registry>,
    config: &dyn ConfigProvider,
    mailgun: Arc<dyn EmailTransport>,
) -> Option<Arc<CapturedEmail>> {
    let mut captured_slot: Option<Arc<CapturedEmail>> = None;
    let fell_back = setup_with_dev_fallback(
        bonds,
        config,
        EMAILS,
        &["MAILGUN_API_KEY", "MAILGUN_DOMAIN"],
        "@molecule/api-emails-capture",
        || mailgun,
        || {
            let captured = Arc::new(CapturedEmail::new());
            bonds.bond(ACTIVITY, captured.clone());
            captured_slot = Some(captured.clone());
            Arc::new(Capture::with_sink(captured, None))
        },
    );
    if fell_back { captured_slot } else { None }
}

/// Wire `PLANS` and `PAYMENT_RECORDS` services (`setupServicePayment`).
pub async fn setup_service_payment(
    bonds: &Registry,
    database: Arc<dyn Database>,
) -> Result<Arc<PaymentRecords>, RecordError> {
    let records = Arc::new(PaymentRecords::open(database).await?);
    bonds.get_or_bond(PLANS, Arc::new(Plans::from_env()));
    bonds.get_or_bond(PAYMENT_RECORDS, records.clone());
    Ok(records)
}

struct NoopAnalytics;

impl Analytics for NoopAnalytics {
    fn identify<'life0, 'async_trait>(
        &'life0 self,
        _user: User,
    ) -> Pin<Box<dyn Future<Output = Result<(), AnalyticsError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async { Ok(()) })
    }

    fn track<'life0, 'async_trait>(
        &'life0 self,
        _event: Event,
    ) -> Pin<Box<dyn Future<Output = Result<(), AnalyticsError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async { Ok(()) })
    }

    fn page<'life0, 'async_trait>(
        &'life0 self,
        _page: PageView,
    ) -> Pin<Box<dyn Future<Output = Result<(), AnalyticsError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async { Ok(()) })
    }
}

/// Wire a no-op default analytics provider so `@molecule/api-analytics` calls succeed
/// (`setupApiAnalyticsDefault`).
pub fn setup_api_analytics_default(bonds: &Registry) {
    bonds.bond(ANALYTICS, Arc::new(NoopAnalytics));
}

/// Wire a JWT provider (`JsonWebToken` or `WebCryptoJwt`) from `config` into `JWT`
/// (`setupJwtJsonwebtoken`).
pub fn setup_jwt_jsonwebtoken(
    bonds: &Registry,
    config: &dyn ConfigProvider,
    profile: Profile,
) -> Result<(), Error> {
    let provider = configured_jwt(profile, config)?;
    bonds.bond(JWT, provider);
    Ok(())
}

/// Wire scrypt password hashing into `PASSWORD` (`setupPasswordScrypt`).
pub fn setup_password_scrypt(bonds: &Registry) {
    bonds.bond(PASSWORD, Arc::new(Scrypt::default()));
}

/// Wire Express/Axum body, JSON, and upload parsers into middleware bond categories
/// (`setupMiddlewareBodyParserExpress`).
pub fn setup_middleware_body_parser_express(bonds: &Registry, profile: Profile) {
    let (parser, json_factory): (BodyParser, Arc<dyn JsonParserFactory>) = match profile {
        Profile::Standard => (BodyParser::default(), Arc::new(AxumBodyParser)),
        Profile::Portable => (BodyParser::hono(), Arc::new(PortableJson)),
    };
    bonds.bond(BODY_PARSER, Arc::new(parser));
    bonds.bond(JSON_PARSER_FACTORY, json_factory);
    bonds.bond(UPLOAD_PARSER_FACTORY, Arc::new(AxumUploadParser));
}

/// Wire cookie parsing middleware and factory using `SESSION_SECRET` when configured
/// (`setupMiddlewareCookieParserExpress`).
pub fn setup_middleware_cookie_parser_express(
    bonds: &Registry,
    config: &dyn ConfigProvider,
) -> Result<(), Error> {
    let cookie_factory = Arc::new(AxumCookieParser);
    let cookies = cookie_factory
        .create(CookieOptions {
            signing_keys: config.get("SESSION_SECRET").map(|value| vec![value]),
            ..CookieOptions::default()
        })
        .map_err(|_| Error::InvalidCookieKey)?;
    bonds.bond(COOKIE_PARSER, Arc::new(cookies));
    bonds.bond(COOKIE_PARSER_FACTORY, cookie_factory);
    Ok(())
}

/// Wire CORS middleware and factory from configuration (`setupMiddlewareCorsExpress`).
pub fn setup_middleware_cors_express(bonds: &Registry, config: &dyn ConfigProvider) {
    let cors = Cors::from_configuration(|name| config.get(name).map(|v| v.expose().to_owned()));
    bonds.bond(CORS, Arc::new(cors));
    bonds.bond(CORS_FACTORY, Arc::new(AxumCors));
}

/// Wire the device service onto the registry via an initialized [`Auth`] instance
/// (`setupServiceDevice`).
pub fn setup_service_device(bonds: &Arc<Registry>, auth: &Auth) {
    auth.bond_device_service(bonds);
}

/// Wire a database pool and optional migrator into `DATABASE` / `MIGRATOR`.
pub fn setup_database(
    bonds: &Registry,
    database: Arc<dyn Database>,
    migrator: Option<Arc<dyn Migrator>>,
) {
    bonds.bond(DATABASE, database);
    if let Some(migrator) = migrator {
        bonds.bond(MIGRATOR, migrator);
    }
}

/// Register a named payment rail (`setupPaymentsStripe` / `setupPaymentsCapture`).
pub fn setup_payments_provider(
    bonds: &Registry,
    rail_name: &str,
    provider: Arc<dyn PaymentProvider>,
) {
    bonds.bond_named(PAYMENTS, rail_name, provider);
}

/// Wire Stripe or, outside production when `STRIPE_SECRET_KEY` is unset, fall back to a capture
/// payment provider under the named `"stripe"` rail. Returns `true` when fallback was wired.
pub fn setup_payments_stripe_or_capture(
    bonds: &Arc<Registry>,
    config: &dyn ConfigProvider,
    stripe: impl FnOnce() -> Arc<dyn PaymentProvider>,
    capture: impl FnOnce() -> Arc<dyn PaymentProvider>,
) -> bool {
    let missing = config
        .get("STRIPE_SECRET_KEY")
        .is_none_or(|v| v.expose().is_empty());
    if dev_fallback_allowed(config) && missing {
        let message = "bonds: STRIPE_SECRET_KEY not set — wiring @molecule/api-payments-capture for payments (zero-credential development default; the boot config report lists what production needs)";
        Log::from_env(Arc::clone(bonds)).emit(Entry {
            level: Level::Info,
            message,
            fields: &Default::default(),
        });
        bonds.bond_named(PAYMENTS, "stripe", capture());
        return true;
    }
    bonds.bond_named(PAYMENTS, "stripe", stripe());
    false
}

/// Wire Meilisearch or, outside production when `MEILISEARCH_URL` is unset, wire the SQL search
/// fallback (`setupSearchMeilisearch`).
pub fn setup_search_meilisearch_or_fallback(
    bonds: &Arc<Registry>,
    config: &dyn ConfigProvider,
    meilisearch: impl FnOnce() -> Arc<dyn SearchProvider>,
    fallback: impl FnOnce() -> Arc<dyn SearchProvider>,
) -> bool {
    setup_with_dev_fallback(
        bonds,
        config,
        SEARCH,
        &["MEILISEARCH_URL"],
        "@molecule/api-search-postgres",
        meilisearch,
        fallback,
    )
}

/// Wire S3 uploads or, outside production when AWS credentials/bucket are unset, wire local
/// filesystem uploads (`setupUploadsS3`).
pub fn setup_uploads_s3_or_filesystem(
    bonds: &Arc<Registry>,
    config: &dyn ConfigProvider,
    s3: impl FnOnce() -> Arc<dyn UploadProvider>,
    filesystem: impl FnOnce() -> Arc<dyn UploadProvider>,
) -> bool {
    setup_with_dev_fallback(
        bonds,
        config,
        UPLOADS,
        &[
            "AWS_ACCESS_KEY_ID",
            "AWS_SECRET_ACCESS_KEY",
            "AWS_S3_BUCKET",
        ],
        "@molecule/api-uploads-filesystem",
        s3,
        filesystem,
    )
}

/// Wire Web Push or, outside production when VAPID keys are unset, wire in-memory push capture
/// (`setupPushNotificationsWebPush`).
pub fn setup_push_web_push_or_capture(
    bonds: &Arc<Registry>,
    config: &dyn ConfigProvider,
    web_push: impl FnOnce() -> Arc<dyn PushProvider>,
    capture: impl FnOnce() -> Arc<dyn PushProvider>,
) -> bool {
    setup_with_dev_fallback(
        bonds,
        config,
        PUSH,
        &["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"],
        "@molecule/api-push-capture",
        web_push,
        capture,
    )
}

/// Wire Mapbox geolocation or, outside production when `MAPBOX_ACCESS_TOKEN` is unset, wire
/// Nominatim (`setupGeolocationMapbox`).
pub fn setup_geolocation_mapbox_or_nominatim(
    bonds: &Arc<Registry>,
    config: &dyn ConfigProvider,
    mapbox: impl FnOnce() -> Arc<dyn GeolocationProvider>,
    nominatim: impl FnOnce() -> Arc<dyn GeolocationProvider>,
) -> bool {
    setup_with_dev_fallback(
        bonds,
        config,
        GEOLOCATION,
        &["MAPBOX_ACCESS_TOKEN"],
        "@molecule/api-geolocation-nominatim",
        mapbox,
        nominatim,
    )
}

/// Wire Redis cache or, outside production when `REDIS_URL` is unset, wire in-memory cache
/// (`setupCacheRedis`).
pub fn setup_cache_redis_or_memory(
    bonds: &Arc<Registry>,
    config: &dyn ConfigProvider,
    redis: impl FnOnce() -> Arc<dyn Cache>,
    memory: impl FnOnce() -> Arc<dyn Cache>,
) -> bool {
    setup_with_dev_fallback(
        bonds,
        config,
        CACHE,
        &["REDIS_URL"],
        "@molecule/api-cache-memory",
        redis,
        memory,
    )
}

/// Wire Redis queue or, outside production when `REDIS_URL` is unset, wire in-memory queue
/// (`setupQueueRedis`).
pub fn setup_queue_redis_or_memory(
    bonds: &Arc<Registry>,
    config: &dyn ConfigProvider,
    redis: impl FnOnce() -> Arc<dyn QueueProvider>,
    memory: impl FnOnce() -> Arc<dyn QueueProvider>,
) -> bool {
    setup_with_dev_fallback(
        bonds,
        config,
        QUEUE,
        &["REDIS_URL"],
        "@molecule/api-queue-memory",
        redis,
        memory,
    )
}

/// Wire Sentry error tracking or, outside production when `SENTRY_DSN` is unset, wire console
/// error tracking (`setupErrorTrackingSentry`).
pub fn setup_error_tracking_sentry_or_console(
    bonds: &Arc<Registry>,
    config: &dyn ConfigProvider,
    sentry: impl FnOnce() -> Arc<dyn ErrorTrackingProvider>,
    console: impl FnOnce() -> Arc<dyn ErrorTrackingProvider>,
) -> bool {
    setup_with_dev_fallback(
        bonds,
        config,
        ERROR_TRACKING,
        &["SENTRY_DSN"],
        "@molecule/api-error-tracking-console",
        sentry,
        console,
    )
}

/// Register a named (and optionally default) AI provider in `AI`.
pub fn setup_named_ai_provider(
    bonds: &Registry,
    name: &str,
    provider: Arc<dyn AiProvider>,
    set_as_default: bool,
) {
    bonds.bond_named(AI, name, provider.clone());
    if set_as_default {
        bonds.bond(AI, provider);
    }
}
