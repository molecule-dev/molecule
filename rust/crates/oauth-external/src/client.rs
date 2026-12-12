//! Generic OAuth client using the bounded HTTP transport.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, TimeDelta, Utc};
use http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, USER_AGENT};
use http::{HeaderValue, Method, Request, Response};
use molecule_api::http::{HttpClient, HttpError};
use molecule_api::middleware::validation::trim_coercion_whitespace;
use molecule_api::oauth_client::{
    AuthorizeOptions, Config, ExchangeOptions, GrantType, OAuthClient, RequestBody, RequestOptions,
    ResponseBody, Tokens,
};
use molecule_api::secrets::SecretValue;
use molecule_api_http::Fetch;
use serde_json::{Map, Value};
use url::{Url, form_urlencoded};

use super::validate_endpoint;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ClientAuthentication {
    #[default]
    Body,
    Basic,
}

pub struct GenericOptions {
    pub timeout: Duration,
    pub user_agent: HeaderValue,
    pub authentication: ClientAuthentication,
}

impl Default for GenericOptions {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(10),
            user_agent: HeaderValue::from_static("molecule-oauth-client/1.0"),
            authentication: ClientAuthentication::Body,
        }
    }
}

pub struct GenericOAuth {
    http: Arc<dyn HttpClient>,
    options: GenericOptions,
}

impl GenericOAuth {
    pub fn new(options: GenericOptions) -> Result<Self, HttpError> {
        let http = Arc::new(Fetch::new(options.timeout)?);
        Self::with_http(options, http)
    }

    pub fn with_http(
        options: GenericOptions,
        http: Arc<dyn HttpClient>,
    ) -> Result<Self, HttpError> {
        if options.timeout.is_zero() {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self { http, options })
    }

    async fn token_post(
        &self,
        config: &Config,
        endpoint: &Url,
        mut fields: BTreeMap<String, String>,
    ) -> Result<Response<Vec<u8>>, HttpError> {
        validate_endpoint(endpoint)?;
        if config.client_id.is_empty() || config.client_secret.expose().is_empty() {
            return Err(HttpError::InvalidConfiguration);
        }
        let mut builder = Request::post(endpoint.as_str())
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .header(ACCEPT, "application/json")
            .header(USER_AGENT, &self.options.user_agent);
        match self.options.authentication {
            ClientAuthentication::Body => {
                fields.insert("client_id".to_owned(), config.client_id.clone());
                fields.insert(
                    "client_secret".to_owned(),
                    config.client_secret.expose().to_owned(),
                );
            }
            ClientAuthentication::Basic => {
                if config.client_id.contains(':') {
                    return Err(HttpError::InvalidConfiguration);
                }
                let credentials = STANDARD.encode(format!(
                    "{}:{}",
                    config.client_id,
                    config.client_secret.expose()
                ));
                builder = builder.header(
                    AUTHORIZATION,
                    sensitive_header(format!("Basic {credentials}"))?,
                );
            }
        }
        let form = form_urlencoded::Serializer::new(String::new())
            .extend_pairs(fields)
            .finish();
        let request = builder
            .body(form.into_bytes())
            .map_err(|_| HttpError::InvalidRequest)?;
        self.send(request).await
    }

    async fn send(&self, request: Request<Vec<u8>>) -> Result<Response<Vec<u8>>, HttpError> {
        let response = self
            .http
            .request(request, Some(self.options.timeout))
            .await?;
        if !response.status().is_success() {
            return Err(HttpError::Rejected(response.status().as_u16()));
        }
        Ok(response)
    }
}

#[async_trait]
impl OAuthClient for GenericOAuth {
    fn authorize_url(&self, config: &Config, options: AuthorizeOptions) -> Result<Url, HttpError> {
        validate_endpoint(&config.authorization_url)?;
        let protected = [
            "client_id",
            "client_secret",
            "redirect_uri",
            "response_type",
            "state",
            "scope",
            "code_challenge",
            "code_challenge_method",
        ];
        reject_keys(&options.additional_params, &protected)?;
        let mut endpoint = config.authorization_url.clone();
        let existing = endpoint
            .query_pairs()
            .into_owned()
            .filter(|(key, _)| {
                !protected.contains(&key.as_str()) && !options.additional_params.contains_key(key)
            })
            .collect::<Vec<_>>();
        let mut query = endpoint.query_pairs_mut();
        query.clear().extend_pairs(existing).extend_pairs([
            ("client_id", config.client_id.as_str()),
            ("redirect_uri", config.redirect_uri.as_str()),
            ("response_type", "code"),
        ]);
        if !config.scopes.is_empty() {
            query.append_pair(
                "scope",
                &config
                    .scopes
                    .join(config.scope_delimiter.as_deref().unwrap_or(" ")),
            );
        }
        if let Some(state) = options.state.filter(|state| !state.is_empty()) {
            query.append_pair("state", &state);
        }
        if let Some(challenge) = options
            .code_challenge
            .filter(|challenge| !challenge.is_empty())
        {
            query.append_pair("code_challenge", &challenge).append_pair(
                "code_challenge_method",
                options.code_challenge_method.as_str(),
            );
        }
        query.extend_pairs(options.additional_params);
        drop(query);
        Ok(endpoint)
    }

    async fn get_token(
        &self,
        config: &Config,
        code: &SecretValue,
        options: ExchangeOptions,
    ) -> Result<Tokens, HttpError> {
        let mut fields = options.additional_params;
        reject_keys(
            &fields,
            &[
                "client_id",
                "client_secret",
                "grant_type",
                "redirect_uri",
                "code",
                "code_verifier",
            ],
        )?;
        fields.extend([
            (
                "grant_type".to_owned(),
                GrantType::AuthorizationCode.as_str().to_owned(),
            ),
            ("code".to_owned(), code.expose().to_owned()),
            ("redirect_uri".to_owned(), config.redirect_uri.to_string()),
        ]);
        if let Some(verifier) = options
            .code_verifier
            .filter(|value| !value.expose().is_empty())
        {
            fields.insert("code_verifier".to_owned(), verifier.expose().to_owned());
        }
        parse_token(self.token_post(config, &config.token_url, fields).await?)
    }

    async fn refresh_token(
        &self,
        config: &Config,
        refresh_token: &SecretValue,
    ) -> Result<Tokens, HttpError> {
        parse_token(
            self.token_post(
                config,
                &config.token_url,
                BTreeMap::from([
                    (
                        "grant_type".to_owned(),
                        GrantType::RefreshToken.as_str().to_owned(),
                    ),
                    (
                        "refresh_token".to_owned(),
                        refresh_token.expose().to_owned(),
                    ),
                ]),
            )
            .await?,
        )
    }

    async fn request(
        &self,
        tokens: &Tokens,
        url: &Url,
        options: RequestOptions,
    ) -> Result<ResponseBody, HttpError> {
        validate_endpoint(url)?;
        if options.headers.contains_key(AUTHORIZATION) {
            return Err(HttpError::InvalidRequest);
        }
        let method = Method::from(options.method);
        let mut headers = options.headers;
        headers
            .entry(USER_AGENT)
            .or_insert_with(|| self.options.user_agent.clone());
        headers.insert(
            AUTHORIZATION,
            sensitive_header(format!(
                "{} {}",
                tokens.token_type,
                tokens.access_token.expose()
            ))?,
        );
        let payload = match options.body {
            Some(_) if method == Method::GET => return Err(HttpError::InvalidRequest),
            Some(body) => {
                headers.insert(
                    CONTENT_TYPE,
                    options
                        .content_type
                        .unwrap_or(HeaderValue::from_static("application/json")),
                );
                match body {
                    RequestBody::Text(text) => text.into_bytes(),
                    RequestBody::Json(value) => {
                        serde_json::to_vec(&value).map_err(|_| HttpError::InvalidRequest)?
                    }
                }
            }
            None => Vec::new(),
        };
        let mut request = Request::builder()
            .method(method)
            .uri(url.as_str())
            .body(payload)
            .map_err(|_| HttpError::InvalidRequest)?;
        *request.headers_mut() = headers;
        let response = self.send(request).await?;
        let body = decode_body(&response);
        if is_json(&response) {
            serde_json::from_slice(body)
                .map(ResponseBody::Json)
                .map_err(|_| HttpError::InvalidResponse)
        } else {
            Ok(ResponseBody::Text(
                String::from_utf8_lossy(body).into_owned(),
            ))
        }
    }

    async fn revoke_token(&self, config: &Config, token: &SecretValue) -> Result<(), HttpError> {
        let endpoint = config
            .revocation_url
            .as_ref()
            .ok_or(HttpError::InvalidConfiguration)?;
        self.token_post(
            config,
            endpoint,
            BTreeMap::from([("token".to_owned(), token.expose().to_owned())]),
        )
        .await?;
        Ok(())
    }
}

fn reject_keys(fields: &BTreeMap<String, String>, protected: &[&str]) -> Result<(), HttpError> {
    if fields.keys().any(|key| protected.contains(&key.as_str())) {
        return Err(HttpError::InvalidRequest);
    }
    Ok(())
}

fn sensitive_header(value: String) -> Result<HeaderValue, HttpError> {
    let mut value = HeaderValue::from_str(&value).map_err(|_| HttpError::InvalidRequest)?;
    value.set_sensitive(true);
    Ok(value)
}

fn is_json(response: &Response<Vec<u8>>) -> bool {
    response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|header| header.to_str().ok())
        .is_some_and(|media| media.to_ascii_lowercase().contains("application/json"))
}

fn decode_body(response: &Response<Vec<u8>>) -> &[u8] {
    let body = response.body();
    body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(body)
}

fn parse_token(response: Response<Vec<u8>>) -> Result<Tokens, HttpError> {
    let body = decode_body(&response);
    let fields = if is_json(&response) {
        serde_json::from_slice::<Map<String, Value>>(body)
            .map_err(|_| HttpError::InvalidResponse)?
    } else {
        form_urlencoded::parse(body)
            .map(|(key, value)| (key.into_owned(), Value::String(value.into_owned())))
            .collect()
    };
    if fields.get("error").is_some_and(|value| match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value.as_f64() != Some(0.0),
        _ => true,
    }) {
        return Err(HttpError::Rejected(response.status().as_u16()));
    }
    let text = |key| {
        fields
            .get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let access_token = text("access_token").ok_or(HttpError::InvalidResponse)?;
    let token_type = text("token_type").unwrap_or_else(|| "Bearer".to_owned());
    if !token_type
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(HttpError::InvalidResponse);
    }
    sensitive_header(format!("{token_type} {access_token}"))
        .map_err(|_| HttpError::InvalidResponse)?;
    let expires_in = fields
        .get("expires_in")
        .and_then(|value| match value {
            Value::Number(value) => value.as_f64(),
            Value::String(value) if !value.is_empty() => {
                Some(trim_coercion_whitespace(value).parse().unwrap_or(f64::NAN))
            }
            _ => None,
        })
        .map(|seconds| Duration::try_from_secs_f64(seconds).map_err(|_| HttpError::InvalidResponse))
        .transpose()?;
    let expires_at = expires_in
        .map(|duration| {
            TimeDelta::from_std(duration)
                .ok()
                .and_then(|delta| Utc::now().checked_add_signed(delta))
                .and_then(|time| DateTime::from_timestamp_millis(time.timestamp_millis()))
                .ok_or(HttpError::InvalidResponse)
        })
        .transpose()?;
    Ok(Tokens {
        access_token: SecretValue::new(access_token),
        refresh_token: text("refresh_token").map(SecretValue::new),
        token_type,
        expires_in,
        expires_at,
        scope: text("scope"),
    })
}
