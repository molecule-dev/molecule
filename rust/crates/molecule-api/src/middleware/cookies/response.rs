use std::{fmt, fmt::Write};

use chrono::{DateTime, Datelike, TimeDelta, Utc};
use http::HeaderValue;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};

use super::CookieParser;

const COOKIE_ENCODING: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CookiePriority {
    Low,
    Medium,
    High,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SameSite {
    Strict,
    Lax,
    None,
}

type Encoder<'a> = &'a (dyn Fn(&str) -> String + Send + Sync);

#[derive(Default)]
pub struct SetCookieOptions<'a> {
    pub max_age_ms: Option<i64>,
    pub expires: Option<DateTime<Utc>>,
    pub domain: Option<&'a str>,
    pub path: Option<&'a str>,
    pub http_only: bool,
    pub secure: bool,
    pub partitioned: bool,
    pub priority: Option<CookiePriority>,
    pub same_site: Option<SameSite>,
    pub signed: bool,
    pub encode: Option<Encoder<'a>>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SetCookieError {
    Name,
    Value,
    Domain,
    Path,
    Expiry,
    SigningKey,
    SecureAttributes,
}

impl fmt::Display for SetCookieError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Name => "invalid cookie name",
            Self::Value => "invalid cookie value",
            Self::Domain => "invalid cookie domain",
            Self::Path => "invalid cookie path",
            Self::Expiry => "invalid cookie expiry",
            Self::SigningKey => "signed cookies require a configured signing key",
            Self::SecureAttributes => "cookie attributes require a secure cookie",
        })
    }
}

impl std::error::Error for SetCookieError {}

impl CookieParser {
    /// Serialize a Set-Cookie value using the current key when signing is requested.
    pub fn serialize(
        &self,
        name: &str,
        value: &str,
        options: SetCookieOptions<'_>,
    ) -> Result<HeaderValue, SetCookieError> {
        self.serialize_at(name, value, options, Utc::now())
    }

    /// Serialize a cookie with an explicit clock for its expiration time.
    pub fn serialize_at(
        &self,
        name: &str,
        value: &str,
        options: SetCookieOptions<'_>,
        now: DateTime<Utc>,
    ) -> Result<HeaderValue, SetCookieError> {
        if name.is_empty() || !name.bytes().all(|byte| cookie_octet(byte) && byte != b'=') {
            return Err(SetCookieError::Name);
        }
        let domain = options.domain.filter(|domain| !domain.is_empty());
        let path = options.path.unwrap_or("/");
        if domain.is_some_and(|domain| !valid_domain(domain)) {
            return Err(SetCookieError::Domain);
        }
        if !path
            .bytes()
            .all(|byte| matches!(byte, 0x20..=0x3a | 0x3d..=0x7e))
        {
            return Err(SetCookieError::Path);
        }
        if (name.starts_with("__Host-") && (domain.is_some() || path != "/"))
            || (!options.secure
                && (name.starts_with("__Host-")
                    || name.starts_with("__Secure-")
                    || options.partitioned
                    || options.same_site == Some(SameSite::None)))
        {
            return Err(SetCookieError::SecureAttributes);
        }
        let signed_value;
        let value = if options.signed {
            signed_value = self.sign(value).map_err(|_| SetCookieError::SigningKey)?;
            &signed_value
        } else {
            value
        };
        let value = options.encode.map_or_else(
            || utf8_percent_encode(value, COOKIE_ENCODING).to_string(),
            |encode| encode(value),
        );
        if !value.bytes().all(cookie_octet) {
            return Err(SetCookieError::Value);
        }

        let mut header = format!("{name}={value}");
        let expires = match options.max_age_ms {
            Some(milliseconds) => {
                let offset =
                    TimeDelta::try_milliseconds(milliseconds).ok_or(SetCookieError::Expiry)?;
                write!(header, "; Max-Age={}", milliseconds.div_euclid(1000)).unwrap();
                Some(
                    now.checked_add_signed(offset)
                        .ok_or(SetCookieError::Expiry)?,
                )
            }
            None => options.expires,
        };
        if let Some(domain) = domain {
            write!(header, "; Domain={domain}").unwrap();
        }
        if !path.is_empty() {
            write!(header, "; Path={path}").unwrap();
        }
        if let Some(expires) = expires {
            if !(1601..=9999).contains(&expires.year()) {
                return Err(SetCookieError::Expiry);
            }
            write!(
                header,
                "; Expires={}",
                expires.format("%a, %d %b %Y %H:%M:%S GMT")
            )
            .unwrap();
        }
        if options.http_only {
            header.push_str("; HttpOnly");
        }
        if options.secure {
            header.push_str("; Secure");
        }
        if options.partitioned {
            header.push_str("; Partitioned");
        }
        if let Some(priority) = options.priority {
            header.push_str(match priority {
                CookiePriority::Low => "; Priority=Low",
                CookiePriority::Medium => "; Priority=Medium",
                CookiePriority::High => "; Priority=High",
            });
        }
        if let Some(same_site) = options.same_site {
            header.push_str(match same_site {
                SameSite::Strict => "; SameSite=Strict",
                SameSite::Lax => "; SameSite=Lax",
                SameSite::None => "; SameSite=None",
            });
        }
        let mut value = HeaderValue::from_str(&header).map_err(|_| SetCookieError::Value)?;
        value.set_sensitive(true);
        Ok(value)
    }
}

fn cookie_octet(byte: u8) -> bool {
    matches!(byte, 0x21..=0x3a | 0x3c..=0x7e)
}

fn valid_domain(domain: &str) -> bool {
    domain
        .strip_prefix('.')
        .unwrap_or(domain)
        .split('.')
        .all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}
