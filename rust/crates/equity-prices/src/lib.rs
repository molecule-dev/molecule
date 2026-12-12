//! Equity market data provider bonds.

mod alpha_vantage;
mod iex;
mod polygon;

use std::time::Duration;

use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use http::{Method, StatusCode, header};
use molecule_api::equity_prices::EquityError;
use molecule_api::http::HttpError;
use molecule_api::middleware::validation::{coerce_numeric_text, trim_coercion_whitespace};
use molecule_api::secrets::SecretValue;
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde_json::Value;
use url::Url;

pub use alpha_vantage::{AlphaVantage, AlphaVantageConfig};
pub use iex::{Iex, IexConfig};
pub use polygon::{
    POLYGON_MISSING_API_KEY, POLYGON_RATE_LIMITED, POLYGON_UPSTREAM_ERROR, Polygon, PolygonConfig,
    sanitize_polygon_url,
};

struct EquityClient {
    client: ServiceClient,
    key: Option<SecretValue>,
    param: &'static str,
}

impl EquityClient {
    fn new(
        base: &str,
        timeout: Duration,
        key: Option<&str>,
        param: &'static str,
    ) -> Result<Self, HttpError> {
        let url = Url::parse(base).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&url) {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self {
            client: ServiceClient::new(url.as_str(), None, timeout)?,
            key: key.filter(|value| !value.is_empty()).map(SecretValue::new),
            param,
        })
    }

    async fn get(&self, segments: &[&str], query: &[(&str, &str)]) -> Result<Value, EquityError> {
        let key = self.key.as_ref().ok_or(EquityError::MissingApiKey)?;
        let request = self
            .client
            .request(Method::GET, segments)?
            .header(header::ACCEPT, "application/json")
            .query(query)
            .query(&[(self.param, key.expose())]);
        let response = send(request).await?;
        if response.status() == StatusCode::TOO_MANY_REQUESTS {
            let wait = response
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|header| header.to_str().ok())
                .and_then(retry_after);
            return Err(EquityError::RateLimited {
                retry_after_seconds: wait,
            });
        }
        Ok(json(accepted(response)?).await?)
    }
}

fn retry_after(value: &str) -> Option<u64> {
    let value = trim_coercion_whitespace(value);
    if value.is_empty() {
        return None;
    }
    let seconds = coerce_numeric_text(value);
    if seconds.is_finite() && seconds >= 0.0 {
        return Some(seconds.ceil() as u64);
    }
    let end = DateTime::parse_from_rfc2822(value)
        .ok()?
        .with_timezone(&Utc);
    let millis =
        u64::try_from(end.signed_duration_since(Utc::now()).num_milliseconds()).unwrap_or_default();
    Some(millis.div_ceil(1000))
}

fn utc_date(value: &str) -> Option<DateTime<Utc>> {
    if let Ok(value) = NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S") {
        return Some(value.and_utc());
    }
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .ok()?
        .and_hms_opt(0, 0, 0)
        .map(|date| date.and_utc())
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.is_empty())
}
