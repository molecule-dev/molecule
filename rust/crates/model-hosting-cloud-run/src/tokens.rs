use std::{
    collections::HashMap,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use http::{Method, header};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use molecule_api::model_hosting::Error;
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use url::{Url, form_urlencoded::Serializer};

use crate::transport;

const CLOUD_PLATFORM: &str = "https://www.googleapis.com/auth/cloud-platform";
const GRANT: &str = "urn:ietf:params:oauth:grant-type:jwt-bearer";

#[derive(Deserialize)]
struct Credential {
    client_email: String,
    private_key: String,
    private_key_id: Option<String>,
}

struct Cached {
    token: String,
    expires: Instant,
}

pub(crate) struct TokenSource {
    issuer: String,
    key: EncodingKey,
    key_id: Option<String>,
    audience: Url,
    client: ServiceClient,
    cache: Mutex<HashMap<String, Cached>>,
}

impl TokenSource {
    pub(crate) fn new(raw: &str, endpoint: &str, timeout: Duration) -> Result<Self, Error> {
        let fields: Credential = serde_json::from_str(raw).map_err(|_| Error::Unavailable)?;
        let audience = Url::parse(endpoint).map_err(|_| Error::InvalidProviderResponse)?;
        if !secure_endpoint(&audience)
            || audience.query().is_some()
            || fields.client_email.trim().is_empty()
        {
            return Err(Error::Unavailable);
        }
        let key = EncodingKey::from_rsa_pem(fields.private_key.as_bytes())
            .map_err(|_| Error::Unavailable)?;
        let client = ServiceClient::new(audience.as_str(), None, timeout).map_err(transport)?;
        Ok(Self {
            issuer: fields.client_email,
            key,
            key_id: fields.private_key_id.filter(|id| !id.is_empty()),
            audience,
            client,
            cache: Mutex::default(),
        })
    }

    pub(crate) async fn access(&self) -> Result<String, Error> {
        self.token("access", None).await
    }

    pub(crate) async fn identity(&self, audience: &str) -> Result<String, Error> {
        self.token(audience, Some(audience)).await
    }

    async fn token(&self, key: &str, audience: Option<&str>) -> Result<String, Error> {
        let mut cache = self.cache.lock().await;
        let now = Instant::now();
        if let Some(hit) = cache
            .get(key)
            .filter(|entry| entry.expires.saturating_duration_since(now) > Duration::from_secs(60))
        {
            return Ok(hit.token.clone());
        }
        cache.retain(|_, entry| entry.expires > now);
        let issued = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::Unavailable)?
            .as_secs();
        let mut claims = json!({
            "iss":self.issuer,"aud":self.audience.as_str(),"iat":issued,"exp":issued.saturating_add(3600)
        });
        match audience {
            Some(audience) => claims["target_audience"] = json!(audience),
            None => claims["scope"] = json!(CLOUD_PLATFORM),
        }
        let mut header = Header::new(Algorithm::RS256);
        header.kid = self.key_id.clone();
        let jwt =
            jsonwebtoken::encode(&header, &claims, &self.key).map_err(|_| Error::Unavailable)?;
        let body = Serializer::new(String::new())
            .append_pair("grant_type", GRANT)
            .append_pair("assertion", &jwt)
            .finish();
        let request = self
            .client
            .request(Method::POST, &[])
            .map_err(transport)?
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body);
        let response = accepted(send(request).await.map_err(transport)?).map_err(transport)?;
        let value: Value = json(response).await.map_err(transport)?;
        let field = if audience.is_some() {
            "id_token"
        } else {
            "access_token"
        };
        let token = value[field]
            .as_str()
            .filter(|token| !token.is_empty() && token.len() <= 16_384)
            .ok_or(Error::InvalidProviderResponse)?
            .to_owned();
        let ttl = Duration::from_secs(value["expires_in"].as_u64().unwrap_or(3300).min(3600));
        if cache.len() < 256 {
            cache.insert(
                key.into(),
                Cached {
                    token: token.clone(),
                    expires: now + ttl,
                },
            );
        }
        Ok(token)
    }
}
