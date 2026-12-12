use std::time::{Duration, Instant};

use http::Method;
use http::header::ACCEPT;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use molecule_api::http::HttpError;
use molecule_api::secrets::SecretValue;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::Deserialize;
use serde_json::{Map, Value};
use tokio::sync::Mutex;
use uuid::Uuid;

const CACHE_TTL: Duration = Duration::from_secs(60 * 60);
const ROTATION_WAIT: Duration = Duration::from_secs(30);
const PERSONAL_TENANT: &str = "9188040d-6c67-4c5b-b112-36a304b66dad";

pub struct MicrosoftClaims {
    pub sub: String,
    pub iss: String,
    pub aud: String,
    pub exp: f64,
    pub iat: f64,
    pub email: Option<String>,
    pub preferred_username: Option<String>,
    pub name: Option<String>,
    pub tid: String,
    pub oid: Option<String>,
    pub claims: Map<String, Value>,
}

#[derive(Clone, Deserialize)]
struct SigningKey {
    #[serde(default)]
    kty: String,
    #[serde(rename = "use")]
    purpose: Option<String>,
    #[serde(default)]
    kid: String,
    #[serde(default)]
    n: String,
    #[serde(default)]
    e: String,
    alg: Option<String>,
    issuer: Option<String>,
}

#[derive(Default)]
struct KeyCache {
    expires: Option<Instant>,
    refresh_after: Option<Instant>,
    keys: Vec<SigningKey>,
}

pub struct MicrosoftKeys {
    client: ServiceClient,
    tenant: String,
    cache: Mutex<KeyCache>,
}

pub(super) enum KeyFailure {
    Validation(HttpError),
    Request(HttpError),
    Empty,
}

impl From<HttpError> for KeyFailure {
    fn from(error: HttpError) -> Self {
        Self::Validation(error)
    }
}

impl MicrosoftKeys {
    pub fn new(client: ServiceClient, tenant: String) -> Self {
        Self {
            client,
            tenant,
            cache: Mutex::default(),
        }
    }

    pub async fn clear(&self) {
        *self.cache.lock().await = KeyCache::default();
    }

    pub(super) async fn verify(
        &self,
        token: &SecretValue,
        audience: &str,
    ) -> Result<MicrosoftClaims, KeyFailure> {
        let token = token.expose();
        let header = decode_header(token).map_err(|_| HttpError::InvalidRequest)?;
        let kid = header
            .kid
            .as_deref()
            .filter(|value| !value.is_empty())
            .ok_or(HttpError::InvalidRequest)?;
        if header.alg != Algorithm::RS256 {
            return Err(HttpError::InvalidRequest.into());
        }
        let key = self.find_key(kid).await?;
        if key.kty != "RSA"
            || key
                .alg
                .as_deref()
                .is_some_and(|algorithm| algorithm != "RS256")
            || key
                .purpose
                .as_deref()
                .is_some_and(|purpose| purpose != "sig")
        {
            return Err(HttpError::InvalidResponse.into());
        }
        let decoding = DecodingKey::from_rsa_components(&key.n, &key.e)
            .map_err(|_| HttpError::InvalidResponse)?;
        let mut validation = Validation::new(Algorithm::RS256);
        validation.leeway = 0;
        validation.validate_nbf = true;
        validation.set_audience(&[audience]);
        validation.set_required_spec_claims(&["exp", "aud", "sub", "iss"]);
        let claims = decode::<Map<String, Value>>(token, &decoding, &validation)
            .map_err(|_| HttpError::InvalidRequest)?
            .claims;
        let text = |name| {
            claims
                .get(name)
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
        };
        let number = |name| {
            claims
                .get(name)
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite())
        };
        let sub = text("sub").ok_or(HttpError::InvalidRequest)?;
        let tid = text("tid").ok_or(HttpError::InvalidRequest)?;
        let issuer = text("iss").ok_or(HttpError::InvalidRequest)?;
        let multi = is_multi(&self.tenant);
        if text("aud") != Some(audience)
            || !microsoft_issuers(&self.tenant, Some(tid))
                .iter()
                .any(|allowed| allowed == issuer)
            || (!multi && self.tenant != tid)
            || claims.get("nbf").is_some_and(|_| number("nbf").is_none())
        {
            return Err(HttpError::InvalidRequest.into());
        }
        if (key.issuer.is_some() || multi)
            && !key
                .issuer
                .as_ref()
                .is_some_and(|value| value.replace("{tenantid}", tid) == issuer)
        {
            return Err(HttpError::InvalidRequest.into());
        }
        Ok(MicrosoftClaims {
            sub: sub.to_owned(),
            iss: issuer.to_owned(),
            aud: audience.to_owned(),
            exp: number("exp").ok_or(HttpError::InvalidRequest)?,
            iat: number("iat").ok_or(HttpError::InvalidRequest)?,
            email: text("email").map(str::to_owned),
            preferred_username: text("preferred_username").map(str::to_owned),
            name: text("name").map(str::to_owned),
            tid: tid.to_owned(),
            oid: text("oid").map(str::to_owned),
            claims,
        })
    }

    async fn find_key(&self, kid: &str) -> Result<SigningKey, KeyFailure> {
        let now = Instant::now();
        let mut cache = self.cache.lock().await;
        let current = cache.expires.is_some_and(|expires| expires > now);
        if current {
            if let Some(key) = cache.keys.iter().find(|key| key.kid == kid) {
                return Ok(key.clone());
            }
            if cache.refresh_after.is_some_and(|wait| wait > now) {
                return Err(HttpError::InvalidRequest.into());
            }
            cache.refresh_after = Some(now + ROTATION_WAIT);
        }
        let request = self
            .client
            .request(Method::GET, &[])
            .map_err(KeyFailure::Request)?
            .header(ACCEPT, "application/json");
        let response = send(request)
            .await
            .and_then(accepted)
            .map_err(KeyFailure::Request)?;
        let payload: Value = json(response).await.map_err(KeyFailure::Request)?;
        let Some(raw_keys) = payload.get("keys").and_then(Value::as_array) else {
            return Err(KeyFailure::Empty);
        };
        let keys: Vec<SigningKey> = raw_keys
            .iter()
            .filter_map(|entry| serde_json::from_value::<SigningKey>(entry.clone()).ok())
            .collect();
        if keys.is_empty() {
            return Err(KeyFailure::Empty);
        }
        cache.expires = Some(now + CACHE_TTL);
        cache.keys = keys;
        cache
            .keys
            .iter()
            .find(|key| key.kid == kid)
            .cloned()
            .ok_or_else(|| HttpError::InvalidRequest.into())
    }
}

fn is_multi(authority: &str) -> bool {
    matches!(
        authority.to_ascii_lowercase().as_str(),
        "common" | "organizations" | "consumers"
    )
}

pub fn microsoft_issuers(authority: &str, token_tenant: Option<&str>) -> Vec<String> {
    let normalized = authority.to_ascii_lowercase();
    let tenant = if is_multi(&normalized) {
        let Some(tenant) =
            token_tenant.filter(|tid| tid.len() == 36 && Uuid::parse_str(tid).is_ok())
        else {
            return Vec::new();
        };
        let personal = tenant.eq_ignore_ascii_case(PERSONAL_TENANT);
        if (normalized == "organizations" && personal) || (normalized == "consumers" && !personal) {
            return Vec::new();
        }
        tenant
    } else {
        authority
    };
    vec![
        format!("https://login.microsoftonline.com/{tenant}/v2.0"),
        format!("https://sts.windows.net/{tenant}/"),
    ]
}
