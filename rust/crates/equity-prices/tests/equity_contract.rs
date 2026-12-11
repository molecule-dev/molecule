use std::{collections::BTreeMap, path::Path, sync::Arc, time::Duration};

use axum::extract::{OriginalUri, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use molecule_api::bond::Registry;
use molecule_api::equity_prices::{
    EQUITY_PRICES, EquityError, EquityPricesProvider, EquityQuote, Fundamentals, HistoricalBar,
    HistoricalRange, SymbolMatch,
};
use molecule_api::secrets::Definitions;
use molecule_api_equity_prices::{
    AlphaVantage, AlphaVantageConfig, Iex, IexConfig, POLYGON_MISSING_API_KEY,
    POLYGON_RATE_LIMITED, POLYGON_UPSTREAM_ERROR, Polygon, PolygonConfig, sanitize_polygon_url,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use url::form_urlencoded;

type Query = BTreeMap<String, String>;

fn alpha_reply(query: &Query) -> Response {
    if query
        .get("symbol")
        .is_some_and(|symbol| symbol == "RUST-LIMIT")
    {
        return Json(json!({"Information":"Thank you for using Alpha Vantage! Request limit"}))
            .into_response();
    }
    let body = match query["function"].as_str() {
        "GLOBAL_QUOTE" => {
            json!({"Global Quote":{"01. symbol":"RUST","05. price":"156.25","07. latest trading day":"2026-01-02"}})
        }
        "TIME_SERIES_INTRADAY" => {
            json!({"Time Series (60min)":{"2026-01-02 12:00:00":{"4. close":"144"},"2026-01-02 11:00:00":{"4. close":"142"},"2026-01-02 10:00:00":{"4. close":"None"}}})
        }
        "TIME_SERIES_DAILY" => {
            json!({"Time Series (Daily)":{"2026-01-02":{"4. close":"145"},"2026-01-01":{"4. close":"140"}}})
        }
        "OVERVIEW" => {
            json!({"Symbol":"RUST","MarketCapitalization":"123000000","PERatio":"None","EPS":"2","DividendYield":"0.012","Currency":"USD"})
        }
        "SYMBOL_SEARCH" => {
            json!({"bestMatches":[{"1. symbol":"RUST","2. name":"Rust fixture company","4. region":"United States","8. currency":"USD"}]})
        }
        _ => json!({"Error Message":"rust-alpha-fixture"}),
    };
    Json(body).into_response()
}

fn polygon_reply(path: &str, query: &Query) -> Response {
    if path.ends_with("RUST-LIMIT") {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "15")],
            "rust-polygon-fixture",
        )
            .into_response();
    }
    if path.ends_with("RUST-NOQUOTE") && path.contains("/last/") {
        return StatusCode::NOT_FOUND.into_response();
    }
    if path.ends_with("RUST-BADREPLY") {
        return Json(json!(["rust-polygon-fixture"])).into_response();
    }
    if path.ends_with("RUST-LIMIT-DATE") {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "Wed, 21 Oct 2015 07:28:00 GMT")],
        )
            .into_response();
    }
    if path.ends_with("RUST-LIMIT-RADIX") {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "0x10")],
        )
            .into_response();
    }
    let body = if path.contains("/last/trade/") {
        json!({"ticker":"RUST","status":"DELAYED","results":{"p":180.5,"t":1767326400123000000_i64}})
    } else if path.contains("/aggs/ticker/") {
        json!({"status":"OK","results":[{"c":141.0,"t":1767310000000_i64},{"c":140.0,"t":1767300000000_i64},{"c":null,"t":1767320000000_i64}]})
    } else if path == "/v3/reference/tickers" {
        json!({"status":"OK","results":[{"ticker":"RUST","name":"Rust fixture company","primary_exchange":"XNAS","currency_name":"usd"},{"ticker":"RUST-MISSING"}]})
    } else if path.starts_with("/v3/reference/tickers/") {
        json!({"status":"OK","results":{"ticker":"RUST","market_cap":123000000,"currency_name":"usd"}})
    } else if path == "/vX/reference/financials" {
        let diluted = match query.get("ticker").map(String::as_str) {
            Some("RUST-EPS-NULL") => json!(null),
            Some("RUST-EPS-BAD") => json!("rust-malformed"),
            _ => json!(2.0),
        };
        json!({"status":"OK","results":[{"financials":{"income_statement":{"basic_earnings_per_share":{"value":3.0},"diluted_earnings_per_share":{"value":diluted}}}}]})
    } else {
        json!({"status":"OK","results":[{"type":"exchange","acronym":"NYSE"},{"type":"TRF","mic":"FINRA"},{"type":"","mic":"XNAS"},{"acronym":"NYSE"},{"acronym":"","mic":"RUST-OMIT"}]})
    };
    Json(body).into_response()
}

fn iex_reply(path: &str) -> Response {
    if path.contains("RUST-QUOTA") {
        return (StatusCode::PAYMENT_REQUIRED, "rust-iex-fixture").into_response();
    }
    let body = if path.ends_with("/quote") {
        json!({"symbol":"RUST","latestPrice":null,"close":111.25,"latestUpdate":1767326400123_i64,"primaryExchange":"IEX"})
    } else if path.contains("/chart/") {
        json!([{"date":"2026-01-02","minute":"11:30","close":110.0},{"date":"invalid","close":110.0},{"date":"2026-01-02","minute":"11:31","close":null},{"date":"2026-01-03","close":111.25}])
    } else if path.ends_with("/company") {
        json!({"symbol":"RUST"})
    } else if path.ends_with("/stats") {
        json!({"marketcap":100000,"peRatio":14.0,"ttmEPS":1.23,"dividendYield":1.25})
    } else {
        json!([{"symbol":"RUST","securityName":"Rust Fixture","exchange":"IEX","currency":"USD"},{"symbol":"RUST-INCOMPLETE"}])
    };
    Json(body).into_response()
}

async fn reply(
    State(observed): State<mpsc::UnboundedSender<(String, Query)>>,
    OriginalUri(uri): OriginalUri,
) -> Response {
    let query: Query = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let path = uri.path();
    let reply = if path == "/query" {
        alpha_reply(&query)
    } else if path.starts_with("/stable/") {
        iex_reply(path)
    } else {
        polygon_reply(path, &query)
    };
    observed.send((path.to_owned(), query)).unwrap();
    reply
}

async fn listener() -> (
    String,
    mpsc::UnboundedReceiver<(String, Query)>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, requests) = mpsc::unbounded_channel();
    let app = Router::new().fallback(reply).with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, requests, server)
}

#[tokio::test]
async fn alpha_vantage_normalizes_quotes_fundamentals_and_historical_ranges() {
    let (base_url, mut observed, server) = listener().await;
    let provider = AlphaVantage::new(
        Some("rust-alpha-fixture"),
        AlphaVantageConfig {
            base_url: base_url.clone(),
            ..AlphaVantageConfig::default()
        },
    )
    .unwrap();
    let registry = Registry::default();
    registry.bond(EQUITY_PRICES, Arc::new(provider));
    let provider = registry.require(EQUITY_PRICES).unwrap();
    let quote = provider.quote("rust-fixture").await.unwrap();
    assert_eq!(quote.symbol, "RUST");
    assert_eq!(quote.price, 156.25);
    assert_eq!(quote.currency, "USD");
    assert_eq!(
        serde_json::to_value(quote).unwrap()["ts"],
        "2026-01-02T00:00:00.000Z"
    );
    let (_, wire) = observed.try_recv().unwrap();
    assert_eq!(wire["apikey"], "rust-alpha-fixture");
    assert_eq!(wire["function"], "GLOBAL_QUOTE");
    let intraday = provider
        .historical("RUST", HistoricalRange::OneDay)
        .await
        .unwrap();
    assert_eq!(
        intraday.iter().map(|bar| bar.close).collect::<Vec<_>>(),
        [142.0, 144.0]
    );
    let (_, wire) = observed.try_recv().unwrap();
    assert_eq!(wire["function"], "TIME_SERIES_INTRADAY");
    assert_eq!(wire["interval"], "60min");
    let daily = provider
        .historical("RUST", HistoricalRange::OneYear)
        .await
        .unwrap();
    assert_eq!(
        daily.iter().map(|bar| bar.close).collect::<Vec<_>>(),
        [140.0, 145.0]
    );
    let (_, wire) = observed.try_recv().unwrap();
    assert_eq!(wire["function"], "TIME_SERIES_DAILY");
    assert_eq!(wire["outputsize"], "full");
    let fundamentals = provider.fundamentals("RUST").await.unwrap();
    assert_eq!(fundamentals.market_cap, Some(123000000.0));
    assert_eq!(fundamentals.pe_ratio, None);
    assert_eq!(fundamentals.dividend_yield, Some(0.012));
    assert_eq!(observed.try_recv().unwrap().1["function"], "OVERVIEW");
    let matches = provider.search_symbol("rust & fixture").await.unwrap();
    assert_eq!(matches[0].exchange.as_deref(), Some("United States"));
    assert_eq!(observed.try_recv().unwrap().1["keywords"], "rust & fixture");
    assert!(
        provider
            .supported_exchanges()
            .await
            .unwrap()
            .contains(&"NASDAQ".to_owned())
    );
    let limited = provider.quote("RUST-LIMIT").await.unwrap_err();
    assert_eq!(limited.code(), Some("RATE_LIMITED"));
    observed.try_recv().unwrap();
    assert!(observed.try_recv().is_err());
    let missing = AlphaVantage::new(
        None,
        AlphaVantageConfig {
            base_url,
            ..AlphaVantageConfig::default()
        },
    )
    .unwrap();
    assert_eq!(missing.quote("RUST").await, Err(EquityError::MissingApiKey));
    server.abort();
}

#[tokio::test]
async fn polygon_maps_trade_timestamp_aggregates_fundamentals_and_exchange_discovery() {
    let (base_url, mut observed, server) = listener().await;
    let provider = Polygon::new(
        Some("rust-polygon-fixture"),
        PolygonConfig {
            base_url: base_url.clone(),
            ..PolygonConfig::default()
        },
    )
    .unwrap();
    let quote = provider.quote("RUST & MISS").await.unwrap();
    assert_eq!(quote.ts.timestamp_millis(), 1767326400123);
    assert_eq!(quote.price, 180.5);
    let (path, wire) = observed.try_recv().unwrap();
    assert_eq!(path, "/v2/last/trade/RUST%20&%20MISS");
    assert_eq!(wire["apiKey"], "rust-polygon-fixture");
    let data = provider
        .historical("RUST", HistoricalRange::FiveDays)
        .await
        .unwrap();
    assert_eq!(
        data.iter().map(|bar| bar.close).collect::<Vec<_>>(),
        [140.0, 141.0]
    );
    let (path, wire) = observed.try_recv().unwrap();
    assert!(path.starts_with("/v2/aggs/ticker/RUST/range/30/minute/"));
    assert_eq!(wire["adjusted"], "true");
    assert_eq!(wire["sort"], "asc");
    assert_eq!(wire["limit"], "5000");
    let matches = provider.search_symbol("rust").await.unwrap();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0].currency.as_deref(), Some("USD"));
    assert_eq!(observed.try_recv().unwrap().1["market"], "stocks");
    let fundamentals = provider.fundamentals("RUST").await.unwrap();
    assert_eq!(fundamentals.eps, Some(2.0));
    assert_eq!(fundamentals.pe_ratio, Some(90.25));
    for _ in 0..3 {
        observed.try_recv().unwrap();
    }
    for (symbol, eps) in [("RUST-EPS-NULL", Some(3.0)), ("RUST-EPS-BAD", None)] {
        assert_eq!(provider.fundamentals(symbol).await.unwrap().eps, eps);
        for _ in 0..3 {
            observed.try_recv().unwrap();
        }
    }
    let no_quote = provider.fundamentals("RUST-NOQUOTE").await.unwrap();
    assert_eq!(no_quote.eps, Some(2.0));
    assert_eq!(no_quote.pe_ratio, None);
    for _ in 0..3 {
        observed.try_recv().unwrap();
    }
    assert_eq!(
        provider.supported_exchanges().await.unwrap(),
        ["NYSE", "XNAS"]
    );
    assert_eq!(observed.try_recv().unwrap().1["asset_class"], "stocks");
    assert_eq!(
        provider.quote("RUST-LIMIT").await,
        Err(EquityError::RateLimited {
            retry_after_seconds: Some(15)
        })
    );
    observed.try_recv().unwrap();
    assert_eq!(
        provider.quote("RUST-LIMIT-DATE").await,
        Err(EquityError::RateLimited {
            retry_after_seconds: Some(0)
        })
    );
    assert_eq!(
        provider.quote("RUST-BADREPLY").await,
        Err(EquityError::Upstream)
    );
    let missing = Polygon::new(
        None,
        PolygonConfig {
            base_url,
            ..PolygonConfig::default()
        },
    )
    .unwrap();
    assert_eq!(missing.quote("RUST").await, Err(EquityError::MissingApiKey));
    let definitions = Definitions::default();
    Polygon::register_secrets(&definitions);
    let definition = definitions.get("POLYGON_API_KEY").unwrap();
    assert!(definition.required);
    assert_eq!(
        definition.help_url.as_deref(),
        Some("https://polygon.io/dashboard/api-keys")
    );
    assert_eq!(
        sanitize_polygon_url(
            "https://polygon.example/quote?tag=unchanged&APIKEY=rust-first&api%4Bey=rust-second#section"
        ),
        "https://polygon.example/quote?tag=unchanged&apiKey=REDACTED&apiKey=REDACTED#section"
    );
    server.abort();
}

#[tokio::test]
async fn retired_iex_contract_uses_fixture_for_chart_fundamentals_search_and_quota() {
    let (base, mut observed, server) = listener().await;
    let provider = Iex::new(
        Some("rust-iex-fixture"),
        IexConfig {
            base_url: format!("{base}/stable"),
            ..IexConfig::default()
        },
    )
    .unwrap();
    let quote = provider.quote("RUST").await.unwrap();
    assert_eq!(
        (
            quote.price,
            quote.currency.as_str(),
            quote.exchange.as_deref()
        ),
        (111.25, "USD", Some("IEX"))
    );
    let (path, wire) = observed.try_recv().unwrap();
    assert_eq!(path, "/stable/stock/RUST/quote");
    assert_eq!(wire["token"], "rust-iex-fixture");
    let bars = provider
        .historical("RUST", HistoricalRange::OneDay)
        .await
        .unwrap();
    assert_eq!(bars.len(), 2);
    assert_eq!(bars[0].ts.to_rfc3339(), "2026-01-02T11:30:00+00:00");
    assert_eq!(
        observed.try_recv().unwrap().0,
        "/stable/stock/RUST/chart/1d"
    );
    let fundamentals = provider.fundamentals("RUST").await.unwrap();
    assert_eq!(fundamentals.eps, Some(1.23));
    assert_eq!(fundamentals.dividend_yield, Some(0.0125));
    for _ in 0..2 {
        observed.try_recv().unwrap();
    }
    assert_eq!(
        provider.search_symbol("Rust fixture").await.unwrap().len(),
        1
    );
    assert_eq!(
        observed.try_recv().unwrap().0,
        "/stable/search/Rust%20fixture"
    );
    assert!(
        provider
            .supported_exchanges()
            .await
            .unwrap()
            .contains(&"IEX".to_owned())
    );
    let error = provider.quote("RUST-QUOTA").await.unwrap_err();
    assert_eq!(error.code(), Some("RATE_LIMITED"));
    assert!(!format!("{error:?}").contains("rust-iex-fixture"));
    server.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published Polygon provider"]
async fn polygon_matches_published_market_data_and_rate_limit_hints() {
    let (base_url, mut observed, server) = listener().await;
    let provider = Polygon::new(
        Some("rust-polygon-fixture"),
        PolygonConfig {
            base_url: base_url.clone(),
            ..PolygonConfig::default()
        },
    )
    .unwrap();
    let quote = provider.quote("RUST").await.unwrap();
    let historical = provider
        .historical("RUST", HistoricalRange::OneMonth)
        .await
        .unwrap();
    let matches = provider.search_symbol("Rust fixture").await.unwrap();
    let fundamentals = provider.fundamentals("RUST-NOQUOTE").await.unwrap();
    let exchanges = provider.supported_exchanges().await.unwrap();
    let mut limits = Vec::new();
    for symbol in ["RUST-LIMIT", "RUST-LIMIT-DATE", "RUST-LIMIT-RADIX"] {
        let error = provider.quote(symbol).await.unwrap_err();
        let EquityError::RateLimited {
            retry_after_seconds,
        } = error
        else {
            panic!("expected a normalized Polygon rate limit");
        };
        assert!(!error.to_string().contains("rust-polygon-fixture"));
        limits.push(json!([error.code(), retry_after_seconds]));
    }
    assert_eq!(
        limits,
        [
            json!(["RATE_LIMITED", 15]),
            json!(["RATE_LIMITED", 0]),
            json!(["RATE_LIMITED", 16]),
        ]
    );
    let mut native = std::iter::from_fn(|| observed.try_recv().ok()).collect::<Vec<_>>();
    native.sort();
    assert_eq!(native.len(), 10);

    let module = std::env::var_os("MOLECULE_TEST_POLYGON_JS_MODULE").unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/polygon-reference.mjs");
    let mut command = tokio::process::Command::new("node");
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(module)
        .arg(base_url)
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(30), command.output())
        .await
        .expect("published Polygon probe timed out")
        .unwrap();
    assert!(output.status.success(), "published Polygon probe failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        quote,
        serde_json::from_value::<EquityQuote>(reference["quote"].clone()).unwrap()
    );
    assert_eq!(
        historical,
        serde_json::from_value::<Vec<HistoricalBar>>(reference["historical"].clone()).unwrap()
    );
    assert_eq!(
        matches,
        serde_json::from_value::<Vec<SymbolMatch>>(reference["matches"].clone()).unwrap()
    );
    assert_eq!(
        fundamentals,
        serde_json::from_value::<Fundamentals>(reference["fundamentals"].clone()).unwrap()
    );
    assert_eq!(
        exchanges,
        serde_json::from_value::<Vec<String>>(reference["exchanges"].clone()).unwrap()
    );
    assert_eq!(json!(limits), reference["limits"]);
    let mut published = std::iter::from_fn(|| observed.try_recv().ok()).collect::<Vec<_>>();
    published.sort();
    assert_eq!(native, published);
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Alpha Vantage credentials and reads a public stock quote"]
async fn alpha_vantage_live_reads_public_equity_quote() {
    let provider =
        AlphaVantage::from_environment().expect("Alpha Vantage configuration unavailable");
    let quote = provider
        .quote("IBM")
        .await
        .unwrap_or_else(|error| panic!("Alpha Vantage quote failed: {error}"));
    assert_eq!(quote.symbol, "IBM");
    assert!(quote.price > 0.0 && quote.price.is_finite());
}

#[tokio::test]
#[ignore = "requires Polygon last-trade entitlement for a public equity"]
async fn polygon_live_reads_equity_last_trade() {
    let provider = Polygon::from_environment().expect("Polygon configuration unavailable");
    let quote = provider
        .quote("IBM")
        .await
        .unwrap_or_else(|error| panic!("Polygon last trade failed: {error}"));
    assert_eq!(quote.symbol, "IBM");
    assert!(quote.price > 0.0 && quote.price.is_finite());
}

#[tokio::test]
#[ignore = "requires configured Polygon credentials for equity aggregates and exchange metadata"]
async fn polygon_live_reads_equity_aggregates_and_lists_exchanges() {
    let provider = Polygon::from_environment().expect("Polygon configuration unavailable");
    let bars = provider
        .historical("IBM", HistoricalRange::OneMonth)
        .await
        .unwrap_or_else(|error| panic!("Polygon aggregates failed: {error}"));
    assert!(!bars.is_empty() && bars.iter().all(|bar| bar.close > 0.0));
    let venues = provider
        .supported_exchanges()
        .await
        .unwrap_or_else(|error| panic!("Polygon exchanges failed: {error}"));
    assert!(!venues.is_empty());
}

#[tokio::test]
#[ignore = "requires configured Polygon credentials for public equity symbol search"]
async fn polygon_live_searches_public_equity_symbols() {
    let provider = Polygon::from_environment().expect("Polygon configuration unavailable");
    let matches = provider
        .search_symbol("IBM")
        .await
        .unwrap_or_else(|error| panic!("Polygon ticker search failed: {error}"));
    assert!(
        matches
            .iter()
            .any(|entry| entry.symbol == "IBM" && !entry.name.is_empty())
    );
}

#[tokio::test]
#[ignore = "requires Polygon financial reference entitlement for a public equity"]
async fn polygon_live_reads_public_equity_fundamentals() {
    let provider = Polygon::from_environment().expect("Polygon configuration unavailable");
    let fundamentals = provider
        .fundamentals("IBM")
        .await
        .unwrap_or_else(|error| panic!("Polygon fundamentals failed: {error}"));
    assert_eq!(fundamentals.symbol, "IBM");
    assert!(fundamentals.market_cap.is_some_and(|value| value > 0.0));
    assert!(fundamentals.eps.is_some_and(f64::is_finite));
}

#[tokio::test]
async fn polygon_enforces_range_caps_error_codes_and_key_redaction() {
    assert_eq!(POLYGON_RATE_LIMITED, "RATE_LIMITED");
    assert_eq!(POLYGON_MISSING_API_KEY, "MISSING_API_KEY");
    assert_eq!(POLYGON_UPSTREAM_ERROR, "UPSTREAM_ERROR");

    let (observed_tx, mut observed_rx) = mpsc::unbounded_channel::<String>();
    let app = Router::new()
        .fallback(
            |State(tx): State<mpsc::UnboundedSender<String>>, OriginalUri(uri): OriginalUri| async move {
                let path = uri.path().to_owned();
                tx.send(path.clone()).unwrap();
                if path.ends_with("/RUST-ERR-STATUS") {
                    return Json(json!({"status": "ERROR", "error": "unauthorized"})).into_response();
                }
                if path.ends_with("/RUST-HTTP-500") {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                if path.ends_with("/RUST-NO-PRICE") {
                    return Json(json!({"status": "OK", "results": {"t": 1767326400000000000_i64}}))
                        .into_response();
                }
                if path.ends_with("/RUST-ZERO-EPS") && path.contains("/last/trade/") {
                    return Json(json!({"status": "OK", "ticker": "RUST-ZERO-EPS", "results": {"p": 50.0, "t": 1767326400000000000_i64}})).into_response();
                }
                if path == "/vX/reference/financials" {
                    return Json(json!({"status": "OK", "results": [{"financials": {"income_statement": {"diluted_earnings_per_share": {"value": 0.0}}}}]})).into_response();
                }
                if path.starts_with("/v3/reference/tickers/") {
                    return Json(json!({"status": "OK", "results": {"ticker": "RUST-ZERO-EPS", "market_cap": 1000}})).into_response();
                }
                if path.ends_with("/RUST-LIMIT-NONE") {
                    return StatusCode::TOO_MANY_REQUESTS.into_response();
                }
                if path.ends_with("/RUST-LIMIT-FLOAT") {
                    return (
                        StatusCode::TOO_MANY_REQUESTS,
                        [(header::RETRY_AFTER, "2.2")],
                    )
                        .into_response();
                }
                if path.contains("/aggs/ticker/MANY/") {
                    let bars: Vec<Value> = (0..30)
                        .map(|i| json!({"c": 100.0 + f64::from(i), "t": 1767300000000_i64 + i64::from(i) * 86_400_000}))
                        .collect();
                    return Json(json!({"status": "OK", "results": bars})).into_response();
                }
                Json(json!({"status": "OK", "results": []})).into_response()
            },
        )
        .with_state(observed_tx);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let secret_key = "polygon-fixture-secret-val";
    let provider = Polygon::new(
        Some(secret_key),
        PolygonConfig {
            base_url,
            ..PolygonConfig::default()
        },
    )
    .unwrap();

    // All 8 HistoricalRange values produce exact Polygon aggregate windows.
    for (range, expected_segment) in [
        (HistoricalRange::OneDay, "/range/5/minute/"),
        (HistoricalRange::FiveDays, "/range/30/minute/"),
        (HistoricalRange::OneMonth, "/range/1/day/"),
        (HistoricalRange::ThreeMonths, "/range/1/day/"),
        (HistoricalRange::SixMonths, "/range/1/day/"),
        (HistoricalRange::OneYear, "/range/1/day/"),
        (HistoricalRange::FiveYears, "/range/1/week/"),
        (HistoricalRange::Max, "/range/1/month/"),
    ] {
        provider.historical("AAPL", range).await.unwrap();
        let path = observed_rx.try_recv().unwrap();
        assert!(
            path.contains(expected_segment),
            "expected {expected_segment} in {path}"
        );
    }

    // OneMonth slices to the trailing 22 bars.
    let sliced = provider
        .historical("MANY", HistoricalRange::OneMonth)
        .await
        .unwrap();
    assert_eq!(sliced.len(), 22);
    assert_eq!(sliced[0].close, 108.0);
    assert_eq!(sliced[21].close, 129.0);
    observed_rx.try_recv().unwrap();

    // Zero EPS does not divide by zero (pe_ratio is None).
    let zero_eps = provider.fundamentals("RUST-ZERO-EPS").await.unwrap();
    assert_eq!(zero_eps.eps, Some(0.0));
    assert_eq!(zero_eps.pe_ratio, None);
    for _ in 0..3 {
        observed_rx.try_recv().unwrap();
    }

    // Error codes & key redaction across status ERROR, HTTP 500, missing price, and 429 variants.
    for sym in ["RUST-ERR-STATUS", "RUST-HTTP-500", "RUST-NO-PRICE"] {
        let err = provider.quote(sym).await.unwrap_err();
        assert_eq!(err.code(), Some(POLYGON_UPSTREAM_ERROR));
        assert!(!format!("{err:?} {err}").contains(secret_key));
        observed_rx.try_recv().unwrap();
    }
    let no_retry = provider.quote("RUST-LIMIT-NONE").await.unwrap_err();
    assert_eq!(
        no_retry,
        EquityError::RateLimited {
            retry_after_seconds: None
        }
    );
    assert_eq!(no_retry.code(), Some(POLYGON_RATE_LIMITED));
    observed_rx.try_recv().unwrap();

    let float_retry = provider.quote("RUST-LIMIT-FLOAT").await.unwrap_err();
    assert_eq!(
        float_retry,
        EquityError::RateLimited {
            retry_after_seconds: Some(3)
        }
    );
    observed_rx.try_recv().unwrap();

    server.abort();
}
