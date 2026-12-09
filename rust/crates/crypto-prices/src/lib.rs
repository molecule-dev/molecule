//! Cryptocurrency price adapters.

mod coingecko;
mod coinmarketcap;

use chrono::{DateTime, Utc};
use http::{HeaderValue, Method, StatusCode, header};
use molecule_api::{
    crypto_prices::PriceError,
    middleware::validation::{coerce_numeric_text, trim_coercion_whitespace},
};
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::de::DeserializeOwned;

pub use coingecko::{CoinGecko, CoinGeckoConfig};
pub use coinmarketcap::{CoinMarketCap, CoinMarketCapConfig};

async fn get<T: DeserializeOwned>(
    client: &ServiceClient,
    path: &[&str],
    query: &[(&str, String)],
) -> Result<T, PriceError> {
    get_with_user_agent(client, path, query, None).await
}

async fn get_with_user_agent<T: DeserializeOwned>(
    client: &ServiceClient,
    path: &[&str],
    query: &[(&str, String)],
    user_agent: Option<&'static str>,
) -> Result<T, PriceError> {
    let request = client
        .request(Method::GET, path)?
        .header(header::ACCEPT, "application/json")
        .query(query);
    let request = if let Some(user_agent) = user_agent {
        request.header(header::USER_AGENT, user_agent)
    } else {
        request
    };
    let response = send(request).await?;
    if response.status() == StatusCode::TOO_MANY_REQUESTS {
        return Err(PriceError::RateLimited {
            retry_after_seconds: retry_after(response.headers().get(header::RETRY_AFTER)),
        });
    }
    Ok(json(accepted(response)?).await?)
}

fn retry_after(value: Option<&HeaderValue>) -> Option<u64> {
    let value = trim_coercion_whitespace(value?.to_str().ok()?);
    if value.is_empty() {
        return None;
    }
    let seconds = coerce_numeric_text(value);
    if seconds.is_finite() && seconds >= 0.0 {
        return Some(seconds.floor() as u64);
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
