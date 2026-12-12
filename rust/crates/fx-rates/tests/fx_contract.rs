use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, Uri, header},
    response::IntoResponse,
    routing::get,
};
use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::{
    bond::Registry,
    cache::CACHE,
    fx_rates::{self, FxError, FxRatesClient, FxRatesProvider, Options},
    http::HttpError,
    secrets::Definitions,
};
use molecule_api_cache::Memory;
use molecule_api_fx_rates_providers::{
    Ecb, EcbConfig, OpenExchange, OpenExchangeConfig, parse_ecb_xml,
    register_openexchange_definitions,
};
use serde_json::json;
use tokio::{net::TcpListener, task::JoinHandle};

const FIXTURE_KEY: &str = "rust-fixture+special#app identifier";
const DAILY: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <Cube><Cube time="2026-12-07"><Cube currency="GBP" rate="0.8"/><Cube currency="USD" rate="1.2"/></Cube></Cube>
</gesmes:Envelope>"#;
const HISTORY: &str = r#"<Envelope><Cube>
  <Cube time="2026-12-03"><Cube currency="USD" rate="1.2"/></Cube>
  <Cube time="2026-12-07"><Cube currency="USD" rate="1.3"/></Cube>
  <Cube time="2026-12-04"><Cube currency="USD" rate="1.4"/></Cube>
</Cube></Envelope>"#;

fn at(date: &str) -> DateTime<Utc> {
    format!("{date}T00:00:00Z").parse().expect("fixture date")
}

struct Server {
    endpoint: String,
    task: JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn server(router: Router) -> Server {
    let socket = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("fixture listen");
    let endpoint = format!("http://{}/api", socket.local_addr().expect("fixture port"));
    let task = tokio::spawn(async move {
        axum::serve(socket, router).await.expect("fixture HTTP");
    });
    Server { endpoint, task }
}

#[tokio::test]
async fn openexchange_http_dates_cross_rates_cache_and_rounding() {
    let hits = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .fallback(get(openexchange_fixture))
        .with_state(hits.clone());
    let fixture = server(router).await;
    let shared = Arc::new(Memory::default());
    let make = || {
        OpenExchange::new(OpenExchangeConfig {
            endpoint: fixture.endpoint.clone(),
            app_id: Some(FIXTURE_KEY.to_owned()),
            shared_cache: Some(shared.clone()),
            ..OpenExchangeConfig::default()
        })
        .expect("OpenExchange client")
    };
    let registry = Registry::default();
    assert!(fx_rates::require(&registry).is_err());
    registry.bond(CACHE, shared.clone());
    let provider = OpenExchange::application_provider(
        &registry,
        OpenExchangeConfig {
            endpoint: fixture.endpoint.clone(),
            app_id: Some(FIXTURE_KEY.to_owned()),
            ..OpenExchangeConfig::default()
        },
    )
    .expect("bonded FX provider");
    assert!(Arc::ptr_eq(
        &provider,
        &fx_rates::require(&registry).unwrap()
    ));
    let defaults = Options::default();
    let snapshot = provider
        .daily_rates(defaults)
        .await
        .expect("latest FX rates");
    assert_eq!(snapshot.pivot, "USD");
    assert_eq!(snapshot.rates["USD"], 1.0);
    assert_eq!(provider.rate("EUR", "JPY", defaults).await, Ok(200.0));
    assert_eq!(provider.convert(-3, "USD", "GBP", defaults).await, Ok(-1));
    assert_eq!(provider.convert(3, "USD", "GBP", defaults).await, Ok(2));
    assert_eq!(
        provider.convert(i64::MAX, "USD", "JPY", defaults).await,
        Err(FxError::AmountOutOfRange)
    );
    assert_eq!(
        provider.rate("ZZZ", "EUR", defaults).await,
        Err(FxError::MissingSourceCurrency)
    );
    assert_eq!(
        provider
            .daily_rates(Options {
                as_of: Some(snapshot.as_of)
            })
            .await
            .expect("latest date alias"),
        snapshot
    );
    assert_eq!(
        make()
            .daily_rates(defaults)
            .await
            .expect("shared cache hit"),
        snapshot
    );
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    let historical = provider
        .daily_rates(Options {
            as_of: Some(at("2026-12-02")),
        })
        .await
        .expect("historic snapshot");
    assert_eq!(historical.as_of, at("2026-12-02"));
    assert_eq!(historical.rates["EUR"], 0.7);
    assert_eq!(
        provider
            .supported_currencies()
            .await
            .expect("currency codes"),
        ["EUR", "GBP", "JPY", "USD"]
    );
    assert_eq!(
        provider
            .supported_currencies()
            .await
            .expect("cached currencies")
            .len(),
        4
    );
    assert_eq!(hits.load(Ordering::SeqCst), 3);
}

async fn openexchange_fixture(
    State(hits): State<Arc<AtomicUsize>>,
    uri: Uri,
    Query(args): Query<BTreeMap<String, String>>,
) -> impl IntoResponse {
    hits.fetch_add(1, Ordering::SeqCst);
    if args.get("app_id").map(String::as_str) != Some(FIXTURE_KEY) {
        return (StatusCode::UNAUTHORIZED, Json(json!({}))).into_response();
    }
    if uri.path() == "/api/currencies.json" {
        assert!(!args.contains_key("base"));
        return Json(json!({"JPY":"Yen", "USD":"Dollar", "GBP":"Pound", "EUR":"Euro"}))
            .into_response();
    }
    assert_eq!(args.get("base").map(String::as_str), Some("USD"));
    let (date, eur) = match uri.path() {
        "/api/latest.json" => ("2026-12-07", 0.75),
        "/api/historical/2026-12-02.json" => ("2026-12-02", 0.7),
        _ => return (StatusCode::NOT_FOUND, Json(json!({}))).into_response(),
    };
    let timestamp = if uri.path().starts_with("/api/historical/") {
        json!(at(date).timestamp().to_string())
    } else {
        json!(at(date).timestamp())
    };
    Json(json!({"timestamp":timestamp, "base":"USD", "rates":{"EUR":eur,"GBP":0.5,"JPY":150.0}}))
        .into_response()
}

#[tokio::test]
async fn ecb_http_defaults_and_weekend_history() {
    let history_hits = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route("/api/eurofxref-daily.xml", get(|| async { DAILY }))
        .route(
            "/api/eurofxref-hist-90d.xml",
            get({
                let history_hits = history_hits.clone();
                move || async move {
                    history_hits.fetch_add(1, Ordering::SeqCst);
                    HISTORY
                }
            }),
        );
    let fixture = server(router).await;
    let provider = Ecb::new(EcbConfig {
        endpoint: fixture.endpoint.clone(),
        ..EcbConfig::default()
    })
    .expect("ECB client");
    let latest = provider
        .daily_rates(Options::default())
        .await
        .expect("ECB latest");
    assert_eq!(latest.as_of, at("2026-12-07"));
    assert_eq!(latest.rates["EUR"], 1.0);
    assert!(
        (provider
            .rate("USD", "GBP", Options::default())
            .await
            .expect("cross-rate")
            - 2.0 / 3.0)
            .abs()
            < 1e-12
    );
    let weekend = Options {
        as_of: Some(at("2026-12-06")),
    };
    let selected = provider
        .daily_rates(weekend)
        .await
        .expect("previous business day");
    assert_eq!(selected.as_of, at("2026-12-04"));
    assert_eq!(selected.rates["USD"], 1.4);
    assert_eq!(
        provider
            .daily_rates(weekend)
            .await
            .expect("cached weekend lookup"),
        selected
    );
    assert_eq!(
        provider
            .daily_rates(Options {
                as_of: Some(at("2026-12-03"))
            })
            .await
            .expect("cached exact date")
            .as_of,
        at("2026-12-03")
    );
    assert_eq!(history_hits.load(Ordering::SeqCst), 1);
    assert_eq!(
        provider
            .daily_rates(Options {
                as_of: Some(at("2020-12-01"))
            })
            .await,
        Err(FxError::MissingSnapshot)
    );
}

#[tokio::test]
async fn ecb_lazily_bonds_per_application_and_uses_a_cache_bond_registered_later() {
    let requests = Arc::new(AtomicUsize::new(0));
    let fixture = server(Router::new().route(
        "/api/eurofxref-daily.xml",
        get({
            let requests = requests.clone();
            move |headers: HeaderMap| async move {
                assert_eq!(headers[header::ACCEPT], "application/xml, text/xml");
                requests.fetch_add(1, Ordering::SeqCst);
                DAILY
            }
        }),
    ))
    .await;
    let create_config = || EcbConfig {
        endpoint: fixture.endpoint.clone(),
        ..EcbConfig::default()
    };
    let first = Arc::new(Registry::default());
    let second = Arc::new(Registry::default());
    let provider = Ecb::application_provider_with(&first, create_config()).unwrap();
    assert!(Arc::ptr_eq(
        &provider,
        &Ecb::application_provider(&first).unwrap()
    ));
    assert!(fx_rates::require(&second).is_err());
    let cache = Arc::new(Memory::default());
    first.bond(CACHE, cache.clone());
    let latest = provider.daily_rates(Options::default()).await.unwrap();
    assert_eq!(latest.rates["EUR"], 1.0);
    assert_eq!(requests.load(Ordering::SeqCst), 1);

    let other = Ecb::application_provider_with(&second, create_config()).unwrap();
    assert!(!Arc::ptr_eq(&provider, &other));
    second.bond(CACHE, cache);
    assert_eq!(other.daily_rates(Options::default()).await.unwrap(), latest);
    assert_eq!(requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        parse_ecb_xml(HISTORY)
            .unwrap()
            .iter()
            .map(|snapshot| snapshot.as_of)
            .collect::<Vec<_>>(),
        [at("2026-12-07"), at("2026-12-04"), at("2026-12-03")]
    );
    assert_eq!(
        parse_ecb_xml("<Envelope><Cube/></Envelope>"),
        Err(FxError::MissingSnapshot)
    );
}

#[tokio::test]
async fn fx_transport_rejects_invalid_endpoints_xml_and_query_secret_leaks() {
    let fixture =
        server(Router::new().fallback(get(|| async { (StatusCode::FORBIDDEN, FIXTURE_KEY) })))
            .await;
    let provider = OpenExchange::new(OpenExchangeConfig {
        endpoint: fixture.endpoint.clone(),
        app_id: Some(FIXTURE_KEY.to_owned()),
        ..OpenExchangeConfig::default()
    })
    .expect("validation test");
    let error = provider.daily_rates(Options::default()).await.unwrap_err();
    assert_eq!(error, FxError::Http(HttpError::Rejected(403)));
    assert!(!format!("{error:?} {error}").contains(FIXTURE_KEY));
    assert_eq!(
        OpenExchange::new(OpenExchangeConfig {
            endpoint: "http://example.org/api".into(),
            app_id: Some(FIXTURE_KEY.to_owned()),
            ..OpenExchangeConfig::default()
        })
        .err(),
        Some(FxError::Configuration)
    );
    let fixture = server(Router::new().fallback(get(|| async { "<!DOCTYPE Envelope [<!ENTITY injection SYSTEM 'file:///tmp/rust-fx-fixture'>]><Envelope>&injection;</Envelope>" }))).await;
    let ecb = Ecb::new(EcbConfig {
        endpoint: fixture.endpoint.clone(),
        ..EcbConfig::default()
    })
    .expect("validation test");
    assert_eq!(
        ecb.daily_rates(Options::default()).await,
        Err(FxError::InvalidSnapshot)
    );
}

#[tokio::test]
#[ignore = "uses the configured OpenExchangeRates account for read-only public quotes"]
async fn openexchange_live_authenticates_latest_historical_and_currencies() {
    let definitions = Definitions::default();
    register_openexchange_definitions(&definitions);
    assert!(definitions.get("OPENEXCHANGE_APP_ID").unwrap().required);
    assert!(std::env::var_os("OPENEXCHANGE_APP_ID").is_some());
    let registry = Registry::default();
    let client = FxRatesClient::new(&registry);
    OpenExchange::application_provider(
        &registry,
        OpenExchangeConfig {
            timeout: Duration::from_secs(20),
            ..OpenExchangeConfig::from_environment()
        },
    )
    .expect("OpenExchangeRates client");
    let latest = client
        .daily_rates(Options::default())
        .await
        .expect("authenticated latest quote");
    assert!(latest.rates["EUR"] > 0.0 && latest.rates["JPY"] > 0.0);
    let older = latest.as_of - TimeDelta::days(7);
    let historical = client
        .daily_rates(Options { as_of: Some(older) })
        .await
        .expect("authenticated historical quote");
    assert_eq!(historical.as_of.date_naive(), older.date_naive());
    assert!(
        historical
            .quote("EUR", "JPY")
            .expect("historical cross-rate")
            .rate
            > 0.0
    );
    let codes = client
        .supported_currencies()
        .await
        .expect("supported currencies");
    assert!(codes.iter().any(|code| code == "USD") && codes.iter().any(|code| code == "EUR"));
}

#[tokio::test]
#[ignore = "uses the European Central Bank's public reference-rate feeds"]
async fn ecb_live_reads_daily_and_90_day_reference_feeds() {
    let provider = Ecb::new(EcbConfig {
        timeout: Duration::from_secs(20),
        ..EcbConfig::default()
    })
    .expect("ECB client");
    let registry = Registry::default();
    let client = FxRatesClient::new(&registry);
    client.set_provider(Arc::new(provider)).unwrap();
    let latest = client
        .daily_rates(Options::default())
        .await
        .expect("daily feed");
    assert_eq!(latest.pivot, "EUR");
    assert!(latest.rates["USD"] > 0.0);
    let requested = latest.as_of - TimeDelta::days(7);
    let historical = client
        .daily_rates(Options {
            as_of: Some(requested),
        })
        .await
        .expect("history feed");
    assert!(historical.as_of <= requested);
    assert!(
        historical
            .quote("USD", "JPY")
            .expect("historical cross-rate")
            .rate
            > 0.0
    );
}
