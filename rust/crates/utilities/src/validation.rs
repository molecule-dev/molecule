//! Standalone typed validation for resource properties, emails, and UUIDs.

use std::fmt;

use serde::de::DeserializeOwned;
use serde_json::Value;

pub use molecule_api::middleware::validation::{Schema, ValidationIssue};

/// Determine whether the text matches Molecule's UUID validation rule, including versions 6–8 and the max UUID.
pub fn is_uuid(value: &str) -> bool {
    if value.eq_ignore_ascii_case("ffffffff-ffff-ffff-ffff-ffffffffffff") {
        return true;
    }
    let bytes = value.as_bytes();
    bytes.len() == 36
        && (b'0'..=b'8').contains(&bytes[14])
        && matches!(
            bytes[19].to_ascii_lowercase(),
            b'0' | b'8' | b'9' | b'a' | b'b'
        )
        && bytes.iter().enumerate().all(|(index, &byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

/// Determine whether the email address matches the requested Molecule validation mode.
pub fn is_email(value: &str, strict: bool) -> bool {
    let Some((local, domain)) = value.rsplit_once('@') else {
        return false;
    };
    if local.is_empty() || domain.is_empty() {
        return false;
    }
    if !strict {
        return !local.contains('@')
            && !value.chars().any(js_whitespace)
            && domain
                .char_indices()
                .any(|(index, ch)| ch == '.' && index > 0 && index < domain.len() - 1);
    }
    (quoted_local(local)
        || local.split('.').all(|segment| {
            !segment.is_empty()
                && segment
                    .chars()
                    .all(|ch| !js_whitespace(ch) && !"<>()[]\\,;:@\"".contains(ch))
        }))
        && (ipv4_domain(domain) || named_domain(domain))
}

fn js_whitespace(ch: char) -> bool {
    matches!(ch, '\t'..='\r' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn quoted_local(local: &str) -> bool {
    local
        .strip_prefix('"')
        .and_then(|inner| inner.strip_suffix('"'))
        .is_some_and(|inner| {
            !inner.is_empty() && !inner.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
        })
}

fn ipv4_domain(domain: &str) -> bool {
    let domain = domain.strip_prefix('[').unwrap_or(domain);
    let domain = domain.strip_suffix(']').unwrap_or(domain);
    let mut parts = domain.split('.');
    (0..4).all(|_| {
        parts.next().is_some_and(|part| {
            (1..=3).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit())
        })
    }) && parts.next().is_none()
}

fn named_domain(domain: &str) -> bool {
    let Some((labels, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    tld.len() >= 2
        && tld.bytes().all(|byte| byte.is_ascii_alphabetic())
        && labels.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

/// A typed props validation error with a resource and field path.
#[derive(Debug)]
pub struct InvalidProps {
    pub resource: String,
    pub field: String,
}

impl std::fmt::Display for InvalidProps {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}.{}: Invalid field", self.resource, self.field)
    }
}

impl std::error::Error for InvalidProps {}

/// Deserialize data into a resource shape and report the first invalid field path.
pub fn get_valid_props<T: DeserializeOwned>(
    resource: &str,
    props: Value,
) -> Result<T, InvalidProps> {
    serde_path_to_error::deserialize(props).map_err(|error| InvalidProps {
        resource: resource.to_owned(),
        field: error
            .path()
            .iter()
            .map(|segment| match segment {
                serde_path_to_error::Segment::Seq { index } => index.to_string(),
                _ => segment.to_string(),
            })
            .collect::<Vec<_>>()
            .join("."),
    })
}

/// Parse and coerce values using the same typed schema as the request validators.
pub fn validate<S: Schema>(props: Value) -> Result<S::Output, Vec<ValidationIssue>> {
    S::parse(props)
}

/// Rust's result preserves schema issues for callers that handle validation inline.
pub use validate as safe_parse;

#[derive(Debug, Eq, PartialEq)]
pub struct InvalidSchemaProps {
    pub resource: String,
    pub issues: Vec<ValidationIssue>,
}

impl fmt::Display for InvalidSchemaProps {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (index, issue) in self.issues.iter().enumerate() {
            if index > 0 {
                formatter.write_str(", ")?;
            }
            write!(
                formatter,
                "{}.{}: {}",
                self.resource, issue.field, issue.message
            )?;
        }
        Ok(())
    }
}

impl std::error::Error for InvalidSchemaProps {}

/// Validate resource props and preserve every issue in the schema's validation order.
pub fn get_valid_props_with_schema<S: Schema>(
    resource: &str,
    props: Value,
) -> Result<S::Output, InvalidSchemaProps> {
    validate::<S>(props).map_err(|issues| InvalidSchemaProps {
        resource: resource.to_owned(),
        issues,
    })
}
