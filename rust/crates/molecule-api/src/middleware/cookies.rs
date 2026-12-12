//! Express-compatible cookie decoding and key rotation for Axum handlers.

mod response;

pub use response::{CookiePriority, SameSite, SetCookieError, SetCookieOptions};

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::fmt;
use std::sync::Arc;

use axum::extract::FromRequestParts;
use axum::http::{HeaderMap, header, request::Parts};
use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use hmac::{Hmac, Mac};
use percent_encoding::percent_decode_str;
use serde_json::Value;
use sha2::Sha256;

use crate::{
    bond::{Category, MissingBond, Registry},
    secrets::SecretValue,
};

pub const COOKIE_PARSER: Category<CookieParser> = Category::new("middleware:cookie-parser");
pub const COOKIE_PARSER_FACTORY: Category<dyn CookieParserFactory> =
    Category::new("middleware:cookie-parser:factory");

/// The configured signing key list was empty or contained an empty key.
#[derive(Debug)]
pub struct InvalidSigningKeys;

impl fmt::Display for InvalidSigningKeys {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("cookie signing keys must be nonempty")
    }
}

impl std::error::Error for InvalidSigningKeys {}

pub type Decoder = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

#[derive(Default)]
pub struct CookieOptions {
    pub signing_keys: Option<Vec<SecretValue>>,
    pub decoder: Option<Decoder>,
}

pub struct AxumCookieParser;

pub trait CookieParserFactory: Send + Sync {
    fn create(&self, options: CookieOptions) -> Result<CookieParser, InvalidSigningKeys>;
}

#[derive(Debug)]
pub enum CookieParserError {
    MissingFactory(MissingBond),
    InvalidSigningKeys(InvalidSigningKeys),
}

impl fmt::Display for CookieParserError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingFactory(error) => error.fmt(formatter),
            Self::InvalidSigningKeys(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for CookieParserError {}

/// Create a parser through the configured factory and validate signing keys at startup.
pub fn create_cookie_parser(
    registry: &Registry,
    options: CookieOptions,
) -> Result<CookieParser, CookieParserError> {
    registry
        .require(COOKIE_PARSER_FACTORY)
        .map_err(CookieParserError::MissingFactory)?
        .create(options)
        .map_err(CookieParserError::InvalidSigningKeys)
}

impl CookieParserFactory for AxumCookieParser {
    fn create(&self, options: CookieOptions) -> Result<CookieParser, InvalidSigningKeys> {
        let mut parser = match options.signing_keys {
            Some(keys) => CookieParser::with_signing_keys(
                keys.into_iter()
                    .map(|key| key.expose().as_bytes().to_vec())
                    .collect(),
            )?,
            None => CookieParser::default(),
        };
        parser.decoder = options.decoder;
        Ok(parser)
    }
}

/// Set `Extension<CookieParser>` on a router to use signing or a custom decoder.
#[derive(Clone, Default)]
pub struct CookieParser {
    keys: Arc<[Vec<u8>]>,
    decoder: Option<Decoder>,
}

impl CookieParser {
    /// Accept cookie signatures made with the current key or any previous key.
    pub fn with_signing_keys(keys: Vec<Vec<u8>>) -> Result<Self, InvalidSigningKeys> {
        if keys.is_empty() || keys.iter().any(Vec::is_empty) {
            return Err(InvalidSigningKeys);
        }
        Ok(Self {
            keys: keys.into(),
            decoder: None,
        })
    }

    /// Use a custom decoder. Returning `None` preserves the original wire value.
    pub fn with_decoder(
        mut self,
        decoder: impl Fn(&str) -> Option<String> + Send + Sync + 'static,
    ) -> Self {
        self.decoder = Some(Arc::new(decoder));
        self
    }

    /// Sign an unencoded cookie value with the current key for an Express-compatible response.
    pub fn sign(&self, value: &str) -> Result<String, InvalidSigningKeys> {
        let key = self.keys.first().ok_or(InvalidSigningKeys)?;
        let signature = cookie_mac(key, value).finalize().into_bytes();
        Ok(format!("s:{value}.{}", STANDARD_NO_PAD.encode(signature)))
    }

    /// Parse cookie headers in wire order and keep the first value for each name.
    pub fn parse(&self, headers: &HeaderMap) -> Cookies {
        let mut cookies = Cookies::default();
        for header in headers.get_all(header::COOKIE) {
            let Ok(header) = header.to_str() else {
                continue;
            };
            for pair in header.split(';') {
                let Some((name, value)) = pair.split_once('=') else {
                    continue;
                };
                let name = name.trim_matches([' ', '\t']);
                if name.is_empty()
                    || cookies.plain.contains_key(name)
                    || cookies.signed.contains_key(name)
                {
                    continue;
                }
                let value = value.trim_matches([' ', '\t']);
                let value = if value.starts_with('"') && value.ends_with('"') {
                    value
                        .get(1..value.len().saturating_sub(1))
                        .unwrap_or_default()
                } else {
                    value
                };
                let decoded = match &self.decoder {
                    Some(decode) => decode(value),
                    None => decode_uri_component(value),
                }
                .unwrap_or_else(|| value.to_owned());
                if let Some(signed) = decoded.strip_prefix("s:").filter(|_| !self.keys.is_empty()) {
                    let value = self
                        .verify(signed)
                        .map(|value| json_cookie(value.to_owned()))
                        .unwrap_or(Value::Bool(false));
                    cookies.signed.insert(name.to_owned(), value);
                } else {
                    cookies.plain.insert(name.to_owned(), json_cookie(decoded));
                }
            }
        }
        cookies
    }

    fn verify<'a>(&self, signed: &'a str) -> Option<&'a str> {
        let (value, signature) = signed.rsplit_once('.')?;
        if signature.len() != 43 {
            return None;
        }
        let signature = STANDARD_NO_PAD.decode(signature).ok()?;
        self.keys
            .iter()
            .any(|key| cookie_mac(key, value).verify_slice(&signature).is_ok())
            .then_some(value)
    }
}

fn cookie_mac(key: &[u8], value: &str) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts keys of any length");
    mac.update(value.as_bytes());
    mac
}

/// Request cookies as plain strings or values using Express's `j:` convention.
#[derive(Default)]
pub struct Cookies {
    plain: BTreeMap<String, Value>,
    signed: BTreeMap<String, Value>,
}

impl Cookies {
    /// Read unsigned cookies with the standard decoder.
    pub fn from_headers(headers: &HeaderMap) -> Self {
        CookieParser::default().parse(headers)
    }

    /// Retrieve a plain cookie value.
    pub fn get(&self, name: &str) -> Option<&Value> {
        self.plain.get(name)
    }

    /// Retrieve a signed cookie value. An invalid signature resolves to `false`.
    pub fn get_signed(&self, name: &str) -> Option<&Value> {
        self.signed.get(name)
    }
}

impl<S: Send + Sync> FromRequestParts<S> for Cookies {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let extensions = &parts.extensions;
        if let Some(parser) = extensions.get::<CookieParser>() {
            return Ok(parser.parse(&parts.headers));
        }
        let parser = extensions
            .get::<Arc<Registry>>()
            .and_then(|bonds| bonds.get(COOKIE_PARSER));
        Ok(parser.map_or_else(
            || Self::from_headers(&parts.headers),
            |parser| parser.parse(&parts.headers),
        ))
    }
}

fn decode_uri_component(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    for (index, _) in bytes.iter().enumerate().filter(|(_, byte)| **byte == b'%') {
        let escape = bytes.get(index + 1..index + 3)?;
        if !escape.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
    }
    percent_decode_str(value)
        .decode_utf8()
        .ok()
        .map(|value| value.into_owned())
}

fn json_cookie(decoded: String) -> Value {
    decoded
        .strip_prefix("j:")
        .and_then(|json| serde_json::from_str::<Value>(json).ok())
        .filter(|value| match value {
            Value::Null | Value::Bool(false) => false,
            Value::String(value) => !value.is_empty(),
            Value::Number(value) => value.as_f64() != Some(0.0),
            _ => true,
        })
        .unwrap_or(Value::String(decoded))
}
