//! Bond setup helpers and development zero-credential fallback rules matching
//! `@molecule/api-bonds-default-express`.

use std::{future::Future, pin::Pin, sync::Arc};

use molecule_api::{
    activity::ACTIVITY,
    analytics::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, User},
    bond::{Category, Registry},
    config::{CONFIG, ConfigProvider},
    database::Database,
    email::{EMAILS, EmailTransport},
    logger::{Entry, Level, Log},
    password::PASSWORD,
    payments::{PAYMENT_RECORDS, PLANS},
    rate_limit::{Options as RateOptions, RATE_LIMIT},
    secrets::SECRETS,
    two_factor::TWO_FACTOR,
};
use molecule_api_email::Capture;
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_payment_resource::{PaymentRecords, Plans, RecordError};
use molecule_api_rate_limit::Memory;
use molecule_api_secrets_env::{Env as EnvironmentSecrets, Options as SecretOptions};
use molecule_api_two_factor::Totp;

use crate::{CapturedEmail, Error};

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
