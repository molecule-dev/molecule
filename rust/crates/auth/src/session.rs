use axum::http::{HeaderMap, HeaderValue, Method, header};
use chrono::Utc;
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, encode};
use molecule_api::middleware::cookies::Cookies;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const LIFETIME: i64 = 7 * 24 * 60 * 60;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Claims {
    pub(crate) id: Uuid,
    pub(crate) user_id: Uuid,
    pub(crate) device_id: Uuid,
    iat: i64,
    exp: i64,
}

pub(crate) struct Credential {
    pub(crate) claims: Claims,
    pub(crate) bearer: Option<String>,
}

pub(crate) struct Sessions {
    signer: EncodingKey,
    verifier: DecodingKey,
    validation: Validation,
    secure_cookies: bool,
    trusted_origins: Vec<HeaderValue>,
}

impl Sessions {
    pub(crate) fn new(key: &[u8], secure_cookies: bool, trusted_origins: Vec<HeaderValue>) -> Self {
        let mut validation = Validation::new(Algorithm::HS256);
        validation.leeway = 0;
        Self {
            signer: EncodingKey::from_secret(key),
            verifier: DecodingKey::from_secret(key),
            validation,
            secure_cookies,
            trusted_origins,
        }
    }

    pub(crate) fn issue(
        &self,
        user_id: Uuid,
        device_id: Uuid,
    ) -> Result<(Claims, String), jsonwebtoken::errors::Error> {
        let iat = Utc::now().timestamp();
        let claims = Claims {
            id: Uuid::new_v4(),
            user_id,
            device_id,
            iat,
            exp: iat + LIFETIME,
        };
        let token = encode(&Header::new(Algorithm::HS256), &claims, &self.signer)?;
        Ok((claims, token))
    }

    pub(crate) fn read(&self, headers: &HeaderMap, method: &Method) -> Option<Credential> {
        let bearer = if let Some(value) = headers.get(header::AUTHORIZATION) {
            let (scheme, token) = value.to_str().ok()?.trim().split_once(' ')?;
            if !scheme.eq_ignore_ascii_case("bearer") && !scheme.eq_ignore_ascii_case("token") {
                return None;
            }
            Some(token.trim().to_owned())
        } else {
            None
        };
        let cookies = Cookies::from_headers(headers);
        let cookie = self
            .allows_cookie(headers, method)
            .then(|| cookies.get(self.name("token"))?.as_str())
            .flatten();
        let token = bearer.as_deref().or(cookie)?;
        let claims = decode::<Claims>(token, &self.verifier, &self.validation)
            .ok()?
            .claims;
        Some(Credential { claims, bearer })
    }

    fn allows_cookie(&self, headers: &HeaderMap, method: &Method) -> bool {
        if matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
            return true;
        }
        if let Some(origin) = headers.get(header::ORIGIN) {
            return self.trusted_origins.contains(origin)
                || headers
                    .get("sec-fetch-site")
                    .is_some_and(|site| site == "same-origin");
        }
        headers
            .get("sec-fetch-site")
            .is_none_or(|site| matches!(site.to_str(), Ok("same-origin" | "none")))
    }

    pub(crate) fn send(&self, headers: &mut HeaderMap, claims: &Claims, token: &str) {
        let mut credential = HeaderValue::from_str(&format!("Bearer {token}"))
            .expect("JWT forms a valid header value");
        credential.set_sensitive(true);
        headers.insert(header::AUTHORIZATION, credential);
        self.cookie(headers, self.name("token"), token, true, LIFETIME);
        self.cookie(
            headers,
            self.name("sessionId"),
            &claims.id.to_string(),
            true,
            LIFETIME,
        );
        self.cookie(headers, "mol_auth", "1", false, LIFETIME);
    }

    pub(crate) fn clear(&self, headers: &mut HeaderMap) {
        self.cookie(headers, self.name("token"), "", true, 0);
        self.cookie(headers, self.name("sessionId"), "", true, 0);
        self.cookie(headers, "mol_auth", "", false, 0);
    }

    pub(crate) fn name(&self, name: &'static str) -> &'static str {
        match (self.secure_cookies, name) {
            (true, "token") => "__Host-token",
            (true, "sessionId") => "__Host-sessionId",
            (true, "oauth_state") => "__Host-oauth_state",
            (true, "oauth_verifier") => "__Host-oauth_verifier",
            (true, "oauth_redirect") => "__Host-oauth_redirect",
            _ => name,
        }
    }

    pub(crate) fn cookie(
        &self,
        headers: &mut HeaderMap,
        name: &str,
        value: &str,
        http_only: bool,
        max_age: i64,
    ) {
        let secure = if self.secure_cookies { "; Secure" } else { "" };
        let http_only = if http_only { "; HttpOnly" } else { "" };
        let mut value = HeaderValue::from_str(&format!(
            "{name}={value}; Max-Age={max_age}; Path=/; SameSite=Lax{secure}{http_only}"
        ))
        .expect("Molecule session cookie data forms a valid header value");
        value.set_sensitive(true);
        headers.append(header::SET_COOKIE, value);
    }
}
