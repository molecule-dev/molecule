use std::{collections::BTreeMap, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use chrono::DateTime;
use molecule_api::{
    bond::Registry,
    crypto_prices::{CRYPTO_PRICES, ListCoins, MarketOrder, PriceError},
    http::HttpError,
};
use molecule_api_crypto_prices::{CoinGecko, CoinGeckoConfig};
use serde_json::json;
use tokio::{net::TcpListener, sync::mpsc};
use url::form_urlencoded;

struct Request {
    path: String,
    query: BTreeMap<String, String>,
    authenticated: bool,
}

async fn reply(
    State(observed): State<mpsc::UnboundedSender<Request>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let query: BTreeMap<_, _> = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let path = uri.path();
    let response = match (path, query.get("ids").map(String::as_str)) {
        ("/api/v3/coins/markets", _) => Json(json!([{
            "id":"rust-coin", "symbol":"rust", "name":"Rust coin", "current_price":8.5,
            "market_cap_rank":2, "price_change_percentage_24h":null,
            "last_updated":"2026-02-02T01:02:03.321Z",
        }]))
        .into_response(),
        ("/api/v3/simple/price", Some("rust-coin")) => Json(json!({
            "rust-coin":{"eur":8.5,"eur_24h_change":-1.5,"last_updated_at":1770000000}
        }))
        .into_response(),
        ("/api/v3/simple/price", Some("rust-rate")) => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "9.9")],
            "rust-ignored",
        )
            .into_response(),
        ("/api/v3/simple/price", Some("rust-rate-hex")) => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "0xA")],
        )
            .into_response(),
        ("/api/v3/simple/price", Some("rust-rate-empty")) => {
            (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "")]).into_response()
        }
        ("/api/v3/simple/price", Some("rust-denied")) => {
            (StatusCode::UNAUTHORIZED, "rust-ignored").into_response()
        }
        ("/api/v3/simple/price", _) => Json(json!({})).into_response(),
        ("/api/v3/coins/rust%2Fcoin/market_chart", _) => Json(json!({
            "prices":[[1770000000321_i64,8.5],[1770000060999_i64,9.5]]
        }))
        .into_response(),
        ("/api/v3/coins/list", _) => Json(json!([
            {"id":"rust-coin","symbol":"rust","name":"Rust coin"},
            {"id":"rust-alt","symbol":"rast","name":"Rust alt"}
        ]))
        .into_response(),
        ("/api/v3/coins/rust-coin", _) => Json(json!({
            "id":"rust-coin","last_updated":"2026-02-02T01:02:00Z",
            "market_data":{
                "current_price":{"eur":8.5},"market_cap":{"eur":1500},
                "total_volume":{"eur":9},"circulating_supply":15,"total_supply":null,
                "price_change_percentage_24h":-1.5,"last_updated":"2026-02-02T01:02:03Z"
            }
        }))
        .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    };
    observed
        .send(Request {
            path: path.to_owned(),
            query,
            authenticated: headers
                .get("x-cg-pro-api-key")
                .is_some_and(|key| key == "rust-fixture-key"),
        })
        .unwrap();
    response
}

#[tokio::test]
async fn coingecko_maps_all_operations_and_separates_pro_and_public_authentication() {
    let (tx, mut requests) = mpsc::unbounded_channel();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/api/v3", listener.local_addr().unwrap());
    let app = Router::new().route("/{*path}", get(reply)).with_state(tx);
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let config = || CoinGeckoConfig {
        base_url: Some(endpoint.clone()),
        timeout: Duration::from_secs(5),
    };
    let registry = Registry::default();
    registry.bond(
        CRYPTO_PRICES,
        Arc::new(CoinGecko::new(Some("rust-fixture-key"), config()).unwrap()),
    );
    let provider = registry.get(CRYPTO_PRICES).unwrap();
    let list = provider
        .list_coins(&ListCoins {
            vs_currency: Some("eur".to_owned()),
            limit: Some(12),
            page: Some(2),
            order: MarketOrder::MarketCapAsc,
        })
        .await
        .unwrap();
    assert_eq!(list[0].id, "rust-coin");
    assert_eq!(list[0].rank, Some(2));
    assert_eq!(list[0].price, 8.5);
    assert_eq!(list[0].change24h, None);
    let request = requests.recv().await.unwrap();
    assert!(request.authenticated);
    assert_eq!(request.path, "/api/v3/coins/markets");
    assert_eq!(
        request.query,
        query(&[
            ("vs_currency", "eur"),
            ("order", "market_cap_asc"),
            ("per_page", "12"),
            ("page", "2"),
            ("sparkline", "false"),
            ("price_change_percentage", "24h"),
        ])
    );
    let quote = provider.price("rust-coin", Some("eur")).await.unwrap();
    assert_eq!(quote.as_of.timestamp(), 1_770_000_000);
    assert_eq!(quote.change24h, Some(-1.5));
    let request = requests.recv().await.unwrap();
    assert_eq!(
        request.query,
        query(&[
            ("ids", "rust-coin"),
            ("vs_currencies", "eur"),
            ("include_24hr_change", "true"),
            ("include_last_updated_at", "true"),
        ])
    );
    let history = provider
        .historical("rust/coin", 2, Some("eur"))
        .await
        .unwrap();
    assert_eq!(history[0].ts.timestamp_millis(), 1_770_000_000_321);
    assert_eq!(history[1].price, 9.5);
    let request = requests.recv().await.unwrap();
    assert_eq!(request.path, "/api/v3/coins/rust%2Fcoin/market_chart");
    assert_eq!(
        request.query,
        query(&[("vs_currency", "eur"), ("days", "2")])
    );
    let details = provider
        .market_stats("rust-coin", Some("eur"))
        .await
        .unwrap();
    assert_eq!(details.market_cap, Some(1500.0));
    assert_eq!(details.volume24h, Some(9.0));
    assert_eq!(details.circulating_supply, Some(15.0));
    assert_eq!(details.total_supply, None);
    assert_eq!(
        details.as_of,
        DateTime::parse_from_rfc3339("2026-02-02T01:02:03Z").unwrap()
    );
    let request = requests.recv().await.unwrap();
    assert_eq!(
        request.query,
        query(&[
            ("localization", "false"),
            ("tickers", "false"),
            ("market_data", "true"),
            ("community_data", "false"),
            ("developer_data", "false"),
            ("sparkline", "false"),
        ])
    );
    registry.bond(
        CRYPTO_PRICES,
        Arc::new(CoinGecko::new(None, config()).unwrap()),
    );
    let public = registry.get(CRYPTO_PRICES).unwrap();
    assert_eq!(
        public.list_supported_symbols().await.unwrap(),
        ["rust-coin", "rust-alt"]
    );
    let request = requests.recv().await.unwrap();
    assert!(!request.authenticated);
    assert!(request.query.is_empty());
    assert_eq!(
        public.price("rust-missing", None).await,
        Err(PriceError::MissingData)
    );
    assert_eq!(
        public.price("rust-rate", None).await,
        Err(PriceError::RateLimited {
            retry_after_seconds: Some(9)
        })
    );
    for (id, seconds) in [("rust-rate-hex", Some(10)), ("rust-rate-empty", None)] {
        assert_eq!(
            public.price(id, None).await,
            Err(PriceError::RateLimited {
                retry_after_seconds: seconds,
            })
        );
    }
    assert!(matches!(
        public.price("rust-denied", None).await,
        Err(PriceError::Http(HttpError::Rejected(401)))
    ));
    server.abort();
}

fn query(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect()
}

#[test]
fn coingecko_rejects_cleartext_remote_credentials_and_embedded_url_secrets() {
    for url in [
        "http://example.test/api/v3",
        "https://rust:fixture@example.test/api/v3",
    ] {
        let result = CoinGecko::new(
            Some("rust-fixture-key"),
            CoinGeckoConfig {
                base_url: Some(url.to_owned()),
                ..CoinGeckoConfig::default()
            },
        );
        assert!(matches!(result, Err(HttpError::InvalidConfiguration)));
    }
}

#[tokio::test]
#[ignore = "calls the CoinGecko public API"]
async fn coingecko_live_reads_public_bitcoin_price() {
    let key = std::env::var("COINGECKO_API_KEY").ok();
    let registry = Registry::default();
    let provider = CoinGecko::new(key.as_deref(), CoinGeckoConfig::default()).unwrap();
    registry.bond(CRYPTO_PRICES, Arc::new(provider));
    let quote = registry
        .get(CRYPTO_PRICES)
        .unwrap()
        .price("bitcoin", None)
        .await
        .unwrap();
    assert_eq!(quote.id, "bitcoin");
    assert_eq!(quote.vs_currency, "usd");
    assert!(quote.price.is_finite() && quote.price > 0.0);
    assert!(quote.as_of.timestamp() > 0);
}

#[tokio::test]
#[ignore = "reads public CoinGecko listings, market history, and market statistics"]
async fn coingecko_live_reads_public_bitcoin_market_data() {
    let registry = Registry::default();
    registry.bond(
        CRYPTO_PRICES,
        Arc::new(CoinGecko::from_environment().unwrap()),
    );
    let provider = registry.require(CRYPTO_PRICES).unwrap();
    let listings = provider
        .list_coins(&ListCoins {
            limit: Some(2),
            ..ListCoins::default()
        })
        .await
        .unwrap();
    assert!(
        listings
            .iter()
            .any(|coin| coin.id == "bitcoin" && coin.price > 0.0)
    );
    let history = provider.historical("bitcoin", 2, None).await.unwrap();
    assert!(!history.is_empty());
    assert!(
        history
            .iter()
            .all(|point| point.price > 0.0 && point.ts.timestamp() > 0)
    );
    let stats = provider.market_stats("bitcoin", None).await.unwrap();
    assert_eq!(stats.id, "bitcoin");
    assert_eq!(stats.vs_currency, "usd");
    assert!(stats.price > 0.0 && stats.market_cap.is_some_and(|cap| cap > 0.0));
}
