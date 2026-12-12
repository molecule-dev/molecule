use std::{sync::Arc, time::Duration};

use axum::http::{HeaderMap, HeaderValue, Method, header};
use chrono::Utc;
use molecule_api::bond::Registry;
use molecule_api::config::CONFIG;
use molecule_api::jwt::{self, JwtError, SignOptions, VerifyOptions};
use molecule_api::middleware::cookies::Cookies;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::Url;
use uuid::Uuid;

/// Default `Authorization` header scheme written when no custom scheme is configured.
pub const DEFAULT_AUTH_SCHEME: &str = "Bearer";

const DEFAULT_SESSION_REFRESH_AGE: Duration = Duration::from_secs(30 * 60);

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Claims {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) id: Option<Uuid>,
    pub(crate) user_id: Uuid,
    pub(crate) device_id: Uuid,
    iat: i64,
    exp: i64,
    #[serde(flatten)]
    pub(crate) additional: Map<String, Value>,
}

pub(crate) struct Credential {
    pub(crate) claims: Claims,
    pub(crate) bearer: Option<String>,
}

pub(crate) struct Sessions {
    registry: Arc<Registry>,
    secure_cookies: bool,
    cross_site_cookies: bool,
    allow_cookie_session: bool,
    auth_scheme: String,
    trusted_origins: Vec<HeaderValue>,
    lifetime: u32,
    refresh_age: Duration,
}

impl Sessions {
    pub(crate) fn new(
        registry: Arc<Registry>,
        secure_cookies: bool,
        trusted_origins: Vec<HeaderValue>,
        lifetime: u32,
        auth_scheme: Option<String>,
        allow_cookie_session: Option<bool>,
        cross_site_cookies: Option<bool>,
    ) -> Self {
        // The user resource interprets JWT_REFRESH_TIME as a session age in milliseconds.
        let refresh_age = config_value(&registry, "JWT_REFRESH_TIME")
            .and_then(|value| value.trim().parse::<u64>().ok())
            .filter(|millis| *millis != 0)
            .map_or(DEFAULT_SESSION_REFRESH_AGE, Duration::from_millis);
        let auth_scheme = normalize_auth_scheme(
            auth_scheme
                .or_else(|| config_value(&registry, "AUTH_SCHEME"))
                .or_else(|| std::env::var("AUTH_SCHEME").ok()),
        );
        let allow_cookie_session = allow_cookie_session
            .unwrap_or_else(|| auth_scheme.eq_ignore_ascii_case(DEFAULT_AUTH_SCHEME));
        let cross_site_cookies = cross_site_cookies.unwrap_or_else(|| {
            config_value(&registry, "MOL_CROSS_SITE_COOKIES")
                .or_else(|| std::env::var("MOL_CROSS_SITE_COOKIES").ok())
                .is_some_and(|value| value.trim() == "1")
        });
        let mut trusted = trusted_origins;
        for key in ["APP_ORIGIN", "SITE_ORIGIN"] {
            let configured = config_value(&registry, key).or_else(|| std::env::var(key).ok());
            if let Some(raw) = configured {
                for entry in raw.split(',') {
                    if let Some(origin) = normalize_origin_header(entry)
                        && !trusted.contains(&origin)
                    {
                        trusted.push(origin);
                    }
                }
            }
        }
        Self {
            registry,
            secure_cookies,
            cross_site_cookies,
            allow_cookie_session,
            auth_scheme,
            trusted_origins: trusted,
            lifetime,
            refresh_age,
        }
    }

    pub(crate) async fn issue(
        &self,
        user_id: Uuid,
        device_id: Uuid,
    ) -> Result<(Claims, String), JwtError> {
        self.issue_with_extra(user_id, device_id, Map::new()).await
    }

    pub(crate) async fn issue_with_extra(
        &self,
        user_id: Uuid,
        device_id: Uuid,
        additional: Map<String, Value>,
    ) -> Result<(Claims, String), JwtError> {
        self.issue_for(Uuid::new_v4(), user_id, device_id, additional)
            .await
    }

    pub(crate) async fn refresh(
        &self,
        claims: &Claims,
    ) -> Result<Option<(Claims, String)>, JwtError> {
        let age = Utc::now()
            .timestamp_millis()
            .saturating_sub(claims.iat.saturating_mul(1000));
        let age = Duration::from_millis(u64::try_from(age).unwrap_or_default());
        if age <= self.refresh_age {
            return Ok(None);
        }
        let mut additional = claims.additional.clone();
        additional.remove("nbf");
        self.issue_for(
            claims.id.unwrap_or_else(Uuid::new_v4),
            claims.user_id,
            claims.device_id,
            additional,
        )
        .await
        .map(Some)
    }

    async fn issue_for(
        &self,
        id: Uuid,
        user_id: Uuid,
        device_id: Uuid,
        additional: Map<String, Value>,
    ) -> Result<(Claims, String), JwtError> {
        let iat = Utc::now().timestamp();
        let claims = Claims {
            id: Some(id),
            user_id,
            device_id,
            iat,
            exp: iat
                .checked_add(i64::from(self.lifetime))
                .ok_or(JwtError::InvalidClaims)?,
            additional,
        };
        let Value::Object(mut payload) =
            serde_json::to_value(&claims).map_err(|_| JwtError::InvalidClaims)?
        else {
            return Err(JwtError::InvalidClaims);
        };
        payload.remove("exp");
        let token = jwt::sign_session(
            &self.registry,
            payload,
            SignOptions {
                expires_in: Some(Duration::from_secs(u64::from(self.lifetime))),
                ..SignOptions::default()
            },
        )
        .await?;
        if !safe_compact_token(&token) {
            return Err(JwtError::InvalidToken);
        }
        Ok((claims, token))
    }

    pub(crate) async fn read(&self, headers: &HeaderMap, method: &Method) -> Option<Credential> {
        let bearer = if let Some(value) = headers.get(header::AUTHORIZATION) {
            let (scheme, token) = value.to_str().ok()?.trim().split_once(' ')?;
            if !scheme.eq_ignore_ascii_case("bearer")
                && !scheme.eq_ignore_ascii_case("token")
                && !scheme.eq_ignore_ascii_case(&self.auth_scheme)
            {
                return None;
            }
            Some(token.trim().to_owned())
        } else {
            None
        };
        let cookies = Cookies::from_headers(headers);
        let cookie = (self.allow_cookie_session && self.allows_cookie(headers, method))
            .then(|| cookies.get(self.name("token"))?.as_str())
            .flatten();
        let token = bearer.as_deref().or(cookie)?;
        let verified = jwt::verify_session(&self.registry, token, VerifyOptions::default())
            .await
            .ok()?;
        let claims = serde_json::from_value(Value::Object(verified.claims)).ok()?;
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
        self.send_header(headers, token);
        if self.allow_cookie_session {
            self.send_cookies(headers, claims, token);
        }
    }

    pub(crate) fn send_header(&self, headers: &mut HeaderMap, token: &str) {
        let mut credential = HeaderValue::from_str(&format!("{} {token}", self.auth_scheme))
            .expect("JWT forms a valid header value");
        credential.set_sensitive(true);
        headers.insert(header::AUTHORIZATION, credential);
    }

    pub(crate) fn send_cookies(&self, headers: &mut HeaderMap, claims: &Claims, token: &str) {
        if !self.allow_cookie_session {
            return;
        }
        let max_age = i64::from(self.lifetime);
        let session_id = claims.id.unwrap_or_else(Uuid::new_v4).to_string();
        self.cookie(headers, self.name("token"), token, true, max_age);
        self.cookie(headers, self.name("sessionId"), &session_id, true, max_age);
        self.cookie(headers, "mol_auth", "1", false, max_age);
    }

    pub(crate) fn clear(&self, headers: &mut HeaderMap) {
        for base in ["token", "sessionId"] {
            let effective = self.name(base);
            self.cookie(headers, effective, "", true, 0);
            if effective != base {
                self.cookie(headers, base, "", true, 0);
            }
        }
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
        let (same_site, secure, partitioned) = if self.cross_site_cookies {
            ("None", "; Secure", "; Partitioned")
        } else if self.secure_cookies {
            ("Lax", "; Secure", "")
        } else {
            ("Lax", "", "")
        };
        let http_only = if http_only { "; HttpOnly" } else { "" };
        let mut value = HeaderValue::from_str(&format!(
            "{name}={value}; Max-Age={max_age}; Path=/; SameSite={same_site}{secure}{partitioned}{http_only}"
        ))
        .expect("Molecule session cookie data forms a valid header value");
        value.set_sensitive(true);
        headers.append(header::SET_COOKIE, value);
    }
}

fn config_value(registry: &Registry, key: &str) -> Option<String> {
    registry
        .get(CONFIG)
        .and_then(|config| config.get(key))
        .map(|value| value.expose().to_owned())
}

fn normalize_auth_scheme(raw: Option<String>) -> String {
    let Some(raw) = raw else {
        return DEFAULT_AUTH_SCHEME.to_owned();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || !is_rfc7235_token(trimmed) {
        return DEFAULT_AUTH_SCHEME.to_owned();
    }
    trimmed.to_owned()
}

fn is_rfc7235_token(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(
                    byte,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

fn normalize_origin_header(raw: &str) -> Option<HeaderValue> {
    let parsed = Url::parse(raw.trim()).ok()?;
    let origin = parsed.origin().ascii_serialization();
    if origin == "null" {
        return None;
    }
    HeaderValue::from_str(&origin).ok()
}

fn safe_compact_token(token: &str) -> bool {
    let mut parts = token.split('.');
    let valid = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    };
    (0..3).all(|_| parts.next().is_some_and(valid)) && parts.next().is_none()
}
