//! External OAuth authorization-code providers.

pub mod client;
mod jwks;

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, USER_AGENT};
use http::{HeaderValue, Method, StatusCode};
use molecule_api::analytics::{BondFailure, BondFailures};
use molecule_api::http::HttpError;
use molecule_api::middleware::validation::trim_coercion_whitespace;
use molecule_api::oauth::{AuthorizeParams, OAuthProvider, OAuthUserProps, VerifyParams};
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use url::{Url, form_urlencoded};

use jwks::{KeyFailure, MicrosoftKeys};
pub use jwks::{MicrosoftClaims, microsoft_issuers};

/// Default Microsoft OAuth scopes requested when none are supplied.
pub const MICROSOFT_DEFAULT_SCOPE: &str = "openid email profile User.Read";
/// Default Microsoft Graph `/me` endpoint.
pub const MICROSOFT_GRAPH_ME_URL: &str = "https://graph.microsoft.com/v1.0/me";

/// Build the Microsoft Entra ID JWKS discovery URL for a tenant.
pub fn microsoft_jwks_url(tenant: &str) -> Url {
    let tenant = if tenant.is_empty() { "common" } else { tenant };
    let mut endpoint = Url::parse("https://login.microsoftonline.com").expect("valid base URL");
    endpoint
        .path_segments_mut()
        .expect("HTTP URL accepts path segments")
        .push(tenant)
        .extend(["discovery", "v2.0", "keys"]);
    endpoint
}

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const EXCHANGE_OPERATION: &str = "exchangeCodeForTokens";
const REFRESH_OPERATION: &str = "refreshAccessToken";
const PROFILE_OPERATION: &str = "getUserInfo";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    Discord,
    Facebook,
    Google,
    Github,
    LinkedIn,
    Microsoft,
    Slack,
    Twitter,
}

impl Kind {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Discord => "discord",
            Self::Facebook => "facebook",
            Self::Google => "google",
            Self::Github => "github",
            Self::LinkedIn => "linkedin",
            Self::Microsoft => "microsoft",
            Self::Slack => "slack",
            Self::Twitter => "twitter",
        }
    }

    const fn prefix(self) -> &'static str {
        match self {
            Self::Discord => "OAUTH_DISCORD",
            Self::Facebook => "OAUTH_FACEBOOK",
            Self::Google => "OAUTH_GOOGLE",
            Self::Github => "OAUTH_GITHUB",
            Self::LinkedIn => "OAUTH_LINKEDIN",
            Self::Microsoft => "OAUTH_MICROSOFT",
            Self::Slack => "OAUTH_SLACK",
            Self::Twitter => "OAUTH_TWITTER",
        }
    }

    const fn default_scope(self) -> &'static str {
        match self {
            Self::Discord => "identify email",
            Self::Facebook => "email,public_profile",
            Self::Google => "openid email profile",
            Self::Github => "read:user user:email",
            Self::LinkedIn | Self::Slack => "openid profile email",
            Self::Microsoft => "openid email profile User.Read",
            Self::Twitter => "users.read tweet.read",
        }
    }

    const fn uses_pkce(self) -> bool {
        !matches!(self, Self::Facebook | Self::LinkedIn)
    }

    pub fn register_secrets(self, definitions: &Definitions) {
        let metadata = match self {
            Self::Discord => (
                "Discord OAuth client ID — Discord Developer Portal → Applications → OAuth2 → General; add your app origin as a Redirect URI.",
                "Discord OAuth client secret — Shown under OAuth2 → General in the Discord Developer Portal.",
                "https://discord.com/developers/applications",
                Some("1234567890123456789"),
            ),
            Self::Facebook => (
                "Facebook App ID — Meta for Developers → Your App → App Settings → Basic; add your app origin under Facebook Login → Settings → Valid OAuth Redirect URIs.",
                "Facebook App Secret — Shown under App Settings → Basic in Meta for Developers.",
                "https://developers.facebook.com/apps/",
                Some("123456789012345"),
            ),
            Self::Github => (
                "GitHub OAuth client ID — GitHub → Settings → Developer settings → OAuth Apps → New OAuth App; set the Authorization callback URL to your APP ORIGIN plus each page path that starts OAuth (e.g. {appUrl} and {appUrl}/login) — the API sends redirect_uri = APP_ORIGIN + the initiating page path.",
                "GitHub OAuth client secret — Generate a client secret on your GitHub OAuth App page.",
                "https://github.com/settings/developers",
                Some("Iv1.abc123..."),
            ),
            Self::Google => (
                "Google OAuth client ID — Google Cloud Console → APIs & Services → Credentials → Create OAuth 2.0 Client ID (Web application); add your app origin as an authorized JavaScript origin, and the app origin plus each page path that starts OAuth (e.g. {appUrl}/login) as authorized redirect URIs.",
                "Google OAuth client secret — Shown when creating the OAuth 2.0 Client ID in Google Cloud Console.",
                "https://console.cloud.google.com/apis/credentials",
                Some("1234567890-abc.apps.googleusercontent.com"),
            ),
            Self::LinkedIn => (
                "LinkedIn OAuth Client ID — LinkedIn Developer Portal → Your App → Products → add \"Sign In with LinkedIn using OpenID Connect\"; copy Client ID from Auth tab and add your app origin to Authorized redirect URLs.",
                "LinkedIn OAuth Client Secret — Shown under the Auth tab in the LinkedIn Developer Portal.",
                "https://www.linkedin.com/developers/apps",
                None,
            ),
            Self::Microsoft => (
                "Microsoft application (client) ID — Microsoft Entra ID → App registrations → New registration; copy the Application (client) ID.",
                "Microsoft client secret — App registration → Certificates & secrets → New client secret; copy the Value.",
                "https://entra.microsoft.com/",
                None,
            ),
            Self::Slack => (
                "Slack OAuth client ID — Slack API Apps → Basic Information → App Credentials; add your app origin under OAuth & Permissions → Redirect URLs and enable Public Distribution.",
                "Slack OAuth client secret — Shown under Basic Information → App Credentials in Slack API Apps.",
                "https://api.slack.com/apps",
                Some("123456789012.3456789012345"),
            ),
            Self::Twitter => (
                "X (Twitter) OAuth client ID — Create a project + app in the X developer portal, enable OAuth 2.0, and copy the client ID.",
                "X (Twitter) OAuth client secret — Shown when enabling OAuth 2.0 for your app in the X developer portal.",
                "https://developer.x.com/en/portal/dashboard",
                None,
            ),
        };
        let prefix = self.prefix();
        let (id, secret, help_url, example) = metadata;
        let secret_example = (self == Self::Google).then_some("GOCSPX-...");
        for (suffix, description, example) in [
            ("CLIENT_ID", id, example),
            ("CLIENT_SECRET", secret, secret_example),
        ] {
            let mut definition = Definition::required(format!("{prefix}_{suffix}"), description);
            definition.help_url = Some(help_url.to_owned());
            definition.example = example.map(str::to_owned);
            definitions.register(definition);
        }
        if self == Self::Microsoft {
            let mut tenant = Definition::required(
                "OAUTH_MICROSOFT_TENANT_ID",
                "Microsoft directory (tenant) ID — Copy the Directory (tenant) ID from the app registration overview, or use \"common\" for multi-tenant.",
            );
            tenant.required = false;
            tenant.help_url = Some("https://entra.microsoft.com/".into());
            tenant.example = Some("common".into());
            definitions.register(tenant);
        }
    }
}

pub struct Options {
    pub authorize_endpoint: Url,
    pub token_endpoint: Url,
    pub profile_endpoint: Url,
    pub emails_endpoint: Option<Url>,
    pub jwks_endpoint: Option<Url>,
    pub tenant: String,
    pub redirect_uri: Option<String>,
    pub scope: String,
}

impl Options {
    pub fn for_provider(kind: Kind, tenant: Option<&str>) -> Result<Self, HttpError> {
        let tenant = tenant
            .filter(|tenant| !tenant.is_empty())
            .unwrap_or("common");
        let microsoft = |suffix: &str| {
            let mut endpoint =
                Url::parse("https://login.microsoftonline.com").expect("valid base URL");
            endpoint
                .path_segments_mut()
                .expect("HTTP URL accepts path segments")
                .push(tenant)
                .extend(suffix.split('/'));
            endpoint
        };
        let defaults = |url| Url::parse(url).expect("valid built-in OAuth endpoint");
        let (authorize_endpoint, token_endpoint, profile_endpoint, emails_endpoint, jwks_endpoint) =
            match kind {
                Kind::Discord => (
                    defaults("https://discord.com/oauth2/authorize"),
                    defaults("https://discord.com/api/oauth2/token"),
                    defaults("https://discord.com/api/users/@me"),
                    None,
                    None,
                ),
                Kind::Facebook => (
                    defaults("https://www.facebook.com/dialog/oauth"),
                    defaults("https://graph.facebook.com/oauth/access_token"),
                    defaults(
                        "https://graph.facebook.com/me?fields=id,name,email,picture.type(large)",
                    ),
                    None,
                    None,
                ),
                Kind::Google => (
                    defaults("https://accounts.google.com/o/oauth2/v2/auth"),
                    defaults("https://www.googleapis.com/oauth2/v4/token"),
                    defaults("https://www.googleapis.com/oauth2/v3/userinfo"),
                    None,
                    None,
                ),
                Kind::Github => (
                    defaults("https://github.com/login/oauth/authorize"),
                    defaults("https://github.com/login/oauth/access_token"),
                    defaults("https://api.github.com/user"),
                    Some(defaults("https://api.github.com/user/emails")),
                    None,
                ),
                Kind::LinkedIn => (
                    defaults("https://www.linkedin.com/oauth/v2/authorization"),
                    defaults("https://www.linkedin.com/oauth/v2/accessToken"),
                    defaults("https://api.linkedin.com/v2/userinfo"),
                    None,
                    None,
                ),
                Kind::Microsoft => (
                    microsoft("oauth2/v2.0/authorize"),
                    microsoft("oauth2/v2.0/token"),
                    defaults("https://graph.microsoft.com/v1.0/me"),
                    None,
                    Some(microsoft("discovery/v2.0/keys")),
                ),
                Kind::Slack => (
                    defaults("https://slack.com/openid/connect/authorize"),
                    defaults("https://slack.com/api/openid.connect.token"),
                    defaults("https://slack.com/api/openid.connect.userInfo"),
                    None,
                    None,
                ),
                Kind::Twitter => (
                    defaults("https://x.com/i/oauth2/authorize"),
                    defaults("https://api.twitter.com/2/oauth2/token"),
                    defaults("https://api.twitter.com/2/users/me"),
                    None,
                    None,
                ),
            };
        Ok(Self {
            authorize_endpoint,
            token_endpoint,
            profile_endpoint,
            emails_endpoint,
            jwks_endpoint,
            tenant: tenant.to_owned(),
            redirect_uri: None,
            scope: kind.default_scope().to_owned(),
        })
    }
}

pub struct ExternalOAuth {
    kind: Kind,
    client_id: Option<String>,
    client_secret: Option<SecretValue>,
    authorize_endpoint: Url,
    token_endpoint: OAuthEndpoint,
    profile_endpoint: OAuthEndpoint,
    emails_endpoint: Option<OAuthEndpoint>,
    microsoft_keys: Option<MicrosoftKeys>,
    redirect_uri: Option<String>,
    scope: String,
    failures: Option<Arc<BondFailures>>,
}

enum OAuthFailure {
    Configuration,
    Transport,
    Response,
    GrantRejected,
    RejectedCode,
    MissingToken,
    EmailLookup,
}

struct OAuthEndpoint {
    client: ServiceClient,
    query: Vec<(String, String)>,
}

impl OAuthEndpoint {
    fn new(mut url: Url) -> Result<Self, HttpError> {
        let query = url.query_pairs().into_owned().collect();
        url.set_query(None);
        Ok(Self {
            client: service(&url)?,
            query,
        })
    }
}

#[derive(Debug)]
pub struct TokenSet {
    pub access_token: SecretValue,
    pub id_token: Option<SecretValue>,
    pub refresh_token: Option<SecretValue>,
    pub token_type: String,
    pub expires_in: Option<u64>,
    pub scope: Option<String>,
}

#[derive(Deserialize)]
struct TokenResponse {
    ok: Option<Value>,
    access_token: Option<String>,
    id_token: Option<String>,
    refresh_token: Option<String>,
    token_type: Option<String>,
    expires_in: Option<u64>,
    scope: Option<String>,
    error: Option<Value>,
    error_description: Option<String>,
}

impl ExternalOAuth {
    pub fn new(
        kind: Kind,
        client_id: Option<String>,
        client_secret: Option<SecretValue>,
        mut options: Options,
    ) -> Result<Self, HttpError> {
        validate_endpoint(&options.authorize_endpoint)?;
        if kind == Kind::Twitter
            && !options
                .profile_endpoint
                .query_pairs()
                .any(|(key, _)| key == "user.fields")
        {
            options
                .profile_endpoint
                .query_pairs_mut()
                .append_pair("user.fields", "description,profile_image_url");
        }
        Ok(Self {
            kind,
            client_id: nonempty(client_id),
            client_secret: client_secret.filter(|value| !value.expose().is_empty()),
            authorize_endpoint: options.authorize_endpoint,
            token_endpoint: OAuthEndpoint::new(options.token_endpoint)?,
            profile_endpoint: OAuthEndpoint::new(options.profile_endpoint)?,
            emails_endpoint: options
                .emails_endpoint
                .map(OAuthEndpoint::new)
                .transpose()?,
            microsoft_keys: options
                .jwks_endpoint
                .as_ref()
                .map(service)
                .transpose()?
                .map(|client| MicrosoftKeys::new(client, options.tenant)),
            redirect_uri: nonempty(options.redirect_uri),
            scope: options.scope,
            failures: None,
        })
    }

    /// Report provider failures through the application's bounded analytics reporter.
    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    fn report_failure(&self, operation: &'static str, failure: OAuthFailure) {
        let Some(failures) = self.failures.as_ref() else {
            return;
        };
        let bond = match self.kind {
            Kind::Discord => "oauth-discord",
            Kind::Facebook => "oauth-facebook",
            Kind::Github => "oauth-github",
            Kind::Google => "oauth-google",
            Kind::LinkedIn => "oauth-linkedin",
            Kind::Microsoft => "oauth-microsoft",
            Kind::Slack => "oauth-slack",
            Kind::Twitter => "oauth-twitter",
        };
        let request_failed = "OAuth provider request failed";
        let missing_token = "Token response contained no access token";
        let (error_name, message) = match failure {
            OAuthFailure::Configuration => ("OAuthConfigurationError", request_failed),
            OAuthFailure::Transport => ("OAuthTransportError", request_failed),
            OAuthFailure::Response => ("OAuthResponseError", request_failed),
            OAuthFailure::GrantRejected => ("OAuthGrantRejected", missing_token),
            OAuthFailure::RejectedCode => ("OAuthGrantRejected", "Authorization code rejected"),
            OAuthFailure::MissingToken => ("OAuthResponseError", missing_token),
            OAuthFailure::EmailLookup => ("Error", "Email lookup failed"),
        };
        let message = if self.kind == Kind::Microsoft {
            "Microsoft OAuth request failed"
        } else {
            message
        };
        failures.track(BondFailure {
            bond,
            operation,
            error_name,
            message: Some(message),
            detail: None,
        });
    }

    pub fn from_environment(kind: Kind) -> Result<Self, HttpError> {
        Self::from_env_with(kind, |key| std::env::var(key).ok())
    }

    /// Construct an OAuth provider from an arbitrary environment lookup function.
    pub fn from_env_with<F>(kind: Kind, mut get: F) -> Result<Self, HttpError>
    where
        F: FnMut(&str) -> Option<String>,
    {
        let mut read = |key: &str| nonempty(get(&format!("{}_{key}", kind.prefix())));
        let tenant = read("TENANT_ID");
        let mut options = Options::for_provider(kind, tenant.as_deref())?;
        for (property, key) in [
            (&mut options.authorize_endpoint, "AUTHORIZE_URL"),
            (&mut options.token_endpoint, "TOKEN_URL"),
            (&mut options.profile_endpoint, "USER_URL"),
        ] {
            if let Some(value) = read(key) {
                *property = Url::parse(&value).map_err(|_| HttpError::InvalidConfiguration)?;
            }
        }
        if let Some(value) = read("EMAILS_URL") {
            options.emails_endpoint =
                Some(Url::parse(&value).map_err(|_| HttpError::InvalidConfiguration)?);
        }
        let client_id = read("CLIENT_ID");
        let client_secret = read("CLIENT_SECRET").map(SecretValue::new);
        options.redirect_uri = get("APP_ORIGIN");
        Self::new(kind, client_id, client_secret, options)
    }

    /// Build the authorization URL, optionally overriding the provider's default scope.
    pub fn authorize_url_with_scope(
        &self,
        params: AuthorizeParams<'_>,
        scope_override: Option<&str>,
    ) -> Result<Option<String>, HttpError> {
        let Some(client_id) = &self.client_id else {
            return Ok(None);
        };
        if trim_coercion_whitespace(params.state).is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let scope = scope_override
            .filter(|value| !value.is_empty())
            .unwrap_or(self.scope.as_str());
        let mut url = self.authorize_endpoint.clone();
        let reserved = [
            "client_id",
            "redirect_uri",
            "response_type",
            "response_mode",
            "state",
            "scope",
            "code_challenge",
            "code_challenge_method",
        ];
        let existing: Vec<_> = url
            .query_pairs()
            .into_owned()
            .filter(|(key, _)| !reserved.contains(&key.as_str()))
            .collect();
        {
            let mut query = url.query_pairs_mut();
            query.clear().extend_pairs(existing).extend_pairs([
                ("client_id", client_id.as_str()),
                ("state", params.state),
                ("scope", scope),
            ]);
            if self.kind != Kind::Github {
                query.append_pair("response_type", "code");
            }
            if self.kind == Kind::Microsoft {
                query.append_pair("response_mode", "query");
            }
            if let Some(redirect) = params.redirect_uri.filter(|value| !value.is_empty()) {
                query.append_pair("redirect_uri", redirect);
            }
            if let Some(challenge) = params
                .code_challenge
                .filter(|value| !value.is_empty() && self.kind.uses_pkce())
            {
                query.append_pair("code_challenge", challenge).append_pair(
                    "code_challenge_method",
                    params.code_challenge_method.as_str(),
                );
            }
        }
        Ok(Some(url.to_string()))
    }

    pub async fn exchange_code(
        &self,
        params: VerifyParams<'_>,
    ) -> Result<Option<TokenSet>, HttpError> {
        if params.code.is_empty() && self.kind == Kind::Github {
            return Ok(None);
        }
        self.token(
            EXCHANGE_OPERATION,
            &[
                ("code", Some(params.code)),
                (
                    "grant_type",
                    (self.kind != Kind::Facebook).then_some("authorization_code"),
                ),
                (
                    "code_verifier",
                    params.code_verifier.filter(|_| self.kind.uses_pkce()),
                ),
                (
                    "redirect_uri",
                    params
                        .redirect_uri
                        .filter(|uri| !uri.is_empty())
                        .or(self.redirect_uri.as_deref()),
                ),
            ],
        )
        .await
    }

    pub async fn refresh_access_token(
        &self,
        refresh_token: &SecretValue,
    ) -> Result<TokenSet, HttpError> {
        if self.kind != Kind::Microsoft || refresh_token.expose().is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        self.token(
            REFRESH_OPERATION,
            &[
                ("grant_type", Some("refresh_token")),
                ("refresh_token", Some(refresh_token.expose())),
            ],
        )
        .await?
        .ok_or(HttpError::Rejected(400))
    }

    pub async fn verify_id_token(&self, token: &SecretValue) -> Result<MicrosoftClaims, HttpError> {
        let keys = self
            .microsoft_keys
            .as_ref()
            .ok_or(HttpError::InvalidConfiguration)?;
        let audience = self
            .client_id
            .as_deref()
            .ok_or(HttpError::InvalidConfiguration)?;
        keys.verify(token, audience).await.map_err(|failure| {
            let report =
                |operation: &'static str, error_name: &'static str, message: &'static str| {
                    if let Some(failures) = &self.failures {
                        failures.track(BondFailure {
                            bond: "oauth-microsoft",
                            operation,
                            error_name,
                            message: Some(message),
                            detail: None,
                        });
                    }
                };
            match failure {
                KeyFailure::Validation(error) => {
                    report("verifyIdToken", "Error", "ID token validation failed");
                    error
                }
                KeyFailure::Request(error) => {
                    report("getJwks", "Error", "Signing key request failed");
                    error
                }
                KeyFailure::Empty => {
                    report("getJwks", "Error", "Empty signing key response");
                    report("verifyIdToken", "Error", "ID token validation failed");
                    HttpError::InvalidResponse
                }
            }
        })
    }

    pub async fn clear_jwks_cache(&self) -> Result<(), HttpError> {
        let keys = self
            .microsoft_keys
            .as_ref()
            .ok_or(HttpError::InvalidConfiguration)?;
        keys.clear().await;
        Ok(())
    }

    pub async fn get_user_info(
        &self,
        access_token: &SecretValue,
    ) -> Result<OAuthUserProps, HttpError> {
        bearer_value(access_token.expose())
            .inspect_err(|_| self.report_failure(PROFILE_OPERATION, OAuthFailure::Response))?;
        let mut profile: Map<String, Value> = fetch_bearer(&self.profile_endpoint, access_token)
            .await
            .inspect_err(|_| self.report_failure(PROFILE_OPERATION, OAuthFailure::Transport))?;
        if self.kind == Kind::Slack && profile.get("ok") == Some(&Value::Bool(false)) {
            self.report_failure(PROFILE_OPERATION, OAuthFailure::Response);
            return Err(HttpError::InvalidResponse);
        }
        if self.kind == Kind::Twitter {
            let Some(Value::Object(data)) = profile.remove("data") else {
                self.report_failure(PROFILE_OPERATION, OAuthFailure::Response);
                return Err(HttpError::InvalidResponse);
            };
            profile = data;
        }
        let id = profile_identifier(self.kind, &mut profile)
            .inspect_err(|_| self.report_failure(PROFILE_OPERATION, OAuthFailure::Response))?;
        let emails = match &self.emails_endpoint {
            Some(client) if self.kind == Kind::Github => {
                fetch_bearer::<Vec<Value>>(client, access_token)
                    .await
                    .inspect_err(|_| self.report_failure("getEmails", OAuthFailure::EmailLookup))
                    .unwrap_or_default()
            }
            _ => Vec::new(),
        };
        profile_user(self.kind, profile, id, &emails)
    }

    async fn token(
        &self,
        operation: &'static str,
        exchange: &[(&str, Option<&str>)],
    ) -> Result<Option<TokenSet>, HttpError> {
        let (Some(client_id), Some(secret)) =
            (self.client_id.as_deref(), self.client_secret.as_ref())
        else {
            self.report_failure(operation, OAuthFailure::Configuration);
            return Err(HttpError::InvalidConfiguration);
        };
        let form = form_urlencoded::Serializer::new(String::new())
            .extend_pairs(
                [
                    ("client_id", Some(client_id)),
                    (
                        "client_secret",
                        (self.kind != Kind::Twitter).then_some(secret.expose()),
                    ),
                ]
                .into_iter()
                .chain(exchange.iter().copied())
                .filter_map(|(name, value)| {
                    value
                        .filter(|value| !value.is_empty())
                        .map(|value| (name, value))
                }),
            )
            .finish();
        let mut request = self
            .token_endpoint
            .client
            .request_endpoint(Method::POST)
            .query(&self.token_endpoint.query)
            .header(ACCEPT, "application/json")
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .header(USER_AGENT, "molecule-rust")
            .body(form);
        if self.kind == Kind::Twitter {
            let encoded = STANDARD.encode(format!("{client_id}:{}", secret.expose()));
            let mut basic = HeaderValue::from_str(&format!("Basic {encoded}"))
                .map_err(|_| HttpError::InvalidConfiguration)?;
            basic.set_sensitive(true);
            request = request.header(AUTHORIZATION, basic);
        }
        let response = send(request)
            .await
            .inspect_err(|_| self.report_failure(operation, OAuthFailure::Transport))?;
        let status = response.status();
        if !status.is_success() && (status != StatusCode::BAD_REQUEST || self.kind == Kind::Github)
        {
            self.report_failure(operation, OAuthFailure::Transport);
            return Err(HttpError::Rejected(status.as_u16()));
        }
        let body: TokenResponse = json(response).await.map_err(|error| {
            if matches!(self.kind, Kind::Twitter | Kind::Microsoft)
                && status == StatusCode::BAD_REQUEST
            {
                self.report_failure(operation, OAuthFailure::Transport);
                HttpError::Rejected(status.as_u16())
            } else {
                self.report_failure(operation, OAuthFailure::Response);
                error
            }
        })?;
        let error_code = body.error.as_ref().and_then(Value::as_str);
        let slack_grant_rejected = self.kind == Kind::Slack
            && matches!(
                error_code,
                Some("invalid_grant" | "invalid_code" | "code_already_used")
            );
        if status == StatusCode::BAD_REQUEST {
            let rejected = error_code == Some("invalid_grant")
                || slack_grant_rejected
                || (self.kind == Kind::Facebook
                    && body.error.as_ref().is_some_and(facebook_code_rejected))
                || (self.kind == Kind::Twitter
                    && error_code == Some("invalid_request")
                    && body.error_description.as_deref().is_some_and(|text| {
                        text.to_ascii_lowercase().contains("authorization code")
                    }));
            return if rejected {
                self.report_failure(operation, OAuthFailure::RejectedCode);
                Ok(None)
            } else {
                self.report_failure(operation, OAuthFailure::Transport);
                Err(HttpError::Rejected(status.as_u16()))
            };
        }
        let slack_token_rejected = self.kind == Kind::Slack && body.ok == Some(Value::Bool(false));
        if slack_token_rejected
            && matches!(
                error_code,
                Some("invalid_client" | "invalid_client_id" | "bad_client_secret")
            )
        {
            self.report_failure(operation, OAuthFailure::Configuration);
            return Err(HttpError::InvalidConfiguration);
        }
        let Some(access_token) = nonempty(body.access_token).filter(|_| !slack_token_rejected)
        else {
            let rejected = match self.kind {
                Kind::Github => error_code == Some("bad_verification_code"),
                Kind::Discord | Kind::Google | Kind::LinkedIn | Kind::Twitter => {
                    error_code == Some("invalid_grant")
                }
                Kind::Slack => slack_grant_rejected,
                _ => false,
            };
            let failure = if rejected {
                OAuthFailure::GrantRejected
            } else {
                OAuthFailure::MissingToken
            };
            self.report_failure(operation, failure);
            return if self.kind == Kind::Microsoft {
                Err(HttpError::InvalidResponse)
            } else {
                Ok(None)
            };
        };
        bearer_value(&access_token)
            .inspect_err(|_| self.report_failure(operation, OAuthFailure::Response))?;
        Ok(Some(TokenSet {
            access_token: SecretValue::new(access_token),
            id_token: nonempty(body.id_token).map(SecretValue::new),
            refresh_token: nonempty(body.refresh_token).map(SecretValue::new),
            token_type: nonempty(body.token_type).unwrap_or_else(|| "Bearer".to_owned()),
            expires_in: body.expires_in,
            scope: nonempty(body.scope),
        }))
    }
}

#[async_trait]
impl OAuthProvider for ExternalOAuth {
    fn server_name(&self) -> &'static str {
        self.kind.name()
    }

    fn authorize_url(&self, params: AuthorizeParams<'_>) -> Result<Option<String>, HttpError> {
        self.authorize_url_with_scope(params, None)
    }

    async fn verify(&self, params: VerifyParams<'_>) -> Result<Option<OAuthUserProps>, HttpError> {
        let Some(token) = self.exchange_code(params).await? else {
            return Ok(None);
        };
        self.get_user_info(&token.access_token).await.map(Some)
    }
}

fn validate_endpoint(url: &Url) -> Result<(), HttpError> {
    if !secure_endpoint(url)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(HttpError::InvalidConfiguration);
    }
    Ok(())
}

fn service(url: &Url) -> Result<ServiceClient, HttpError> {
    validate_endpoint(url)?;
    ServiceClient::new(url.as_str(), None, REQUEST_TIMEOUT)
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.is_empty())
}

fn bearer_value(token: &str) -> Result<HeaderValue, HttpError> {
    if token.is_empty() || !token.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(HttpError::InvalidResponse);
    }
    let mut header = HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| HttpError::InvalidResponse)?;
    header.set_sensitive(true);
    Ok(header)
}

fn facebook_code_rejected(error: &Value) -> bool {
    error.get("type").and_then(Value::as_str) == Some("OAuthException")
        && error.get("code").and_then(Value::as_u64) == Some(100)
        && matches!(
            error.get("error_subcode").and_then(Value::as_u64),
            Some(36007..=36009)
        )
}

async fn fetch_bearer<T: DeserializeOwned>(
    endpoint: &OAuthEndpoint,
    access_token: &SecretValue,
) -> Result<T, HttpError> {
    let response = send(
        endpoint
            .client
            .request_endpoint(Method::GET)
            .query(&endpoint.query)
            .header(ACCEPT, "application/json")
            .header(USER_AGENT, "molecule-rust")
            .header(AUTHORIZATION, bearer_value(access_token.expose())?),
    )
    .await?;
    json(accepted(response)?).await
}

fn profile_identifier(kind: Kind, data: &mut Map<String, Value>) -> Result<String, HttpError> {
    let key = if matches!(kind, Kind::Google | Kind::LinkedIn | Kind::Slack) {
        "sub"
    } else {
        "id"
    };
    let value = data.get(key).ok_or(HttpError::InvalidResponse)?;
    if let Some(id) = value
        .as_str()
        .filter(|id| !trim_coercion_whitespace(id).is_empty())
    {
        return Ok(id.to_owned());
    }
    let id = value
        .as_f64()
        .filter(|id| {
            kind == Kind::Github && (1.0..=MAX_SAFE_INTEGER).contains(id) && id.fract() == 0.0
        })
        .ok_or(HttpError::InvalidResponse)? as u64;
    data.insert(key.to_owned(), id.into());
    Ok(id.to_string())
}

fn github_verified_email(entries: &[Value]) -> Option<&str> {
    let mut verified = entries.iter().filter_map(|entry| {
        let email = entry
            .get("email")?
            .as_str()
            .filter(|email| !email.is_empty())?;
        (entry.get("verified").and_then(Value::as_bool) == Some(true)).then_some((
            email,
            entry.get("primary").and_then(Value::as_bool) == Some(true),
        ))
    });
    verified
        .clone()
        .find(|(_, primary)| *primary)
        .or_else(|| verified.next())
        .map(|(email, _)| email)
}

fn profile_user(
    kind: Kind,
    mut data: Map<String, Value>,
    id: String,
    emails: &[Value],
) -> Result<OAuthUserProps, HttpError> {
    let field = |key| {
        data.get(key)
            .and_then(Value::as_str)
            .filter(|value| !trim_coercion_whitespace(value).is_empty())
    };
    let display_field = |key| {
        data.get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
    };
    let name_from_parts = |first, last| {
        nonempty(Some(
            [field(first), field(last)]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" "),
        ))
    };
    let trimmed_name_from_parts = |first, last| {
        let full_name = [display_field(first), display_field(last)]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" ");
        nonempty(Some(trim_coercion_whitespace(&full_name).to_owned()))
    };
    let (username, name, bio, avatar, email, verified) = match kind {
        Kind::Discord => {
            const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
                .remove(b'-')
                .remove(b'_')
                .remove(b'.')
                .remove(b'!')
                .remove(b'~')
                .remove(b'*')
                .remove(b'\'')
                .remove(b'(')
                .remove(b')');
            let email = display_field("email");
            let handle = display_field("username");
            let avatar = display_field("avatar").map(|hash| {
                let id = utf8_percent_encode(&id, COMPONENT);
                let hash = utf8_percent_encode(hash, COMPONENT);
                format!("https://cdn.discordapp.com/avatars/{id}/{hash}.png")
            });
            (
                handle.unwrap_or(&id).to_owned(),
                display_field("global_name").or(handle).map(str::to_owned),
                None,
                avatar,
                email.map(str::to_owned),
                email.is_some() && data.get("verified").and_then(Value::as_bool) == Some(true),
            )
        }
        Kind::Facebook => {
            let email = display_field("email");
            let picture = data.get("picture").and_then(|value| value.get("data"));
            let avatar = picture
                .filter(|value| value.get("is_silhouette").and_then(Value::as_bool) != Some(true))
                .and_then(|value| value.get("url"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            (
                email.unwrap_or(&id).to_owned(),
                display_field("name").map(str::to_owned),
                None,
                avatar,
                email.map(str::to_owned),
                false,
            )
        }
        Kind::Google | Kind::LinkedIn => {
            let email = display_field("email");
            (
                email.unwrap_or(&id).to_owned(),
                display_field("name")
                    .map(str::to_owned)
                    .or_else(|| trimmed_name_from_parts("given_name", "family_name")),
                None,
                display_field("picture").map(str::to_owned),
                email.map(str::to_owned),
                email.is_some()
                    && (data.get("email_verified").and_then(Value::as_bool) == Some(true)
                        || kind == Kind::Google
                            && data.get("verified_email").and_then(Value::as_bool) == Some(true)),
            )
        }
        Kind::Slack => {
            let email = display_field("email");
            let name = field("name")
                .map(str::to_owned)
                .or_else(|| name_from_parts("given_name", "family_name"));
            let avatar = [
                "picture",
                "https://slack.com/user_image_512",
                "https://slack.com/user_image_192",
            ]
            .into_iter()
            .find_map(display_field);
            (
                email.or(name.as_deref()).unwrap_or(&id).to_owned(),
                name,
                None,
                avatar.map(str::to_owned),
                email.map(str::to_owned),
                email.is_some()
                    && data.get("email_verified").and_then(Value::as_bool) == Some(true),
            )
        }
        Kind::Github => {
            let email = github_verified_email(emails).or_else(|| display_field("email"));
            (
                display_field("login").unwrap_or(&id).to_owned(),
                display_field("name").map(str::to_owned),
                display_field("bio").map(str::to_owned),
                display_field("avatar_url").map(str::to_owned),
                email.map(str::to_owned),
                email.is_some(),
            )
        }
        Kind::Twitter => (
            display_field("username").unwrap_or(&id).to_owned(),
            display_field("name").map(str::to_owned),
            display_field("description").map(str::to_owned),
            display_field("profile_image_url").map(|url| url.replacen("_normal", "_400x400", 1)),
            display_field("email").map(str::to_owned),
            false,
        ),
        Kind::Microsoft => {
            let email = display_field("mail").or_else(|| display_field("userPrincipalName"));
            (
                email.unwrap_or(&id).to_owned(),
                display_field("displayName")
                    .map(str::to_owned)
                    .or_else(|| trimmed_name_from_parts("givenName", "surname")),
                None,
                None,
                email.map(str::to_owned),
                false,
            )
        }
    };
    if kind == Kind::Microsoft {
        data = Map::from_iter([("id".to_owned(), id.clone().into())]);
        for (key, value) in [("email", &email), ("name", &name)] {
            if let Some(value) = value {
                data.insert(key.to_owned(), value.clone().into());
            }
        }
    }
    if kind == Kind::Twitter {
        for key in [
            "access_token",
            "refresh_token",
            "id_token",
            "authorization_code",
            "client_secret",
        ] {
            data.remove(key);
        }
    }
    Ok(OAuthUserProps {
        username: format!("{username}@{}", kind.name()),
        name,
        bio,
        avatar,
        email,
        email_verified: Some(verified),
        oauth_server: kind.name().to_owned(),
        oauth_id: id,
        oauth_data: data,
    })
}
