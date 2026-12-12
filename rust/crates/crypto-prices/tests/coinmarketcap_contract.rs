use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use chrono::DateTime;
use molecule_api::bond::Registry;
use molecule_api::crypto_prices::{
    CRYPTO_PRICES, CryptoPricesProvider, ListCoins, MarketOrder, PriceError,
};
use molecule_api::http::HttpError;
use molecule_api_crypto_prices::{CoinMarketCap, CoinMarketCapConfig};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use url::form_urlencoded;

type Query = BTreeMap<String, String>;

fn row(id: u64) -> Value {
    json!({"id":id,"symbol":"BTC","name":"Bitcoin","cmc_rank":1,"last_updated":"2026-01-03T00:00:00Z","circulating_supply":19.0,"total_supply":21.0,"quote":{"USD":{"price":90000.0,"percent_change_24h":1.25,"volume_24h":300.0,"market_cap":1500.0,"last_updated":"2026-01-03T01:02:00Z"},"eur":{"price":82000.0,"percent_change_24h":null}}})
}

async fn reply(
    State(observed): State<mpsc::UnboundedSender<(String, HeaderMap, Query)>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let query: Query = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let path = uri.path();
    let response = match path {
        "/v1/cryptocurrency/listings/latest" if query["limit"] == "5000" => {
            let rows = if query["start"] == "1" {
                (1..=5000)
                    .map(|id| json!({"id":id,"symbol":"RUST","name":"Rust market fixture"}))
                    .collect::<Vec<_>>()
            } else {
                vec![row(5001)]
            };
            Json(json!({"data":rows})).into_response()
        }
        "/v1/cryptocurrency/listings/latest" => Json(json!({"data":[row(1)]})).into_response(),
        "/v1/cryptocurrency/quotes/latest"
            if query
                .get("symbol")
                .is_some_and(|symbol| symbol == "RUST-LIMIT") =>
        {
            (
                StatusCode::TOO_MANY_REQUESTS,
                [(header::RETRY_AFTER, "9.9")],
                "rust-cmc-fixture",
            )
                .into_response()
        }
        "/v1/cryptocurrency/quotes/latest" if query.contains_key("id") => {
            Json(json!({"data":{"1":row(1)}})).into_response()
        }
        "/v1/cryptocurrency/quotes/latest"
            if query
                .get("symbol")
                .is_some_and(|symbol| symbol.eq_ignore_ascii_case("btc")) =>
        {
            Json(json!({"data":{"BTC":[row(1),row(2)]}})).into_response()
        }
        "/v1/cryptocurrency/quotes/historical" if query.get("id").is_some_and(|id| id == "1") => {
            Json(json!({"data":{"1":{"quotes":[
                {"timestamp":"2026-01-03T12:00:00Z","quote":{"USD":{"price":90500}}},
                {"timestamp":"2026-01-01T12:00:00Z","quote":{"USD":{"price":85000}}},
                {"timestamp":"2026-01-02T12:00:00Z","quote":{"EUR":{"price":79000}}}
            ]}}}))
            .into_response()
        }
        "/v1/cryptocurrency/quotes/historical"
            if query.get("symbol").is_some_and(|symbol| symbol == "BTC") =>
        {
            Json(json!({"data":{"id":1,"symbol":"BTC","quotes":[
                {"timestamp":"2026-01-03T12:00:00Z","quote":{"USD":{"price":90500}}}
            ]}}))
            .into_response()
        }
        _ => Json(json!({"data":{}})).into_response(),
    };
    observed.send((path.to_owned(), headers, query)).unwrap();
    response
}

async fn fixture() -> (
    Arc<CoinMarketCap>,
    mpsc::UnboundedReceiver<(String, HeaderMap, Query)>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v1/cryptocurrency/listings/latest", get(reply))
        .route("/v1/cryptocurrency/quotes/latest", get(reply))
        .route("/v1/cryptocurrency/quotes/historical", get(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = CoinMarketCap::new(
        Some("rust-cmc-fixture"),
        CoinMarketCapConfig {
            base_url,
            ..CoinMarketCapConfig::default()
        },
    )
    .unwrap();
    (Arc::new(provider), requests, server)
}

#[tokio::test]
async fn coinmarketcap_normalizes_listings_numeric_ids_symbol_arrays_prices_and_statistics() {
    let (provider, mut observed, server) = fixture().await;
    let registry = Registry::default();
    registry.bond(CRYPTO_PRICES, provider);
    let provider = registry.require(CRYPTO_PRICES).unwrap();
    let rows = provider
        .list_coins(&ListCoins {
            vs_currency: Some("eur".to_owned()),
            limit: Some(2),
            page: Some(3),
            order: MarketOrder::MarketCapAsc,
        })
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "1");
    assert_eq!(rows[0].rank, Some(1));
    assert_eq!(rows[0].price, 82000.0);
    assert_eq!(rows[0].vs_currency, "eur");
    let (path, headers, query) = observed.try_recv().unwrap();
    assert_eq!(path, "/v1/cryptocurrency/listings/latest");
    assert_eq!(headers["x-cmc_pro_api_key"], "rust-cmc-fixture");
    assert_eq!(query["start"], "5");
    assert_eq!(query["limit"], "2");
    assert_eq!(query["convert"], "EUR");
    assert_eq!(query["sort"], "market_cap");
    assert_eq!(query["sort_dir"], "asc");

    let price = provider.price(&rows[0].id, None).await.unwrap();
    assert_eq!(price.price, 90000.0);
    assert_eq!(price.id, "1");
    assert_eq!(price.change24h, Some(1.25));
    assert_eq!(
        serde_json::to_value(price).unwrap()["asOf"],
        "2026-01-03T01:02:00.000Z"
    );
    let (_, _, query) = observed.try_recv().unwrap();
    assert_eq!(query["id"], "1");
    assert!(!query.contains_key("symbol"));

    let stats = provider.market_stats("btc", None).await.unwrap();
    assert_eq!(
        (stats.price, stats.market_cap, stats.volume24h),
        (90000.0, Some(1500.0), Some(300.0))
    );
    assert_eq!(
        (stats.circulating_supply, stats.total_supply),
        (Some(19.0), Some(21.0))
    );
    let (_, _, query) = observed.try_recv().unwrap();
    assert_eq!(query["symbol"], "btc");
    assert_eq!(query["convert"], "USD");

    let historical = provider.historical("1", 7, None).await.unwrap();
    assert_eq!(historical.len(), 2);
    assert_eq!(historical[0].price, 85000.0);
    assert_eq!(historical[1].price, 90500.0);
    assert!(historical[0].ts < historical[1].ts);
    let (path, _, query) = observed.try_recv().unwrap();
    assert!(path.ends_with("/historical"));
    let start = DateTime::parse_from_rfc3339(&query["time_start"]).unwrap();
    let end = DateTime::parse_from_rfc3339(&query["time_end"]).unwrap();
    assert_eq!(end.signed_duration_since(start).num_days(), 7);
    assert_eq!(
        provider.historical("BTC", 7, None).await.unwrap(),
        historical[1..]
    );
    assert_eq!(
        provider.price("RUST-MISSING", None).await,
        Err(PriceError::MissingData)
    );
    server.abort();
}

#[tokio::test]
async fn coinmarketcap_paginates_provider_ids_and_preserves_rate_limit_interval() {
    let (provider, mut observed, server) = fixture().await;
    let ids = provider.list_supported_symbols().await.unwrap();
    assert_eq!(ids.len(), 5001);
    assert_eq!(ids[0], "1");
    assert_eq!(ids[5000], "5001");
    let (_, _, query) = observed.try_recv().unwrap();
    assert_eq!(query["start"], "1");
    let (_, _, query) = observed.try_recv().unwrap();
    assert_eq!(query["start"], "5001");
    let refusal = provider.price("RUST-LIMIT", None).await.unwrap_err();
    assert_eq!(
        refusal,
        PriceError::RateLimited {
            retry_after_seconds: Some(9)
        }
    );
    assert!(!format!("{refusal:?}").contains("rust-cmc-fixture"));
    assert_eq!(
        provider.historical("1", 0, None).await,
        Err(PriceError::Http(HttpError::InvalidRequest))
    );
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured CoinMarketCap credentials and reads one public market listing and quote"]
async fn coinmarketcap_live_list_and_price_return_public_market_data() {
    let provider =
        CoinMarketCap::from_environment().expect("CoinMarketCap configuration unavailable");
    let markets = provider
        .list_coins(&ListCoins {
            limit: Some(1),
            ..ListCoins::default()
        })
        .await
        .unwrap_or_else(|error| panic!("CoinMarketCap listing failed: {error}"));
    assert_eq!(markets.len(), 1);
    assert!(markets[0].price > 0.0 && !markets[0].id.is_empty());
    let price = provider
        .price("1", None)
        .await
        .unwrap_or_else(|error| panic!("CoinMarketCap quote failed: {error}"));
    assert_eq!(price.id, "1");
    assert!(price.price > 0.0);
}

#[tokio::test]
#[ignore = "requires CoinMarketCap historical API entitlement for a public coin"]
async fn coinmarketcap_live_history_returns_public_price_points() {
    let provider =
        CoinMarketCap::from_environment().expect("CoinMarketCap configuration unavailable");
    let prices = provider
        .historical("1", 3, None)
        .await
        .unwrap_or_else(|error| panic!("CoinMarketCap history failed: {error}"));
    assert!(!prices.is_empty());
    assert!(prices.iter().all(|point| point.price > 0.0));
}
