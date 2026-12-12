use std::collections::BTreeMap;
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use molecule_api::bond::Registry;
use molecule_api::config::{ConfigProvider, Values};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api::weather::{Location, WEATHER, WeatherProvider};
use molecule_api_http::{ServiceClient, accepted, json, send};
use molecule_api_weather::{
    OPENWEATHER_DEFAULT_BASE_URL, OPENWEATHER_DEFAULT_TIMEOUT_MS, OpenWeather, OpenWeatherConfig,
    create_openweather_provider, openweather_code_to_wmo, summarize_wmo,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use url::form_urlencoded;

const BERLIN: Location = Location {
    lat: 52.52,
    lon: 13.405,
    timezone: None,
};

type Query = BTreeMap<String, String>;

fn reading(time: i64) -> Value {
    json!({"dt":time,"temp":3.7,"feels_like":1.0,"humidity":76.0,"wind_speed":3.0,"wind_gust":5.0,"weather":[{"id":520}],"rain":{"1h":0.4},"snow":{"1h":0.6}})
}

fn daily(time: i64) -> Value {
    json!({"dt":time,"temp":{"min":0,"max":5},"feels_like":{"morn":-1,"day":3,"eve":0,"night":-4},"humidity":84.0,"wind_speed":10.0,"wind_deg":270,"wind_gust":15.0,"weather":[{"id":615}],"rain":1.25,"snow":0.75})
}

async fn reply(
    State(observed): State<mpsc::UnboundedSender<Query>>,
    OriginalUri(uri): OriginalUri,
) -> Response {
    let query: Query = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let timestamp = 1_767_312_000_i64;
    let payload = match query["lat"].as_str() {
        "45" => json!({"hourly": [reading(timestamp)]}),
        "46" => json!({}),
        "47" => {
            observed.send(query).unwrap();
            return (StatusCode::UNAUTHORIZED, "rust-openweather-fixture").into_response();
        }
        "48" => {
            let mut sparse = reading(timestamp);
            sparse["weather"] = json!([null, {"id": 520}]);
            sparse["rain"] = json!({"1h": null});
            json!({
                "daily": [null, daily(timestamp)],
                "hourly": [null, sparse, reading(timestamp + 3600)],
            })
        }
        "49" => json!({"daily": null, "hourly": null}),
        _ => json!({
            "current": reading(timestamp),
            "daily": [daily(timestamp), daily(timestamp + 86400)],
            "hourly": [reading(timestamp), reading(timestamp + 3600)],
        }),
    };
    observed.send(query).unwrap();
    Json(payload).into_response()
}

#[tokio::test]
async fn openweather_normalizes_current_hourly_and_daily_weather_into_metric_units() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/data/3.0/onecall", get(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/data/3.0", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = OpenWeather::new(
        Some("rust-openweather-fixture"),
        OpenWeatherConfig {
            base_url: base_url.clone(),
            ..OpenWeatherConfig::default()
        },
    )
    .unwrap();
    let registry = Registry::default();
    registry.bond(WEATHER, Arc::new(provider));
    let provider = registry.require(WEATHER).unwrap();
    let current = provider.current(&BERLIN).await.unwrap();
    let body = serde_json::to_value(current.clone()).unwrap();
    assert!(body["time"].as_str().unwrap().ends_with(".000Z"));
    assert_eq!(body["temperatureC"], 3.7);
    assert_eq!(body["precipitationMm"], 1.0);
    assert_eq!(body["wind"]["directionDeg"], Value::Null);
    assert!((current.wind.speed_kmh - 10.8).abs() < 0.0001);
    assert_eq!(current.wind.gust_kmh, Some(18.0));
    assert_eq!(
        (current.code, current.summary.as_str()),
        (80, "Light rain showers")
    );
    let wire = requests.try_recv().unwrap();
    assert_eq!(wire["appid"], "rust-openweather-fixture");
    assert_eq!(wire["lat"], "52.52");
    assert_eq!(wire["lon"], "13.405");
    assert_eq!(wire["units"], "metric");
    assert_eq!(wire["exclude"], "minutely,hourly,daily");

    let forecast = provider.forecast(&BERLIN, Some(1)).await.unwrap();
    assert_eq!(forecast.len(), 1);
    let forecast = &forecast[0];
    assert_eq!(
        (forecast.temperature_min_c, forecast.temperature_max_c),
        (0.0, 5.0)
    );
    assert_eq!(
        (forecast.feels_like_min_c, forecast.feels_like_max_c),
        (-4.0, 3.0)
    );
    assert_eq!(forecast.precipitation_mm, 2.0);
    assert_eq!(forecast.wind.speed_kmh, 36.0);
    assert_eq!(forecast.wind.direction_deg, Some(270.0));
    assert_eq!(
        (forecast.code, forecast.summary.as_str()),
        (67, "Freezing rain")
    );
    assert_eq!(
        requests.try_recv().unwrap()["exclude"],
        "current,minutely,hourly"
    );

    let hourly = provider.hourly(&BERLIN, Some(1)).await.unwrap();
    assert_eq!(hourly.as_slice(), std::slice::from_ref(&current));
    assert_eq!(
        requests.try_recv().unwrap()["exclude"],
        "current,minutely,daily"
    );
    assert_eq!(
        provider
            .current(&Location {
                lat: 45.0,
                ..BERLIN
            })
            .await
            .unwrap(),
        current
    );
    requests.try_recv().unwrap();
    assert!(
        provider
            .forecast(
                &Location {
                    lat: 46.0,
                    ..BERLIN
                },
                None
            )
            .await
            .unwrap()
            .is_empty()
    );
    requests.try_recv().unwrap();
    assert_eq!(
        provider
            .current(&Location {
                lat: 46.0,
                ..BERLIN
            })
            .await,
        Err(HttpError::InvalidResponse)
    );
    requests.try_recv().unwrap();
    let error = provider
        .current(&Location {
            lat: 47.0,
            ..BERLIN
        })
        .await
        .unwrap_err();
    assert_eq!(error, HttpError::Rejected(401));
    assert!(!format!("{error:?}").contains("rust-openweather-fixture"));
    requests.try_recv().unwrap();
    let sparse = Location {
        lat: 48.0,
        ..BERLIN
    };
    assert!(provider.hourly(&sparse, Some(1)).await.unwrap().is_empty());
    requests.try_recv().unwrap();
    let sparse_hours = provider.hourly(&sparse, Some(2)).await.unwrap();
    requests.try_recv().unwrap();
    assert_eq!(sparse_hours.len(), 1);
    assert_eq!(sparse_hours[0].code, 0);
    assert_eq!(sparse_hours[0].precipitation_mm, 0.6);
    assert!(
        provider
            .forecast(&sparse, Some(1))
            .await
            .unwrap()
            .is_empty()
    );
    requests.try_recv().unwrap();
    assert_eq!(provider.forecast(&sparse, Some(2)).await.unwrap().len(), 1);
    requests.try_recv().unwrap();
    assert_eq!(
        provider.current(&sparse).await,
        Err(HttpError::InvalidResponse)
    );
    requests.try_recv().unwrap();
    let absent = Location {
        lat: 49.0,
        ..BERLIN
    };
    assert!(provider.forecast(&absent, None).await.unwrap().is_empty());
    requests.try_recv().unwrap();
    assert!(provider.hourly(&absent, None).await.unwrap().is_empty());
    requests.try_recv().unwrap();
    assert_eq!(
        provider
            .current(&Location {
                lat: 92.0,
                ..BERLIN
            })
            .await,
        Err(HttpError::InvalidRequest)
    );
    let unconfigured = OpenWeather::new(
        None,
        OpenWeatherConfig {
            base_url,
            ..OpenWeatherConfig::default()
        },
    )
    .unwrap();
    assert_eq!(
        unconfigured.current(&BERLIN).await,
        Err(HttpError::InvalidConfiguration)
    );
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[test]
fn openweather_condition_categories_use_the_same_wmo_summary_table() {
    for (vendor, wmo) in [
        (200, 95),
        (231, 95),
        (300, 51),
        (301, 53),
        (314, 55),
        (500, 61),
        (504, 65),
        (511, 66),
        (520, 80),
        (521, 81),
        (531, 82),
        (600, 71),
        (601, 73),
        (602, 75),
        (615, 67),
        (620, 85),
        (621, 86),
        (701, 45),
        (762, 45),
        (800, 0),
        (801, 1),
        (802, 2),
        (803, 3),
        (804, 3),
        (999, 0),
    ] {
        assert_eq!(openweather_code_to_wmo(vendor), wmo);
        assert_ne!(summarize_wmo(wmo), "Unknown");
    }
}

struct ScopedSettings(Values);

impl ConfigProvider for ScopedSettings {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.get(key).cloned()
    }

    fn get_all(&self) -> Values {
        self.0.clone()
    }
}

#[tokio::test]
async fn openweather_defaults_secrets_config_headers_timeout_and_slicing_match_contract() {
    assert_eq!(
        OPENWEATHER_DEFAULT_BASE_URL,
        "https://api.openweathermap.org/data/3.0"
    );
    assert_eq!(OPENWEATHER_DEFAULT_TIMEOUT_MS, 10_000);

    let definitions = Definitions::default();
    OpenWeather::register_secrets(&definitions);
    let key_def = definitions.get("OPENWEATHER_API_KEY").unwrap();
    assert!(key_def.required);
    assert_eq!(
        key_def.help_url.as_deref(),
        Some("https://home.openweathermap.org/api_keys")
    );
    assert_eq!(OpenWeather::secret_definitions().len(), 1);

    // Insecure non-loopback HTTP base URL is rejected.
    assert_eq!(
        create_openweather_provider(
            Some("test-key"),
            OpenWeatherConfig {
                base_url: "http://api.openweathermap.org/data/3.0".to_owned(),
                ..OpenWeatherConfig::default()
            },
        )
        .err(),
        Some(HttpError::InvalidConfiguration)
    );

    let (accept_tx, mut accept_rx) = mpsc::unbounded_channel::<Option<String>>();
    let app = Router::new().route(
        "/proxy/owm/data/3.0/onecall",
        get(move |headers: HeaderMap, OriginalUri(uri): OriginalUri| {
            let accept_tx = accept_tx.clone();
            async move {
                let accept = headers
                    .get("accept")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                accept_tx.send(accept).unwrap();
                let query: Query =
                    form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
                        .into_owned()
                        .collect();
                match query.get("lat").map(String::as_str) {
                    Some("10") => {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        Json(json!({"current": reading(1_767_312_000)})).into_response()
                    }
                    Some("11") => {
                        (StatusCode::TOO_MANY_REQUESTS, "secret-rate-limit-key").into_response()
                    }
                    _ => {
                        let days: Vec<Value> = (0..8)
                            .map(|idx| {
                                let mut entry = daily(1_767_312_000 + idx * 86_400);
                                entry.as_object_mut().unwrap().remove("wind_deg");
                                entry.as_object_mut().unwrap().remove("wind_gust");
                                entry
                            })
                            .collect();
                        let hours: Vec<Value> = (0..48)
                            .map(|idx| reading(1_767_312_000 + idx * 3_600))
                            .collect();
                        Json(json!({ "daily": days, "hourly": hours })).into_response()
                    }
                }
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!(
        "http://{}/proxy/owm/data/3.0/",
        listener.local_addr().unwrap()
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let secret_key = "owm-secret-test-token-value";
    let settings = ScopedSettings(Values::from([
        (
            "OPENWEATHER_API_KEY".to_owned(),
            SecretValue::new(secret_key),
        ),
        (
            "OPENWEATHER_BASE_URL".to_owned(),
            SecretValue::new(base_url.clone()),
        ),
    ]));
    let provider = OpenWeather::from_config(&settings).unwrap();

    // Default forecast days = 7 (from 8 returned), wind_deg is None, wind_gust is omitted.
    let days = provider.forecast(&BERLIN, None).await.unwrap();
    assert_eq!(days.len(), 7);
    assert_eq!(days[0].wind.direction_deg, None);
    assert_eq!(days[0].wind.gust_kmh, None);
    assert_eq!(
        accept_rx.try_recv().unwrap().as_deref(),
        Some("application/json")
    );

    // Clamping to available days when caller asks for more than returned.
    assert_eq!(provider.forecast(&BERLIN, Some(30)).await.unwrap().len(), 8);
    accept_rx.try_recv().unwrap();

    // Default hourly count = 24 (from 48 returned), and clamping when asking for 100.
    assert_eq!(provider.hourly(&BERLIN, None).await.unwrap().len(), 24);
    accept_rx.try_recv().unwrap();
    assert_eq!(provider.hourly(&BERLIN, Some(100)).await.unwrap().len(), 48);
    accept_rx.try_recv().unwrap();

    // HTTP 429 error redacts API key and reports Rejected(429).
    let err = provider
        .current(&Location {
            lat: 11.0,
            ..BERLIN
        })
        .await
        .unwrap_err();
    assert_eq!(err, HttpError::Rejected(429));
    assert!(!format!("{err} {err:?}").contains(secret_key));
    accept_rx.try_recv().unwrap();

    // Timeout aborts request without leaking the API key.
    let short = create_openweather_provider(
        Some(secret_key),
        OpenWeatherConfig {
            base_url,
            timeout: Duration::from_millis(30),
        },
    )
    .unwrap();
    let timeout_err = short
        .current(&Location {
            lat: 10.0,
            ..BERLIN
        })
        .await
        .unwrap_err();
    assert!(!format!("{timeout_err} {timeout_err:?}").contains(secret_key));

    // Exhaustive WMO summary coverage including unknown fallback.
    assert_eq!(summarize_wmo(999), "Unknown");
    assert_eq!(summarize_wmo(99), "Thunderstorm with hail");

    server.abort();
}

#[tokio::test]
#[ignore = "requires the exact published OpenWeather package"]
async fn openweather_matches_the_published_one_call_contract_and_setup_metadata() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/data/3.0/onecall", get(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/data/3.0", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let settings = ScopedSettings(Values::from([
        (
            "OPENWEATHER_API_KEY".to_owned(),
            SecretValue::new("rust-openweather-fixture"),
        ),
        (
            "OPENWEATHER_BASE_URL".to_owned(),
            SecretValue::new(base_url.clone()),
        ),
    ]));
    let provider = OpenWeather::from_config(&settings).unwrap();
    let at = |lat| Location { lat, ..BERLIN };
    let observations = json!({
        "current": provider.current(&BERLIN).await.unwrap(),
        "fallback": provider.current(&at(45.0)).await.unwrap(),
        "daily": provider.forecast(&BERLIN, None).await.unwrap(),
        "hourly": provider.hourly(&BERLIN, Some(1)).await.unwrap(),
        "sparse": provider.hourly(&at(48.0), Some(2)).await.unwrap(),
        "absent": provider.forecast(&at(49.0), None).await.unwrap(),
        "zero": provider.hourly(&BERLIN, Some(0)).await.unwrap(),
        "exactCoordinates": provider.current(&Location { lat: -0.0, lon: 1e-7, ..BERLIN }).await.unwrap(),
    });
    assert_eq!(
        provider.current(&at(46.0)).await,
        Err(HttpError::InvalidResponse)
    );
    assert_eq!(
        provider.current(&at(47.0)).await,
        Err(HttpError::Rejected(401))
    );
    let native_requests = std::iter::from_fn(|| requests.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(native_requests.len(), 10);
    assert_eq!(native_requests[7]["lat"], "0");
    assert_eq!(native_requests[7]["lon"], "1e-7");

    let definitions = Definitions::default();
    OpenWeather::register_secrets(&definitions);
    let key = definitions.get("OPENWEATHER_API_KEY").unwrap();
    let codes = (0..=1000)
        .map(|input| {
            let code = openweather_code_to_wmo(input);
            (code, summarize_wmo(code))
        })
        .collect::<Vec<_>>();
    let local = json!({
        "observations": observations,
        "codes": codes,
        "definitions": [{"key":key.key,"description":key.description,"required":key.required,"helpUrl":key.help_url}],
    });

    let module = std::env::var_os("MOLECULE_TEST_OPENWEATHER_JS_MODULE").unwrap();
    let output = tokio::task::spawn_blocking(move || {
        let mut child = Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/openweather-reference.mjs"
            ))
            .args([module, base_url.into()])
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&local).unwrap())
            .unwrap();
        child.wait_with_output().unwrap()
    })
    .await
    .unwrap();
    server.abort();
    assert!(
        output.status.success(),
        "published OpenWeather contract fixture failed"
    );
    let published_requests = std::iter::from_fn(|| requests.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(native_requests, published_requests);
}

#[tokio::test]
#[ignore = "requires configured OpenWeather One Call credentials and checks public Berlin forecasts"]
async fn openweather_live_current_hourly_and_forecast_return_metric_weather() {
    let provider = OpenWeather::from_environment().expect("OpenWeather configuration unavailable");
    let current = provider
        .current(&BERLIN)
        .await
        .unwrap_or_else(|error| panic!("OpenWeather current weather failed: {error}"));
    assert!((-90.0..70.0).contains(&current.temperature_c));
    assert!((0.0..=100.0).contains(&current.humidity));
    let hourly = provider
        .hourly(&BERLIN, Some(2))
        .await
        .unwrap_or_else(|error| panic!("OpenWeather hourly forecast failed: {error}"));
    assert_eq!(hourly.len(), 2);
    assert!(hourly[0].time < hourly[1].time);
    let daily = provider
        .forecast(&BERLIN, Some(2))
        .await
        .unwrap_or_else(|error| panic!("OpenWeather daily forecast failed: {error}"));
    assert_eq!(daily.len(), 2);
    assert!(daily[0].date < daily[1].date);
    assert!(
        daily
            .iter()
            .all(|day| day.temperature_min_c <= day.temperature_max_c)
    );
}

#[tokio::test]
#[ignore = "requires configured OpenWeather credentials for a read-only public v2.5 observation"]
async fn openweather_live_current_v25_accepts_configured_key() {
    let key = std::env::var("OPENWEATHER_API_KEY").expect("OpenWeather credential unavailable");
    let client = ServiceClient::new(
        "https://api.openweathermap.org/data/2.5",
        None,
        std::time::Duration::from_secs(10),
    )
    .unwrap();
    let request = client.request(Method::GET, &["weather"]).unwrap().query(&[
        ("lat", BERLIN.lat.to_string()),
        ("lon", BERLIN.lon.to_string()),
        ("units", "metric".to_owned()),
        ("appid", key),
    ]);
    let response: Value = json(accepted(send(request).await.unwrap()).unwrap())
        .await
        .unwrap();
    assert!(
        response["main"]["temp"]
            .as_f64()
            .is_some_and(f64::is_finite)
    );
}
