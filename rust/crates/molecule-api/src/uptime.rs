//! HTTPS and HTTP availability probes with one validation and verdict contract.

mod client;

pub use client::{UptimeClient, UptimeClientError};

use std::{collections::BTreeMap, fmt, net::IpAddr, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::{
    bond::{Category, MissingBond, Registry},
    http::HttpError,
};

pub const UPTIME: Category<dyn UptimeProvider> = Category::new("uptime");
pub const MAX_URL_CHARS: usize = 2048;
pub const MAX_TEXT_CHARS: usize = 256;
pub const MAX_BODY_BYTES: usize = 1_000_000;
pub const MAX_REDIRECTS: u8 = 3;
pub const DEFAULT_TIMEOUT_MS: u32 = 10_000;
pub const DEFAULT_DEGRADED_LATENCY_MS: u32 = 2_000;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum ProbeMethod {
    #[default]
    Get,
    Head,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Operational,
    Degraded,
    Down,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSpec {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<ProbeMethod>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expect_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expect_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub degraded_latency_ms: Option<u32>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issuer: Option<String>,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub valid_to: DateTime<Utc>,
    pub days_remaining: i64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub status: Status,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub checked_at: DateTime<Utc>,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<ProbeMethod>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redirects: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tls: Option<TlsInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_bytes_read: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expect_text_matched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl fmt::Debug for ProbeResult {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("ProbeResult")
            .field("status", &self.status)
            .field("http_status", &self.http_status)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProbeError {
    Invalid(&'static str),
    Transport(HttpError),
    ProviderRejected { status: u16, key: Option<String> },
}

impl fmt::Display for ProbeError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(reason) => out.write_str(reason),
            Self::Transport(error) => error.fmt(out),
            Self::ProviderRejected { status, .. } => {
                write!(out, "Uptime provider rejected the request ({status})")
            }
        }
    }
}

impl std::error::Error for ProbeError {}

impl From<HttpError> for ProbeError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

pub type Result<T> = std::result::Result<T, ProbeError>;

#[async_trait]
pub trait UptimeProvider: Send + Sync {
    async fn probe(&self, spec: &ProbeSpec) -> Result<ProbeResult>;
}

pub fn provider(bonds: &Registry) -> std::result::Result<Arc<dyn UptimeProvider>, MissingBond> {
    bonds.require(UPTIME)
}

pub struct ValidatedSpec<'a> {
    pub raw_url: &'a str,
    pub url: Url,
    pub method: ProbeMethod,
    pub timeout_ms: u32,
    pub expect_status: Option<u16>,
    pub expect_text: Option<&'a str>,
    pub degraded_latency_ms: u32,
}

impl ProbeSpec {
    pub fn validate(&self) -> Result<ValidatedSpec<'_>> {
        if self.url.is_empty() || self.url.encode_utf16().count() > MAX_URL_CHARS {
            return Err(ProbeError::Invalid("\"url\" must be 1-2048 characters."));
        }
        let url = Url::parse(&self.url).map_err(|_| invalid_url())?;
        validate_url(&url)?;
        let method = self.method.unwrap_or_default();
        let timeout_ms = self.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
        let degraded_latency_ms = self
            .degraded_latency_ms
            .unwrap_or(DEFAULT_DEGRADED_LATENCY_MS);
        if !(1_000..=30_000).contains(&timeout_ms) {
            return Err(ProbeError::Invalid(
                "\"timeoutMs\" must be an integer from 1000 to 30000.",
            ));
        }
        if self
            .expect_status
            .is_some_and(|status| !(100..=599).contains(&status))
        {
            return Err(ProbeError::Invalid(
                "\"expectStatus\" must be an integer from 100 to 599.",
            ));
        }
        if let Some(text) = &self.expect_text {
            if text.is_empty() || text.encode_utf16().count() > MAX_TEXT_CHARS {
                return Err(ProbeError::Invalid(
                    "\"expectText\" must be 1-256 characters.",
                ));
            }
            if method == ProbeMethod::Head {
                return Err(ProbeError::Invalid(
                    "\"expectText\" needs the body — HEAD carries none; use GET.",
                ));
            }
        }
        if degraded_latency_ms > 30_000 {
            return Err(ProbeError::Invalid(
                "\"degradedLatencyMs\" must be an integer from 0 to 30000.",
            ));
        }
        Ok(ValidatedSpec {
            raw_url: &self.url,
            url,
            method,
            timeout_ms,
            expect_status: self.expect_status,
            expect_text: self.expect_text.as_deref(),
            degraded_latency_ms,
        })
    }
}

pub fn validate_url(url: &Url) -> Result<()> {
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err(invalid_url());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ProbeError::Invalid(
            "Probe target cannot contain URL credentials.",
        ));
    }
    Ok(())
}

fn invalid_url() -> ProbeError {
    ProbeError::Invalid("\"url\" must be an absolute http(s) URL.")
}

#[derive(Default)]
pub struct Observation {
    pub failure: Option<String>,
    pub http_status: Option<u16>,
    pub expect_text_matched: Option<bool>,
    pub latency_ms: Option<u64>,
}

pub fn verdict(observation: Observation, spec: &ValidatedSpec<'_>) -> (Status, Option<String>) {
    if let Some(failure) = observation.failure {
        return (Status::Down, Some(failure));
    }
    let Some(code) = observation.http_status else {
        return (Status::Down, Some("No response arrived.".to_owned()));
    };
    let (status, reason) = match spec.expect_status {
        Some(expected) if expected == code => (Status::Operational, None),
        Some(expected) => (
            Status::Down,
            Some(format!("\"expectStatus\" wanted {expected}, got {code}.")),
        ),
        None if (200..300).contains(&code) => (Status::Operational, None),
        None if (300..400).contains(&code) => (
            Status::Degraded,
            Some(format!("Ended on a redirect status ({code}).")),
        ),
        None => (Status::Down, Some(format!("HTTP {code}."))),
    };
    if spec.expect_text.is_some() && observation.expect_text_matched == Some(false) {
        let message = reason.map_or_else(String::new, |reason| format!(" — {reason}"));
        return (
            Status::Down,
            Some(format!(
                "\"expectText\" not found in the first {MAX_BODY_BYTES} bytes{message}."
            )),
        );
    }
    if status == Status::Operational {
        if let Some(elapsed) = observation
            .latency_ms
            .filter(|elapsed| *elapsed > u64::from(spec.degraded_latency_ms))
        {
            return (
                Status::Degraded,
                Some(format!(
                    "Responded in {elapsed}ms (degraded threshold {}ms).",
                    spec.degraded_latency_ms,
                )),
            );
        }
    }
    (status, reason)
}

pub fn is_public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !matches!(
                (a, b, c),
                (0 | 10 | 127 | 224..=255, _, _)
                    | (100, 64..=127, _)
                    | (169, 254, _)
                    | (172, 16..=31, _)
                    | (192, 0, 0 | 2)
                    | (192, 88, 99)
                    | (192, 168, _)
                    | (198, 18 | 19, _)
                    | (198, 51, 100)
                    | (203, 0, 113)
            )
        }
        IpAddr::V6(ip) => {
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return is_public_address(IpAddr::V4(mapped));
            }
            let [a, b, ..] = ip.segments();
            (a & 0xe000) == 0x2000
                && a != 0x2002
                && !(a == 0x2001 && (b <= 0x01ff || b == 0x0db8))
                && !(a == 0x3fff && (b & 0xf000) == 0)
        }
    }
}
