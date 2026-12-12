use std::num::NonZeroU16;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use molecule_api::secrets::SecretValue;
use serde_json::Value;

pub const DEFAULT_TOKEN_BYTES: NonZeroU16 = NonZeroU16::new(32).expect("nonzero token length");

/// Generate a URL-safe capability using operating-system entropy.
pub fn generate_token(bytes: NonZeroU16) -> Result<SecretValue, getrandom::Error> {
    let mut random = vec![0; usize::from(bytes.get())];
    getrandom::fill(&mut random)?;
    Ok(SecretValue::new(URL_SAFE_NO_PAD.encode(random)))
}

/// Read an object or array stored as JSON or as serialized text in a legacy row.
pub fn parse_metadata(raw: Value) -> Option<Value> {
    let value = match raw {
        Value::String(raw) => serde_json::from_str(&raw).ok()?,
        value => value,
    };
    (value.is_object() || value.is_array()).then_some(value)
}
