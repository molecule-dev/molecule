//! Apple OAuth redirects, ES256 client assertions, token exchange, and RS256 identity verification.

mod identity;
mod tokens;

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    http::HttpError,
    middleware::validation::trim_coercion_whitespace,
    oauth::{AuthorizeParams, OAuthProvider, OAuthUserProps, VerifyParams},
    secrets::{Definition, Definitions, SecretValue},
};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint};
use serde_json::Value;
use url::Url;

pub use identity::{AppleJwk, JWKS_CACHE_TTL, jwk_to_pem};
pub use tokens::{
    ClientCredentials, DEFAULT_CLIENT_SECRET_LIFETIME, MAX_CLIENT_SECRET_LIFETIME, Tokens,
    create_client_secret,
};

use identity::AppleKeys;

pub const APPLE_ISSUER: &str = "https://appleid.apple.com";
pub const APPLE_AUTHORIZATION_URL: &str = "https://appleid.apple.com/auth/authorize";
pub const APPLE_TOKEN_URL: &str = "https://appleid.apple.com/auth/token";
pub const APPLE_JWKS_URL: &str = "https://appleid.apple.com/auth/keys";
pub const DEFAULT_APPLE_SCOPE: &str = "name email";
pub const SERVER_NAME: &str = "apple";

type Result<T> = std::result::Result<T, HttpError>;

/// Register the values required for Sign in with Apple.
pub fn register_secrets(definitions: &Definitions) {
    for (name, description, help_url, example) in [
        (
            "OAUTH_APPLE_CLIENT_ID",
            "Apple Services ID — Apple Developer → Identifiers → create a Services ID with \"Sign in with Apple\" enabled.",
            "https://developer.apple.com/account/resources/identifiers/list/serviceId",
            Some("com.example.app.signin"),
        ),
        (
            "OAUTH_APPLE_TEAM_ID",
            "Apple Team ID — The 10-character Team ID from your Apple Developer membership details.",
            "https://developer.apple.com/account",
            Some("A1B2C3D4E5"),
        ),
        (
            "OAUTH_APPLE_KEY_ID",
            "Apple key ID — Create a \"Sign in with Apple\" key under Certificates, Identifiers & Profiles → Keys.",
            "https://developer.apple.com/account/resources/authkeys/list",
            None,
        ),
        (
            "OAUTH_APPLE_PRIVATE_KEY",
            "Apple private key (.p8) — Download the .p8 file when creating the key (one-time download) and paste its PEM contents.",
            "https://developer.apple.com/account/resources/authkeys/list",
            Some("contents of AuthKey_ABC123DEF4.p8"),
        ),
    ] {
        let mut definition = Definition::required(name, description);
        definition.help_url = Some(help_url.to_owned());
        definition.example = example.map(str::to_owned);
        definitions.register(definition);
    }
}

pub struct Options {
    pub base_url: String,
    pub fallback_redirect_uri: Option<String>,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            base_url: APPLE_ISSUER.to_owned(),
            fallback_redirect_uri: None,
            timeout: Duration::from_secs(15),
        }
    }
}

#[derive(Clone, Copy)]
pub enum ResponseMode {
    FormPost,
    Query,
    Fragment,
}

impl ResponseMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::FormPost => "form_post",
            Self::Query => "query",
            Self::Fragment => "fragment",
        }
    }
}

pub struct AuthorizationOptions<'a> {
    pub state: &'a str,
    pub redirect_uri: &'a str,
    pub scope: Option<&'a str>,
    pub nonce: Option<&'a str>,
    pub response_mode: Option<ResponseMode>,
}

pub struct AppleOAuth {
    http: ServiceClient,
    base: Url,
    credentials: ClientCredentials,
    fallback_redirect_uri: Option<String>,
    keys: AppleKeys,
    failures: Option<Arc<BondFailures>>,
}

impl AppleOAuth {
    pub fn new(credentials: ClientCredentials, options: Options) -> Result<Self> {
        let base = Url::parse(&options.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&base)
            || credentials.client_id.trim().is_empty()
            || credentials.team_id.trim().is_empty()
            || credentials.key_id.trim().is_empty()
            || credentials.private_key.expose().trim().is_empty()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let http = ServiceClient::new(base.as_str(), None, options.timeout)?;
        let keys = AppleKeys::new(ServiceClient::new(base.as_str(), None, options.timeout)?);
        Ok(Self {
            http,
            base,
            credentials,
            fallback_redirect_uri: options.fallback_redirect_uri,
            keys,
            failures: None,
        })
    }

    pub fn from_env() -> Result<Self> {
        let value = |name| std::env::var(name).map_err(|_| HttpError::InvalidConfiguration);
        Self::new(
            ClientCredentials {
                team_id: value("OAUTH_APPLE_TEAM_ID")?,
                client_id: value("OAUTH_APPLE_CLIENT_ID")?,
                key_id: value("OAUTH_APPLE_KEY_ID")?,
                private_key: SecretValue::new(value("OAUTH_APPLE_PRIVATE_KEY")?),
            },
            Options {
                fallback_redirect_uri: std::env::var("APP_ORIGIN").ok(),
                ..Options::default()
            },
        )
    }

    pub fn authorization_url(&self, options: AuthorizationOptions<'_>) -> Result<String> {
        if options.redirect_uri.is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let scope = options.scope.unwrap_or(DEFAULT_APPLE_SCOPE);
        let requires_post = scope
            .split(|character: char| !(character.is_ascii_alphanumeric() || character == '_'))
            .any(|scope| matches!(scope, "name" | "email"));
        let mode = options.response_mode.unwrap_or(if requires_post {
            ResponseMode::FormPost
        } else {
            ResponseMode::Query
        });
        self.authorization(
            options.state,
            Some(options.redirect_uri),
            "code id_token",
            mode,
            scope,
            options.nonce,
        )
    }

    fn authorization(
        &self,
        state: &str,
        redirect_uri: Option<&str>,
        response: &str,
        mode: ResponseMode,
        scope: &str,
        nonce: Option<&str>,
    ) -> Result<String> {
        if trim_coercion_whitespace(state).is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let mut url = self.base.clone();
        url.path_segments_mut()
            .map_err(|_| HttpError::InvalidConfiguration)?
            .pop_if_empty()
            .extend(["auth", "authorize"]);
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("client_id", &self.credentials.client_id);
            if let Some(uri) = redirect_uri {
                validate_redirect(uri)?;
                query.append_pair("redirect_uri", uri);
            }
            query
                .append_pair("response_type", response)
                .append_pair("response_mode", mode.as_str())
                .append_pair("scope", scope)
                .append_pair("state", state);
            if let Some(nonce) = nonce.filter(|value| !value.is_empty()) {
                query.append_pair("nonce", nonce);
            }
        }
        Ok(url.into())
    }

    pub async fn verify_id_token(
        &self,
        token: &SecretValue,
    ) -> Result<serde_json::Map<String, Value>> {
        self.keys
            .verify(token, &self.credentials.client_id, self.failures.as_deref())
            .await
    }

    /// Apple exposes no userinfo endpoint; the verified ID token claims are the user info.
    pub async fn get_user_info(
        &self,
        token: &SecretValue,
    ) -> Result<serde_json::Map<String, Value>> {
        self.verify_id_token(token).await
    }

    pub async fn clear_jwks(&self) {
        self.keys.clear().await;
    }

    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    pub(crate) fn report_failure(
        &self,
        operation: &'static str,
        error_name: &'static str,
        message: &'static str,
    ) {
        if let Some(failures) = &self.failures {
            failures.track(BondFailure {
                bond: "oauth-apple",
                operation,
                error_name,
                message: Some(message),
                detail: None,
            });
        }
    }

    fn redirect_uri<'a>(&'a self, requested: Option<&'a str>) -> Option<&'a str> {
        requested.filter(|uri| !uri.is_empty()).or_else(|| {
            self.fallback_redirect_uri
                .as_deref()
                .filter(|uri| !uri.is_empty())
        })
    }
}

#[async_trait]
impl OAuthProvider for AppleOAuth {
    fn server_name(&self) -> &'static str {
        "apple"
    }

    fn authorize_url(&self, params: AuthorizeParams<'_>) -> Result<Option<String>> {
        self.authorization(
            params.state,
            self.redirect_uri(params.redirect_uri),
            "code",
            ResponseMode::FormPost,
            DEFAULT_APPLE_SCOPE,
            None,
        )
        .map(Some)
    }

    async fn verify(&self, params: VerifyParams<'_>) -> Result<Option<OAuthUserProps>> {
        let Some(tokens) = self
            .exchange_code_for_tokens(params.code, params.redirect_uri)
            .await?
        else {
            return Ok(None);
        };
        let token = tokens.id_token.as_ref().ok_or(HttpError::InvalidResponse)?;
        let claims = self.verify_id_token(token).await?;
        let oauth_id = claims
            .get("sub")
            .and_then(Value::as_str)
            .ok_or(HttpError::InvalidResponse)?
            .to_owned();
        let email = claims
            .get("email")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let validated = matches!(claims.get("email_verified"), Some(Value::Bool(true)))
            || claims.get("email_verified").and_then(Value::as_str) == Some("true");
        let handle = email
            .as_deref()
            .filter(|email| !email.is_empty())
            .unwrap_or(&oauth_id);
        Ok(Some(OAuthUserProps {
            username: format!("{handle}@apple"),
            name: None,
            bio: None,
            avatar: None,
            email_verified: Some(email.is_some() && validated),
            email,
            oauth_server: "apple".to_owned(),
            oauth_id,
            oauth_data: claims,
        }))
    }
}

fn validate_redirect(value: &str) -> Result<()> {
    let url = Url::parse(value).map_err(|_| HttpError::InvalidRequest)?;
    if !secure_endpoint(&url)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(HttpError::InvalidRequest);
    }
    Ok(())
}
