use std::time::Duration;

use chrono::Utc;
use http::{Method, StatusCode, header::ACCEPT};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use molecule_api::{http::HttpError, secrets::SecretValue};
use molecule_api_http::{json, send};
use serde::{Deserialize, Serialize};

use crate::{APPLE_ISSUER, AppleOAuth, Result};

pub const DEFAULT_CLIENT_SECRET_LIFETIME: Duration = Duration::from_secs(300);
pub const MAX_CLIENT_SECRET_LIFETIME: Duration = Duration::from_secs(15_777_000);

pub struct ClientCredentials {
    pub team_id: String,
    pub client_id: String,
    pub key_id: String,
    pub private_key: SecretValue,
}

#[derive(Serialize)]
struct Assertion<'a> {
    iss: &'a str,
    iat: i64,
    exp: i64,
    aud: &'static str,
    sub: &'a str,
}

/// Sign Apple's short-lived ES256 client assertion without exposing signing material in errors.
pub fn create_client_secret(
    credentials: &ClientCredentials,
    lifetime: Duration,
) -> Result<SecretValue> {
    if lifetime.is_zero() || lifetime > MAX_CLIENT_SECRET_LIFETIME || lifetime.subsec_nanos() != 0 {
        return Err(HttpError::InvalidRequest);
    }
    if [
        &credentials.team_id,
        &credentials.client_id,
        &credentials.key_id,
    ]
    .into_iter()
    .any(|value| value.trim().is_empty())
    {
        return Err(HttpError::InvalidConfiguration);
    }
    let pem = credentials.private_key.expose().replace("\\n", "\n");
    let signing =
        EncodingKey::from_ec_pem(pem.as_bytes()).map_err(|_| HttpError::InvalidConfiguration)?;
    let mut header = Header::new(Algorithm::ES256);
    header.kid = Some(credentials.key_id.clone());
    let now = Utc::now().timestamp();
    let assertion = Assertion {
        iss: &credentials.team_id,
        iat: now,
        exp: now + i64::try_from(lifetime.as_secs()).map_err(|_| HttpError::InvalidRequest)?,
        aud: APPLE_ISSUER,
        sub: &credentials.client_id,
    };
    encode(&header, &assertion, &signing)
        .map(SecretValue::new)
        .map_err(|_| HttpError::InvalidConfiguration)
}

pub struct Tokens {
    pub access_token: SecretValue,
    pub id_token: Option<SecretValue>,
    pub refresh_token: Option<SecretValue>,
    pub expires_in: Option<u64>,
    pub token_type: Option<String>,
}

#[derive(Deserialize)]
struct WireTokens {
    access_token: String,
    id_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    token_type: Option<String>,
}

#[derive(Deserialize)]
struct Rejection {
    error: String,
}

impl AppleOAuth {
    /// Exchange a short-lived form-post code. An explicit Apple invalid-grant response yields None.
    pub async fn exchange_code_for_tokens(
        &self,
        code: &str,
        redirect_uri: Option<&str>,
    ) -> Result<Option<Tokens>> {
        if code.is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        if let Some(uri) = self.redirect_uri(redirect_uri) {
            crate::validate_redirect(uri)?;
        }
        let fields = [
            ("grant_type", "authorization_code"),
            ("code", code),
            (
                "redirect_uri",
                self.redirect_uri(redirect_uri).unwrap_or_default(),
            ),
        ];
        self.request_tokens(&fields, true).await
    }

    /// Refresh a token with a newly signed client assertion.
    pub async fn refresh_access_token(&self, refresh_token: &SecretValue) -> Result<Tokens> {
        let token = refresh_token.expose();
        if token.is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let fields = [("grant_type", "refresh_token"), ("refresh_token", token)];
        self.request_tokens(&fields, false)
            .await?
            .ok_or(HttpError::Rejected(400))
    }

    async fn request_tokens(
        &self,
        grant: &[(&str, &str)],
        exchange: bool,
    ) -> Result<Option<Tokens>> {
        let operation = if exchange {
            "exchangeCodeForTokens"
        } else {
            "refreshAccessToken"
        };
        let report =
            |error_name| self.report_failure(operation, error_name, "Apple token request failed");
        let client_secret = create_client_secret(&self.credentials, DEFAULT_CLIENT_SECRET_LIFETIME)
            .inspect_err(|_| report("OAuthConfigurationError"))?;
        let fields = [
            ("client_id", self.credentials.client_id.as_str()),
            ("client_secret", client_secret.expose()),
        ]
        .into_iter()
        .chain(grant.iter().copied())
        .collect::<Vec<_>>();
        let encoded = {
            let mut form = url::form_urlencoded::Serializer::new(String::new());
            form.extend_pairs(fields);
            form.finish()
        };
        let response = send(
            self.http
                .request(Method::POST, &["auth", "token"])
                .inspect_err(|_| report("OAuthTransportError"))?
                .header(ACCEPT, "application/json")
                .header(
                    http::header::CONTENT_TYPE,
                    "application/x-www-form-urlencoded",
                )
                .body(encoded),
        )
        .await
        .inspect_err(|_| report("OAuthTransportError"))?;
        let status = response.status();
        if !status.is_success() {
            if status == StatusCode::BAD_REQUEST
                && json::<Rejection>(response)
                    .await
                    .is_ok_and(|rejection| rejection.error == "invalid_grant")
            {
                report("OAuthGrantRejected");
                if exchange {
                    return Ok(None);
                }
            } else {
                report("OAuthTransportError");
            }
            return Err(HttpError::Rejected(status.as_u16()));
        }
        let parsed: WireTokens = json(response)
            .await
            .inspect_err(|_| report("OAuthResponseError"))?;
        if parsed.access_token.is_empty()
            || exchange && parsed.id_token.as_deref().is_none_or(str::is_empty)
        {
            report("OAuthResponseError");
            return Err(HttpError::InvalidResponse);
        }
        Ok(Some(Tokens {
            access_token: SecretValue::new(parsed.access_token),
            id_token: parsed
                .id_token
                .filter(|token| !token.is_empty())
                .map(SecretValue::new),
            refresh_token: parsed
                .refresh_token
                .filter(|token| !token.is_empty())
                .map(SecretValue::new),
            expires_in: parsed.expires_in,
            token_type: parsed.token_type,
        }))
    }
}
