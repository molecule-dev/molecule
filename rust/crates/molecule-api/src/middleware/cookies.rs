//! Cookie header extraction for Molecule request handlers.

use std::collections::BTreeMap;
use std::convert::Infallible;

use axum::extract::FromRequestParts;
use axum::http::{HeaderMap, header, request::Parts};
use percent_encoding::percent_decode_str;
use serde_json::Value;

/// Request cookies as plain strings or values using Express's `j:` convention.
#[derive(Default)]
pub struct Cookies(BTreeMap<String, Value>);

impl Cookies {
    /// Parse cookie headers in wire order, keeping the first instance of each name.
    pub fn from_headers(headers: &HeaderMap) -> Self {
        let mut cookies = BTreeMap::new();
        for header in headers.get_all(header::COOKIE) {
            let Ok(header) = header.to_str() else {
                continue;
            };
            for pair in header.split(';') {
                let Some((name, value)) = pair.split_once('=') else {
                    continue;
                };
                let name = name.trim_matches([' ', '\t']);
                if name.is_empty() || cookies.contains_key(name) {
                    continue;
                }
                let value = value.trim_matches([' ', '\t']);
                let value = value
                    .strip_prefix('"')
                    .and_then(|value| value.strip_suffix('"'))
                    .unwrap_or(value);
                let decoded = percent_decode_str(value)
                    .decode_utf8()
                    .unwrap_or_else(|_| value.into());
                let value = decoded
                    .strip_prefix("j:")
                    .and_then(|json| serde_json::from_str::<Value>(json).ok())
                    .filter(|value| match value {
                        Value::Null | Value::Bool(false) => false,
                        Value::String(value) => !value.is_empty(),
                        Value::Number(value) => value.as_f64() != Some(0.0),
                        _ => true,
                    })
                    .unwrap_or_else(|| Value::String(decoded.into_owned()));
                cookies.insert(name.to_owned(), value);
            }
        }
        Self(cookies)
    }

    /// Retrieve a parsed cookie value.
    pub fn get(&self, name: &str) -> Option<&Value> {
        self.0.get(name)
    }
}

impl<S: Send + Sync> FromRequestParts<S> for Cookies {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(Self::from_headers(&parts.headers))
    }
}
