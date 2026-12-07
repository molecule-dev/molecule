//! Cryptocurrency price adapters.

mod coinmarketcap;

use chrono::{DateTime, Utc};
use http::{HeaderValue, Method, StatusCode, header};
use molecule_api::crypto_prices::PriceError;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::de::DeserializeOwned;

pub use coinmarketcap::{CoinMarketCap, CoinMarketCapConfig};

async fn get<T: DeserializeOwned>(
    client: &ServiceClient,
    path: &[&str],
    query: &[(&str, String)],
) -> Result<T, PriceError> {
    let request = client
        .request(Method::GET, path)?
        .header(header::ACCEPT, "application/json")
        .query(query);
    let response = send(request).await?;
    if response.status() == StatusCode::TOO_MANY_REQUESTS {
        return Err(PriceError::RateLimited {
            retry_after_seconds: retry_after(response.headers().get(header::RETRY_AFTER)),
        });
    }
    Ok(json(accepted(response)?).await?)
}

fn retry_after(value: Option<&HeaderValue>) -> Option<u64> {
    let value = value?.to_str().ok()?.trim();
    if let Ok(seconds) = value.parse::<f64>() {
        return (seconds.is_finite() && seconds >= 0.0).then(|| seconds.ceil() as u64);
    }
    let end = DateTime::parse_from_rfc2822(value)
        .ok()?
        .with_timezone(&Utc);
    let duration = end.signed_duration_since(Utc::now());
    Some(
        u64::try_from(duration.num_milliseconds())
            .unwrap_or_default()
            .div_ceil(1000),
    )
}
