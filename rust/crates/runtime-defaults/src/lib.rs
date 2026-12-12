//! Application-scoped defaults for starting a typed Molecule API.

pub mod billing;
#[cfg(feature = "concrete-bonds")]
pub mod concrete;
pub mod handlers;
pub mod migrate;
pub mod setup;

use std::{
    collections::VecDeque,
    fmt,
    sync::{Arc, Mutex},
};

use axum::Router;
use molecule_api::{
    activity::{ACTIVITY, ActivityEvent, ActivityFuture, ActivitySink},
    bond::{MissingBond, Registry, UnresolvedBonds},
    config::{CONFIG, ConfigProvider},
    database::{DATABASE, Database},
    email::{EMAILS, EmailTransport},
    jwt::{Algorithm, JWT, JwtError, JwtProvider, configured_expiry},
    middleware::{
        body::{
            AxumBodyParser, BODY_PARSER, BodyParser, JSON_PARSER_FACTORY, JsonOptions,
            JsonParserFactory,
        },
        cookies::{
            AxumCookieParser, COOKIE_PARSER, COOKIE_PARSER_FACTORY, CookieOptions,
            CookieParserFactory,
        },
        cors::{AxumCors, CORS, CORS_FACTORY, Cors},
        upload::{AxumUploadParser, UPLOAD_PARSER_FACTORY},
    },
    password::{PASSWORD, PasswordProvider},
    payments::{PAYMENT_RECORDS, PLANS},
    rate_limit::{Limiter, Options as RateOptions, RATE_LIMIT},
    secrets::{SECRETS, SecretValue, SecretsProvider},
    server::{self, Readiness},
    two_factor::TWO_FACTOR,
};
use molecule_api_auth::{Auth, AuthConfig, PasswordResetEmail, StartupError};
use molecule_api_email::Capture;
use molecule_api_jwt_jsonwebtoken::{JsonWebToken, WebCryptoJwt};
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_password_scrypt::Scrypt;
use molecule_api_payment_resource::{PaymentRecords, Plans, RecordError, verification_router};
use molecule_api_rate_limit::Memory;
use molecule_api_secrets_env::{Env as EnvironmentSecrets, Options as SecretOptions};
use molecule_api_two_factor::Totp;

pub const SESSION_KEY: &str = "JWT_HMAC_SECRET";
const CAPTURE_CAPACITY: usize = 256;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Profile {
    Standard,
    #[default]
    Portable,
}

pub struct Options {
    pub profile: Profile,
    pub config: Arc<dyn ConfigProvider>,
    pub database: Option<Arc<dyn Database>>,
    pub email: Option<Arc<dyn EmailTransport>>,
    pub limiter: Option<Arc<dyn Limiter>>,
    pub secrets: Option<Arc<dyn SecretsProvider>>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            profile: Profile::Portable,
            config: Arc::new(molecule_api_config_env::Env::default()),
            database: None,
            email: None,
            limiter: None,
            secrets: None,
        }
    }
}

#[derive(Debug)]
pub enum Error {
    InvalidSessionKey,
    InvalidRsaSessionKey,
    InvalidSessionLifetime,
    InvalidCookieKey,
    EnvironmentSecrets,
    MissingBond(MissingBond),
    UnresolvedBonds(UnresolvedBonds),
    Auth(StartupError),
    Payments(RecordError),
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidSessionKey => {
                formatter.write_str("JWT_HMAC_SECRET must contain a valid persistent HS256 key")
            }
            Self::InvalidRsaSessionKey => formatter
                .write_str("Set valid JWT session keys through JWT_PRIVATE_KEY or JWT_KEYS_DIR"),
            Self::InvalidSessionLifetime => {
                formatter.write_str("JWT_EXPIRES_TIME must be a whole number of seconds")
            }
            Self::InvalidCookieKey => {
                formatter.write_str("SESSION_SECRET is not a valid cookie signing key")
            }
            Self::EnvironmentSecrets => {
                formatter.write_str("could not initialize environment secrets")
            }
            Self::MissingBond(error) => error.fmt(formatter),
            Self::UnresolvedBonds(error) => error.fmt(formatter),
            Self::Auth(error) => error.fmt(formatter),
            Self::Payments(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for Error {}

pub struct App {
    bonds: Arc<Registry>,
    captured_email: Option<Arc<CapturedEmail>>,
}

impl App {
    /// Build a fresh default registry after validating the secrets and middleware.
    pub fn new(options: Options) -> Result<Self, Error> {
        let jwt = configured_jwt(options.profile, options.config.as_ref())?;
        let password: Arc<dyn PasswordProvider> = match options.profile {
            Profile::Standard => Arc::new(Bcrypt::from_environment()),
            Profile::Portable => Arc::new(Scrypt::default()),
        };
        let cookie_factory = Arc::new(AxumCookieParser);
        let cookies = cookie_factory
            .create(CookieOptions {
                signing_keys: options
                    .config
                    .get("SESSION_SECRET")
                    .map(|value| vec![value]),
                ..CookieOptions::default()
            })
            .map_err(|_| Error::InvalidCookieKey)?;
        let cors = Cors::from_configuration(|name| {
            options
                .config
                .get(name)
                .map(|value| value.expose().to_owned())
        });
        let (parser, json_factory): (BodyParser, Arc<dyn JsonParserFactory>) = match options.profile
        {
            Profile::Standard => (BodyParser::default(), Arc::new(AxumBodyParser)),
            Profile::Portable => (BodyParser::hono(), Arc::new(PortableJson)),
        };
        let secrets = match options.secrets {
            Some(secrets) => secrets,
            None => {
                let cfg = options.config.clone();
                let env = EnvironmentSecrets::with_environment(
                    SecretOptions::default(),
                    Arc::new(move |name| cfg.get(name)),
                )
                .map_err(|_| Error::EnvironmentSecrets)?;
                Arc::new(env)
            }
        };

        let bonds = Arc::new(Registry::default());
        bonds.bond(CONFIG, options.config);
        if let Some(database) = options.database {
            bonds.bond(DATABASE, database);
        }
        bonds.bond(JWT, jwt);
        bonds.bond(PASSWORD, password);
        bonds.bond(TWO_FACTOR, Arc::new(Totp));
        bonds.bond(
            RATE_LIMIT,
            options
                .limiter
                .unwrap_or_else(|| Arc::new(Memory::new(RateOptions::default()))),
        );
        bonds.bond(SECRETS, secrets);
        bonds.bond(CORS, Arc::new(cors));
        bonds.bond(CORS_FACTORY, Arc::new(AxumCors));
        bonds.bond(BODY_PARSER, Arc::new(parser));
        bonds.bond(JSON_PARSER_FACTORY, json_factory);
        bonds.bond(UPLOAD_PARSER_FACTORY, Arc::new(AxumUploadParser));
        bonds.bond(COOKIE_PARSER, Arc::new(cookies));
        bonds.bond(COOKIE_PARSER_FACTORY, cookie_factory);
        let captured_email = match options.email {
            Some(email) => {
                bonds.bond(EMAILS, email);
                None
            }
            None => {
                let captured = Arc::new(CapturedEmail::new());
                bonds.bond(ACTIVITY, captured.clone());
                bonds.bond(EMAILS, Arc::new(Capture::with_sink(captured.clone(), None)));
                Some(captured)
            }
        };
        Ok(Self {
            bonds,
            captured_email,
        })
    }

    pub fn bonds(&self) -> Arc<Registry> {
        self.bonds.clone()
    }

    pub fn captured_email(&self) -> Option<Arc<CapturedEmail>> {
        self.captured_email.clone()
    }

    /// Initialize the account resources against the same bonded database and crypto providers.
    pub async fn auth(&self, config: AuthConfig) -> Result<Auth, Error> {
        let database = self.bonds.require(DATABASE).map_err(Error::MissingBond)?;
        let passwords = self.bonds.require(PASSWORD).map_err(Error::MissingBond)?;
        let two_factor = self.bonds.require(TWO_FACTOR).map_err(Error::MissingBond)?;
        let auth =
            Auth::with_jwt_registry(database, self.bonds.clone(), config, passwords, two_factor)
                .await
                .map_err(Error::Auth)?;
        let email = self.bonds.require(EMAILS).map_err(Error::MissingBond)?;
        let configuration = self.bonds.require(CONFIG).map_err(Error::MissingBond)?;
        let origin = configuration
            .get("SITE_ORIGIN")
            .filter(|value| !value.expose().is_empty())
            .or_else(|| configuration.get("APP_ORIGIN"));
        let from = configuration
            .get("EMAIL_FROM")
            .map(|value| value.expose().to_owned());
        let delivery =
            PasswordResetEmail::new(email, origin.as_ref().map(SecretValue::expose), from)
                .map_err(Error::Auth)?;
        let auth = auth.with_password_reset_email(delivery);
        auth.bond_device_service(&self.bonds);
        Ok(auth)
    }

    /// Mount the account, device, OAuth, and payment endpoints on the bonded database.
    pub async fn resource_routes(&self, config: AuthConfig) -> Result<Router, Error> {
        let database = self.bonds.require(DATABASE).map_err(Error::MissingBond)?;
        let auth = self.auth(config).await?;
        let config = self.bonds.require(CONFIG).map_err(Error::MissingBond)?;
        let origin = config.get("APP_ORIGIN");
        let oauth = auth
            .oauth_router(self.bonds.clone(), origin.as_ref().map(SecretValue::expose))
            .map_err(Error::Auth)?;
        let routes = auth.router().merge(oauth);
        let records = Arc::new(
            PaymentRecords::open(database)
                .await
                .map_err(Error::Payments)?,
        );
        self.bonds.get_or_bond(PLANS, Arc::new(Plans::from_env()));
        self.bonds.get_or_bond(PAYMENT_RECORDS, records.clone());
        let payments = verification_router(auth, self.bonds.clone(), records)
            .await
            .map_err(Error::Payments)?;
        Ok(routes.merge(payments))
    }

    pub fn router(
        &self,
        api: Router,
        before_body_parser: Router,
        readiness: Arc<dyn Readiness>,
        production: bool,
    ) -> Result<Router, Error> {
        self.bonds
            .validate_bonds()
            .map_err(Error::UnresolvedBonds)?;
        server::portable_router(
            api,
            before_body_parser,
            self.bonds.clone(),
            readiness,
            production,
        )
        .map_err(Error::MissingBond)
    }

    /// Compose the API and root routes that need access to the original body.
    pub fn router_with_root_routes(
        &self,
        api: Router,
        root_before_body_parser: Router,
        readiness: Arc<dyn Readiness>,
        production: bool,
    ) -> Result<Router, Error> {
        self.bonds
            .validate_bonds()
            .map_err(Error::UnresolvedBonds)?;
        server::portable_router_with_root_routes(
            api,
            root_before_body_parser,
            self.bonds.clone(),
            readiness,
            production,
        )
        .map_err(Error::MissingBond)
    }
}

fn configured_jwt(
    profile: Profile,
    config: &dyn ConfigProvider,
) -> Result<Arc<dyn JwtProvider>, Error> {
    let pem_signer = JsonWebToken::configured_asymmetric(config).map_err(|error| match error {
        JwtError::InvalidClaims => Error::InvalidSessionLifetime,
        _ => Error::InvalidRsaSessionKey,
    })?;
    if let Some(provider) = pem_signer {
        return Ok(Arc::new(provider));
    }
    let expiry = configured_expiry(config).map_err(|_| Error::InvalidSessionLifetime)?;
    let signing_key = config.get(SESSION_KEY).ok_or(Error::InvalidSessionKey)?;
    match profile {
        Profile::Standard => Ok(Arc::new(
            JsonWebToken::hmac(Algorithm::HS256, signing_key.expose().as_bytes())
                .map_err(|_| Error::InvalidSessionKey)?
                .with_expiry(expiry)
                .map_err(|_| Error::InvalidSessionLifetime)?,
        )),
        Profile::Portable => Ok(Arc::new(
            WebCryptoJwt::new(&signing_key, Some(expiry.as_secs()))
                .map_err(|_| Error::InvalidSessionKey)?,
        )),
    }
}

struct PortableJson;

impl JsonParserFactory for PortableJson {
    fn create(&self, options: JsonOptions) -> BodyParser {
        BodyParser::hono_json(Some(options))
    }

    fn create_default(&self) -> BodyParser {
        BodyParser::hono_json(None)
    }
}

/// The bounded, in-memory mail capture used when no delivery provider is configured.
/// Entries may contain account recovery credentials. Expose them only through trusted tooling.
pub struct CapturedEmail {
    messages: Mutex<VecDeque<ActivityEvent>>,
}

impl CapturedEmail {
    pub(crate) fn new() -> Self {
        Self {
            messages: Mutex::new(VecDeque::new()),
        }
    }

    pub fn take(&self) -> Vec<ActivityEvent> {
        self.messages
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain(..)
            .collect()
    }
}

impl ActivitySink for CapturedEmail {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_> {
        Box::pin(async move {
            let mut messages = self
                .messages
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if messages.len() == CAPTURE_CAPACITY {
                messages.pop_front();
            }
            messages.push_back(event);
            Ok(())
        })
    }
}
