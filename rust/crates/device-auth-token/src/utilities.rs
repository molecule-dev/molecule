use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::TokenError;

pub const DEFAULT_PREFIX: &str = "dvt_";
pub const PLAINTEXT_BYTES: usize = 32;
pub const MASKED_TAIL_LENGTH: usize = 4;

/// An issued credential. Read its plaintext only when provisioning the device.
pub struct PlaintextToken {
    value: String,
    prefix_len: usize,
}

impl PlaintextToken {
    pub fn expose(&self) -> &str {
        &self.value
    }

    /// Show the issuance prefix and the last four characters of the encoded token.
    pub fn masked(&self) -> String {
        mask_plaintext_token(&self.value, Some(&self.value[..self.prefix_len]))
    }

    pub(crate) fn into_string(self) -> String {
        self.value
    }
}

pub fn generate_plaintext_token(prefix: Option<&str>) -> Result<PlaintextToken, TokenError> {
    let prefix = prefix.unwrap_or(DEFAULT_PREFIX);
    if prefix.is_empty()
        || prefix.len() > 64
        || !prefix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err(TokenError::InvalidPrefix);
    }
    let mut bytes = [0u8; PLAINTEXT_BYTES];
    getrandom::fill(&mut bytes).map_err(|_| TokenError::RandomUnavailable)?;
    Ok(PlaintextToken {
        value: format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes)),
        prefix_len: prefix.len(),
    })
}

pub fn hash_plaintext_token(plaintext: &str) -> String {
    format!("{:x}", Sha256::digest(plaintext.as_bytes()))
}

/// Display the trusted issuance prefix and the last four characters of a device token.
/// For existing tokens, prefer the stored mask. An omitted prefix recognizes the legacy format.
pub fn mask_plaintext_token(plaintext: &str, prefix: Option<&str>) -> String {
    let resolved = prefix.unwrap_or_else(|| inferred_prefix(plaintext));
    let mut units = 0;
    let start = plaintext
        .char_indices()
        .rev()
        .take_while(|(_, value)| {
            units += value.len_utf16();
            units <= MASKED_TAIL_LENGTH
        })
        .last()
        .map_or(plaintext.len(), |(index, _)| index);
    format!("{resolved}…{}", &plaintext[start..])
}

fn inferred_prefix(plaintext: &str) -> &str {
    let encoded_length = (PLAINTEXT_BYTES * 8).div_ceil(6);
    if let Some((prefix, random)) =
        plaintext.split_at_checked(plaintext.len().saturating_sub(encoded_length))
        && !prefix.is_empty()
        && prefix.ends_with('_')
        && prefix
            .bytes()
            .all(|value| value.is_ascii_alphanumeric() || matches!(value, b'_' | b'-'))
        && random
            .bytes()
            .all(|value| value.is_ascii_alphanumeric() || matches!(value, b'_' | b'-'))
    {
        return prefix;
    }
    let length: usize = plaintext
        .split_inclusive('_')
        .map_while(|segment| {
            let word = segment.strip_suffix('_')?;
            (!word.is_empty() && word.bytes().all(|value| value.is_ascii_lowercase()))
                .then_some(segment.len())
        })
        .sum();
    if length == 0 {
        DEFAULT_PREFIX
    } else {
        &plaintext[..length]
    }
}

/// Compare UTF-8 bytes without branching on the location of a differing byte.
/// Use fixed-size digests when the original token length must stay private.
pub fn constant_time_equal(left: &str, right: &str) -> bool {
    let (left, right) = (left.as_bytes(), right.as_bytes());
    let mut equal = left.len().ct_eq(&right.len());
    for index in 0..left.len().max(right.len()) {
        let a = left.get(index).copied().unwrap_or_default();
        let b = right.get(index).copied().unwrap_or_default();
        equal &= a.ct_eq(&b);
    }
    bool::from(equal)
}
