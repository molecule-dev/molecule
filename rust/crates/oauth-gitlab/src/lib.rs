//! GitLab OAuth redirects and server-side authorization-code exchanges.

use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};

use async_trait::async_trait;
use chrono::DateTime;
use http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use http::{HeaderValue, Method, StatusCode};
use molecule_api::analytics::{BondFailure, BondFailures};
use molecule_api::http::HttpError;
use molecule_api::middleware::validation::trim_coercion_whitespace;
use molecule_api::oauth::{AuthorizeParams, OAuthProvider, OAuthUserProps, VerifyParams};
use molecule_api::secrets::{Definition, Definitions, SecretValue, environment};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value};
use url::{Url, form_urlencoded};

const SERVER_NAME: &str = "gitlab";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const AUTHORIZE_ENDPOINT: &str = "https://gitlab.com/oauth/authorize";
const TOKEN_ENDPOINT: &str = "https://gitlab.com/oauth/token";
const USER_ENDPOINT: &str = "https://gitlab.com/api/v4/user";
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const CLIENT_ID: &str = "OAUTH_GITLAB_CLIENT_ID";
const CLIENT_SECRET: &str = "OAUTH_GITLAB_CLIENT_SECRET";
static CONFIRMATION_TIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$")
        .expect("GitLab confirmation timestamp pattern is valid")
});

pub struct Options {
    pub authorize_endpoint: String,
    pub token_endpoint: String,
    pub user_endpoint: String,
    pub redirect_uri: Option<String>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            authorize_endpoint: AUTHORIZE_ENDPOINT.to_owned(),
            token_endpoint: TOKEN_ENDPOINT.to_owned(),
            user_endpoint: USER_ENDPOINT.to_owned(),
            redirect_uri: None,
        }
    }
}

/// One configured GitLab OAuth application. The client secret stays in the server.
pub struct GitLab {
    client_id: Option<String>,
    client_secret: Option<SecretValue>,
    authorize_endpoint: Url,
    token_endpoint: ServiceClient,
    user_endpoint: ServiceClient,
    redirect_uri: Option<String>,
    failures: Option<Arc<BondFailures>>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<Value>,
    error: Option<Value>,
}

impl TokenResponse {
    fn rejected_grant(&self) -> bool {
        self.error.as_ref().and_then(Value::as_str) == Some("invalid_grant")
    }
}

impl GitLab {
    /// Publish the OAuth application requirements without exposing the application values.
    pub fn register_secrets(definitions: &Definitions) {
        for (name, description) in [
            (
                CLIENT_ID,
                "GitLab OAuth application ID — GitLab → User settings → Applications → New application; set the Redirect URI to your APP ORIGIN plus each page path that starts OAuth (e.g. {appUrl} and {appUrl}/login) — GitLab matches redirect URIs exactly, and the API sends redirect_uri = APP_ORIGIN + the initiating page path.",
            ),
            (
                CLIENT_SECRET,
                "GitLab OAuth secret — Shown when creating the application in GitLab.",
            ),
        ] {
            let mut definition = Definition::required(name, description);
            definition.help_url = Some("https://gitlab.com/-/user_settings/applications".into());
            definitions.register(definition);
        }
    }

    pub fn new(
        client_id: Option<String>,
        client_secret: Option<String>,
        options: Options,
    ) -> Result<Self, HttpError> {
        let authorize_endpoint = endpoint(&options.authorize_endpoint)?;
        let token_endpoint = endpoint(&options.token_endpoint)?;
        let user_endpoint = endpoint(&options.user_endpoint)?;
        Ok(Self {
            client_id: client_id.filter(|value| !value.is_empty()),
            client_secret: client_secret
                .filter(|value| !value.is_empty())
                .map(SecretValue::new),
            authorize_endpoint,
            token_endpoint: ServiceClient::new(token_endpoint.as_str(), None, REQUEST_TIMEOUT)?,
            user_endpoint: ServiceClient::new(user_endpoint.as_str(), None, REQUEST_TIMEOUT)?,
            redirect_uri: options.redirect_uri.filter(|value| !value.is_empty()),
            failures: None,
        })
    }

    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    fn report_failure(
        &self,
        operation: &'static str,
        error_name: &'static str,
        message: &'static str,
    ) {
        if let Some(failures) = &self.failures {
            failures.track(BondFailure {
                bond: "oauth-gitlab",
                operation,
                error_name,
                message: Some(message),
                detail: None,
            });
        }
    }

    /// Read only this provider's OAuth app configuration and fallback app origin.
    pub fn from_environment() -> Result<Self, HttpError> {
        let read = |key| std::env::var(key).ok().filter(|value| !value.is_empty());
        Self::new(
            read(CLIENT_ID),
            environment(CLIENT_SECRET).map(|secret| secret.expose().to_owned()),
            Options {
                authorize_endpoint: read("OAUTH_GITLAB_AUTHORIZE_URL")
                    .unwrap_or_else(|| AUTHORIZE_ENDPOINT.to_owned()),
                token_endpoint: read("OAUTH_GITLAB_TOKEN_URL")
                    .unwrap_or_else(|| TOKEN_ENDPOINT.to_owned()),
                user_endpoint: read("OAUTH_GITLAB_USER_URL")
                    .unwrap_or_else(|| USER_ENDPOINT.to_owned()),
                redirect_uri: read("APP_ORIGIN"),
            },
        )
    }

    async fn exchange_code(&self, params: VerifyParams<'_>) -> Result<Option<String>, HttpError> {
        const OPERATION: &str = "exchangeCodeForTokens";
        let transport = |_: &HttpError| {
            self.report_failure(
                OPERATION,
                "OAuthTransportError",
                "OAuth provider request failed",
            )
        };
        let parsed_response = |_: &HttpError| {
            self.report_failure(
                OPERATION,
                "OAuthResponseError",
                "OAuth provider request failed",
            )
        };
        let (Some(client_id), Some(secret)) = (&self.client_id, &self.client_secret) else {
            transport(&HttpError::InvalidConfiguration);
            return Err(HttpError::InvalidConfiguration);
        };
        let form: String = form_urlencoded::Serializer::new(String::new())
            .extend_pairs(
                [
                    ("client_id", Some(client_id.as_str())),
                    ("client_secret", Some(secret.expose())),
                    ("code", Some(params.code)),
                    ("code_verifier", params.code_verifier),
                    ("grant_type", Some("authorization_code")),
                    (
                        "redirect_uri",
                        params
                            .redirect_uri
                            .filter(|uri| !uri.is_empty())
                            .or(self.redirect_uri.as_deref()),
                    ),
                ]
                .into_iter()
                .filter_map(|(name, value)| {
                    value
                        .filter(|value| !value.is_empty())
                        .map(|value| (name, value))
                }),
            )
            .finish();
        let response = send(
            self.token_endpoint
                .request(Method::POST, &[])
                .inspect_err(transport)?
                .header(ACCEPT, "application/json")
                .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(form),
        )
        .await
        .inspect_err(transport)?;
        let status = response.status();
        if status == StatusCode::BAD_REQUEST {
            let response = json::<TokenResponse>(response).await;
            if response.is_ok_and(|value| value.rejected_grant()) {
                self.report_failure(
                    OPERATION,
                    "OAuthGrantRejected",
                    "Authorization code rejected",
                );
                return Ok(None);
            }
            let error = HttpError::Rejected(status.as_u16());
            transport(&error);
            return Err(error);
        }
        let response: TokenResponse = json(accepted(response).inspect_err(transport)?)
            .await
            .inspect_err(parsed_response)?;
        let rejected = response.rejected_grant();
        let token = match response.access_token {
            None | Some(Value::Bool(false)) => None,
            Some(Value::Number(value)) if value.as_f64() == Some(0.0) => None,
            Some(Value::String(value)) if value.is_empty() => None,
            Some(Value::String(value)) if value.bytes().all(|byte| byte.is_ascii_graphic()) => {
                Some(value)
            }
            Some(_) => {
                let error = HttpError::InvalidResponse;
                parsed_response(&error);
                return Err(error);
            }
        };
        if token.is_none() {
            self.report_failure(
                OPERATION,
                if rejected {
                    "OAuthGrantRejected"
                } else {
                    "OAuthResponseError"
                },
                "Token response contained no access token",
            );
        }
        Ok(token)
    }
}

#[async_trait]
impl OAuthProvider for GitLab {
    fn server_name(&self) -> &'static str {
        SERVER_NAME
    }

    fn authorize_url(&self, params: AuthorizeParams<'_>) -> Result<Option<String>, HttpError> {
        let Some(client_id) = &self.client_id else {
            return Ok(None);
        };
        if trim_coercion_whitespace(params.state).is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let mut url = self.authorize_endpoint.clone();
        let owned_keys = [
            "client_id",
            "redirect_uri",
            "response_type",
            "state",
            "scope",
            "code_challenge",
            "code_challenge_method",
        ];
        let existing: Vec<_> = url
            .query_pairs()
            .into_owned()
            .filter(|(key, _)| !owned_keys.contains(&key.as_str()))
            .collect();
        {
            let mut query = url.query_pairs_mut();
            query.clear().extend_pairs(existing).extend_pairs([
                ("client_id", client_id.as_str()),
                ("response_type", "code"),
                ("state", params.state),
                ("scope", "read_user"),
            ]);
            if let Some(redirect) = params.redirect_uri.filter(|value| !value.is_empty()) {
                query.append_pair("redirect_uri", redirect);
            }
            if let Some(challenge) = params.code_challenge.filter(|value| !value.is_empty()) {
                query.append_pair("code_challenge", challenge).append_pair(
                    "code_challenge_method",
                    params.code_challenge_method.as_str(),
                );
            }
        }
        Ok(Some(url.to_string()))
    }

    async fn verify(&self, params: VerifyParams<'_>) -> Result<Option<OAuthUserProps>, HttpError> {
        let Some(token) = self.exchange_code(params).await? else {
            return Ok(None);
        };
        let mut authorization = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| HttpError::InvalidResponse)?;
        authorization.set_sensitive(true);
        let transport = |_: &HttpError| {
            self.report_failure(
                "getUserInfo",
                "OAuthTransportError",
                "OAuth provider request failed",
            )
        };
        let response = send(
            self.user_endpoint
                .request(Method::GET, &[])
                .inspect_err(transport)?
                .header(ACCEPT, "application/json")
                .header(AUTHORIZATION, authorization),
        )
        .await
        .inspect_err(transport)?;
        let data = json(accepted(response).inspect_err(transport)?)
            .await
            .inspect_err(transport)?;
        profile(data).map(Some).inspect_err(|_| {
            self.report_failure(
                "getUserInfo",
                "OAuthResponseError",
                "OAuth provider request failed",
            )
        })
    }
}

fn endpoint(value: &str) -> Result<Url, HttpError> {
    let url = Url::parse(value).map_err(|_| HttpError::InvalidConfiguration)?;
    if !secure_endpoint(&url)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(HttpError::InvalidConfiguration);
    }
    Ok(url)
}

fn profile(mut oauth_data: Map<String, Value>) -> Result<OAuthUserProps, HttpError> {
    let id = oauth_data.get("id").ok_or(HttpError::InvalidResponse)?;
    let oauth_id = if let Some(id) = id
        .as_f64()
        .filter(|value| (1.0..=MAX_SAFE_INTEGER as f64).contains(value) && value.fract() == 0.0)
    {
        let id = id as u64;
        oauth_data.insert("id".to_owned(), id.into());
        id.to_string()
    } else {
        id.as_str()
            .filter(|id| !trim_coercion_whitespace(id).is_empty())
            .ok_or(HttpError::InvalidResponse)?
            .to_owned()
    };
    let field = |key| {
        oauth_data
            .get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
    };
    let name = field("username").unwrap_or(&oauth_id);
    let email = field("email").map(str::to_owned);
    let confirmed = field("confirmed_at").is_some_and(|date| {
        !date.starts_with("0000-")
            && CONFIRMATION_TIME.is_match(date)
            && DateTime::parse_from_rfc3339(date).is_ok()
    });
    Ok(OAuthUserProps {
        username: format!("{name}@{SERVER_NAME}"),
        name: field("name").map(str::to_owned),
        bio: field("bio").map(str::to_owned),
        avatar: field("avatar_url").map(str::to_owned),
        email_verified: Some(email.is_some() && confirmed),
        email,
        oauth_server: SERVER_NAME.to_owned(),
        oauth_id,
        oauth_data,
    })
}
