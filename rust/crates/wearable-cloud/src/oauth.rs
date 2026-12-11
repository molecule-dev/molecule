use std::{
    hash::{DefaultHasher, Hash, Hasher},
    sync::Arc,
    time::Duration,
};

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use chrono::Utc;
use http::{Method, header};
use molecule_api::{
    http::HttpError,
    wearable::{CredentialsStore, UserConnection},
};
use molecule_api_http::{
    Incoming, ServiceClient, accepted, hosted_services::secure_services_endpoint, json, send,
};
use serde::{Deserialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use url::Url;
use zeroize::Zeroizing;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);
const TOKEN_LOCKS: usize = 64;

pub struct OAuthConfig {
    pub client_id: String,
    pub client_secret: Option<Zeroizing<String>>,
    pub redirect_uri: String,
    pub api_url: String,
    pub authorize_url: String,
    pub token_url: String,
    pub revoke_url: String,
    pub scopes: Vec<String>,
    pub timeout: Duration,
}

impl OAuthConfig {
    pub fn fitbit(client_id: impl Into<String>, redirect_uri: impl Into<String>) -> Self {
        Self {
            client_id: client_id.into(),
            client_secret: None,
            redirect_uri: redirect_uri.into(),
            api_url: "https://api.fitbit.com/1".into(),
            authorize_url: "https://www.fitbit.com/oauth2/authorize".into(),
            token_url: "https://api.fitbit.com/oauth2/token".into(),
            revoke_url: "https://api.fitbit.com/oauth2/revoke".into(),
            scopes: scope_list("activity heartrate sleep weight profile"),
            timeout: DEFAULT_TIMEOUT,
        }
    }

    pub fn oura(
        client_id: impl Into<String>,
        client_secret: impl Into<String>,
        redirect_uri: impl Into<String>,
    ) -> Self {
        Self {
            client_id: client_id.into(),
            client_secret: Some(Zeroizing::new(client_secret.into())),
            redirect_uri: redirect_uri.into(),
            api_url: "https://api.ouraring.com/v2".into(),
            authorize_url: "https://cloud.ouraring.com/oauth/authorize".into(),
            token_url: "https://api.ouraring.com/oauth/token".into(),
            revoke_url: "https://api.ouraring.com/oauth/revoke".into(),
            scopes: scope_list("daily heartrate personal session"),
            timeout: DEFAULT_TIMEOUT,
        }
    }
}

pub struct AuthorizationStart {
    pub url: Url,
    pub state: String,
}

pub(crate) struct CloudAuth {
    provider_name: &'static str,
    api: ServiceClient,
    token: ServiceClient,
    revoke: ServiceClient,
    authorize: Url,
    redirect_uri: String,
    client_id: String,
    confidential: bool,
    scopes: Vec<String>,
    credentials: Arc<dyn CredentialsStore>,
    locks: [Mutex<()>; TOKEN_LOCKS],
}

impl CloudAuth {
    pub(crate) fn new(
        provider_name: &'static str,
        config: OAuthConfig,
        credentials: Arc<dyn CredentialsStore>,
    ) -> Result<Self, HttpError> {
        let authorize = endpoint(&config.authorize_url)?;
        endpoint(&config.redirect_uri)?;
        if config.client_id.trim().is_empty()
            || config
                .client_secret
                .as_ref()
                .is_some_and(|secret| secret.is_empty())
            || provider_name == "oura" && config.client_secret.is_none()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let header = config.client_secret.map(|secret| {
            let basic = Zeroizing::new(format!("{}:{}", config.client_id, secret.as_str()));
            (
                header::AUTHORIZATION,
                format!("Basic {}", STANDARD.encode(basic.as_bytes())),
            )
        });
        let confidential = header.is_some();
        Ok(Self {
            provider_name,
            api: service(&config.api_url, None, config.timeout)?,
            token: service(&config.token_url, header.clone(), config.timeout)?,
            revoke: service(&config.revoke_url, header, config.timeout)?,
            authorize,
            redirect_uri: config.redirect_uri,
            client_id: config.client_id,
            confidential,
            scopes: config.scopes,
            credentials,
            locks: std::array::from_fn(|_| Mutex::new(())),
        })
    }

    pub(crate) fn authorize(&self, state: String, challenge: Option<&str>) -> AuthorizationStart {
        let mut url = self.authorize.clone();
        {
            let mut query = url.query_pairs_mut();
            query
                .append_pair("client_id", &self.client_id)
                .append_pair("response_type", "code")
                .append_pair("redirect_uri", &self.redirect_uri)
                .append_pair("scope", &self.scopes.join(" "))
                .append_pair("state", &state);
            if let Some(challenge) = challenge {
                query
                    .append_pair("code_challenge", challenge)
                    .append_pair("code_challenge_method", "S256");
            }
        }
        AuthorizationStart { url, state }
    }

    pub(crate) async fn connect(
        &self,
        user_id: &str,
        code: &str,
        verifier: Option<&str>,
    ) -> Result<UserConnection, HttpError> {
        if code.is_empty() || code.len() > 8192 {
            return Err(HttpError::InvalidRequest);
        }
        let _guard = self.lock(user_id).lock().await;
        let mut fields = vec![
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", &self.redirect_uri),
        ];
        if let Some(verifier) = verifier {
            fields.push(("code_verifier", verifier));
        }
        let token = self.exchange(fields).await?;
        let now = Utc::now().timestamp_millis();
        let connection = UserConnection {
            user_id: user_id.to_owned(),
            provider_account_id: token.user_id.unwrap_or_default(),
            access_token: token.access_token,
            refresh_token: token.refresh_token,
            expires_at: expires_at(now, token.expires_in),
            scopes: non_empty_scopes(token.scope.as_deref()),
            connected_at: now,
        };
        self.credentials
            .write(self.provider_name, &connection)
            .await?;
        Ok(connection)
    }

    pub(crate) async fn refresh_connection(
        &self,
        user_id: &str,
    ) -> Result<UserConnection, HttpError> {
        let _guard = self.lock(user_id).lock().await;
        let connection = self.load(user_id).await?;
        self.refresh(connection).await
    }

    pub(crate) async fn disconnect(
        &self,
        user_id: &str,
        revoke_field: &str,
    ) -> Result<(), HttpError> {
        let _guard = self.lock(user_id).lock().await;
        if let Ok(connection) = self.load(user_id).await {
            let _result =
                post_form(&self.revoke, &[(revoke_field, &connection.access_token)]).await;
        }
        self.credentials.remove(user_id, self.provider_name).await
    }

    pub(crate) async fn get<T: DeserializeOwned>(
        &self,
        user_id: &str,
        path: &[&str],
        query: &[(&str, &str)],
        metric: bool,
    ) -> Result<T, HttpError> {
        let _guard = self.lock(user_id).lock().await;
        let mut connection = self.load(user_id).await?;
        let expired = connection
            .expires_at
            .is_some_and(|expiry| expiry <= Utc::now().timestamp_millis());
        if expired {
            connection = self.refresh(connection).await?;
        }
        let result = self
            .get_with_token(path, query, metric, &connection.access_token)
            .await;
        if matches!(result, Err(HttpError::Rejected(401))) && !expired {
            let connection = self.refresh(connection).await?;
            return self
                .get_with_token(path, query, metric, &connection.access_token)
                .await;
        }
        result
    }

    async fn get_with_token<T: DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, &str)],
        metric: bool,
        token: &str,
    ) -> Result<T, HttpError> {
        let mut request = self
            .api
            .request(Method::GET, path)?
            .query(query)
            .header(header::ACCEPT, "application/json")
            .bearer_auth(token);
        if metric {
            request = request.header(header::ACCEPT_LANGUAGE, "metric");
        }
        json(accepted(send(request).await?)?).await
    }

    async fn load(&self, user_id: &str) -> Result<UserConnection, HttpError> {
        self.credentials
            .read(user_id, self.provider_name)
            .await?
            .filter(|connection| connection.user_id == user_id)
            .ok_or(HttpError::Rejected(404))
    }

    async fn refresh(&self, mut connection: UserConnection) -> Result<UserConnection, HttpError> {
        let token = self
            .exchange(vec![
                ("grant_type", "refresh_token"),
                ("refresh_token", &connection.refresh_token),
            ])
            .await?;
        connection.access_token = token.access_token;
        connection.refresh_token = token.refresh_token;
        connection.expires_at = expires_at(Utc::now().timestamp_millis(), token.expires_in);
        if let Some(scopes) = non_empty_scopes(token.scope.as_deref()) {
            connection.scopes = Some(scopes);
        }
        self.credentials
            .write(self.provider_name, &connection)
            .await?;
        Ok(connection)
    }

    async fn exchange<'a>(
        &'a self,
        mut fields: Vec<(&'a str, &'a str)>,
    ) -> Result<TokenResponse, HttpError> {
        if !self.confidential {
            fields.push(("client_id", &self.client_id));
        }
        let token: TokenResponse = json(accepted(post_form(&self.token, &fields).await?)?).await?;
        if token.access_token.is_empty() || token.refresh_token.is_empty() {
            return Err(HttpError::InvalidResponse);
        }
        Ok(token)
    }

    fn lock(&self, user_id: &str) -> &Mutex<()> {
        let mut hasher = DefaultHasher::new();
        user_id.hash(&mut hasher);
        &self.locks[hasher.finish() as usize % TOKEN_LOCKS]
    }
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: String,
    expires_in: Option<i64>,
    scope: Option<String>,
    user_id: Option<String>,
}

async fn post_form(client: &ServiceClient, fields: &[(&str, &str)]) -> Result<Incoming, HttpError> {
    let body = serde_urlencoded::to_string(fields).map_err(|_| HttpError::InvalidRequest)?;
    send(
        client
            .request(Method::POST, &[])?
            .header(header::ACCEPT, "application/json")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body),
    )
    .await
}

fn endpoint(raw: &str) -> Result<Url, HttpError> {
    let parsed = Url::parse(raw).map_err(|_| HttpError::InvalidConfiguration)?;
    if !secure_services_endpoint(&parsed)
        || parsed.host().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return Err(HttpError::InvalidConfiguration);
    }
    Ok(parsed)
}

fn service(
    raw: &str,
    auth: Option<(header::HeaderName, String)>,
    timeout: Duration,
) -> Result<ServiceClient, HttpError> {
    let endpoint = endpoint(raw)?;
    ServiceClient::new(endpoint.as_str(), auth, timeout)
}

pub fn base64_url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn sha256_base64_url(input: &str) -> String {
    base64_url_encode(&Sha256::digest(input.as_bytes()))
}

pub(crate) fn random_base64<const N: usize>() -> Result<String, HttpError> {
    let mut random = [0; N];
    getrandom::fill(&mut random).map_err(|_| HttpError::Unavailable)?;
    Ok(base64_url_encode(&random))
}

fn scope_list(scopes: &str) -> Vec<String> {
    scopes.split_ascii_whitespace().map(str::to_owned).collect()
}

fn non_empty_scopes(scopes: Option<&str>) -> Option<Vec<String>> {
    let parsed = scope_list(scopes?);
    (!parsed.is_empty()).then_some(parsed)
}

fn expires_at(now: i64, seconds: Option<i64>) -> Option<i64> {
    seconds.and_then(|seconds| now.checked_add(seconds.checked_mul(1000)?))
}
