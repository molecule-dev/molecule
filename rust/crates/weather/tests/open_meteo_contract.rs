use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::{OriginalUri, State};
use axum::routing::get;
use axum::{Json, Router};
use molecule_api::{
    bond::{Configure, Registry},
    http::HttpError,
    weather::{Location, WeatherClient, WeatherClientError},
};
use molecule_api_weather::{OpenMeteo, OpenMeteoConfig};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use url::form_urlencoded;

type Query = BTreeMap<String, String>;

async fn reply(
    State(observed): State<mpsc::UnboundedSender<Query>>,
    OriginalUri(uri): OriginalUri,
) -> Json<Value> {
    let query: Query = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let mut response = json!({"utc_offset_seconds":3600,
      "current":{"time":"2026-01-02T00:15","temperature_2m":2.1,"apparent_temperature":0.0,"relative_humidity_2m":73,"precipitation":0.5,"wind_speed_10m":8.0,"wind_direction_10m":38,"weather_code":2},
      "hourly":{"time":["2026-01-02T00:00","2026-01-02T01:00"],"temperature_2m":[2.0,1.9],"apparent_temperature":[0,-1],"relative_humidity_2m":[74,77],"precipitation":[0.4,0.2],"wind_speed_10m":[8,12],"wind_direction_10m":[40,null],"wind_gusts_10m":[16,null],"weather_code":[2,3]},
      "daily":{"time":["2026-01-02","2026-01-03"],"temperature_2m_min":[1,2],"temperature_2m_max":[6,7],"apparent_temperature_min":[-2,-1],"apparent_temperature_max":[5,6],"relative_humidity_2m_mean":[80,76],"precipitation_sum":[0.6,0.0],"wind_speed_10m_max":[17,15],"wind_direction_10m_dominant":[25,30],"wind_gusts_10m_max":[25,23],"weather_code":[61,3]}
    });
    match query["latitude"].as_str() {
        "45" => {
            response.as_object_mut().unwrap().remove("current");
        }
        "46" => {
            response["hourly"]["temperature_2m"] = json!([2.0]);
        }
        "47" => {
            response.as_object_mut().unwrap().remove("daily");
        }
        _ => {}
    }
    observed.send(query).unwrap();
    Json(response)
}

#[tokio::test]
async fn open_meteo_preserves_location_config_and_converts_local_forecast_times() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v1/forecast", get(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = OpenMeteo::new(
        Some("rust-meteo-fixture"),
        OpenMeteoConfig {
            base_url,
            default_timezone: "UTC".to_owned(),
            ..OpenMeteoConfig::default()
        },
    )
    .unwrap();
    let registry = Registry::default();
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    let weather = WeatherClient::new(&registry);
    let missing = weather.provider().err().unwrap();
    assert!(matches!(missing, WeatherClientError::NotConfigured { .. }));
    assert_eq!(
        missing.to_string(),
        "Weather provider not configured. Bond one first using bond('weather', provider)."
    );
    assert!(!weather.has_provider());
    let provider = Arc::new(provider);
    weather.set_provider(provider.clone()).unwrap();
    assert!(weather.set_provider(provider).is_err());
    assert!(!WeatherClient::new(&Registry::default()).has_provider());
    assert!(registry.validate_bonds().is_ok());
    let place = Location {
        lat: 52.52,
        lon: 13.405,
        timezone: Some("Europe/Berlin".to_owned()),
    };
    let current = weather.current(&place).await.unwrap();
    assert_eq!(current.time.to_rfc3339(), "2026-01-01T23:15:00+00:00");
    assert_eq!(current.temperature_c, 2.1);
    assert_eq!(current.feels_like_c, 0.0);
    assert_eq!(current.wind.speed_kmh, 8.0);
    assert_eq!(current.wind.gust_kmh, None);
    assert_eq!(current.summary, "Partly cloudy");
    let wire = requests.try_recv().unwrap();
    assert_eq!(wire["latitude"], "52.52");
    assert_eq!(wire["longitude"], "13.405");
    assert_eq!(wire["timezone"], "Europe/Berlin");
    assert_eq!(wire["apikey"], "rust-meteo-fixture");
    assert!(
        wire["current"]
            .split(',')
            .any(|field| field == "relative_humidity_2m")
    );

    let hourly = weather.hourly(&place, Some(25)).await.unwrap();
    assert_eq!(requests.try_recv().unwrap()["forecast_days"], "2");
    assert_eq!(hourly.len(), 2);
    assert_eq!(hourly[0].time.to_rfc3339(), "2026-01-01T23:00:00+00:00");
    assert_eq!(hourly[0].wind.gust_kmh, Some(16.0));
    assert_eq!(hourly[1].wind.direction_deg, None);
    assert_eq!(hourly[1].summary, "Overcast");
    let daily = weather.forecast(&place, Some(1)).await.unwrap();
    let wire = requests.try_recv().unwrap();
    assert_eq!(wire["forecast_days"], "1");
    assert!(
        wire["daily"]
            .split(',')
            .any(|field| field == "relative_humidity_2m_mean")
    );
    assert_eq!(daily.len(), 1);
    assert_eq!(daily[0].date.to_rfc3339(), "2026-01-01T23:00:00+00:00");
    assert_eq!(daily[0].feels_like_min_c, -2.0);
    assert_eq!(daily[0].feels_like_max_c, 5.0);
    assert_eq!(daily[0].precipitation_mm, 0.6);
    assert_eq!(daily[0].summary, "Light rain");
    let fallback = weather
        .current(&Location {
            lat: 45.0,
            timezone: None,
            ..place
        })
        .await
        .unwrap();
    assert_eq!(fallback, hourly[0]);
    assert_eq!(requests.try_recv().unwrap()["timezone"], "UTC");
    assert!(matches!(
        weather
            .hourly(
                &Location {
                    lat: 46.0,
                    timezone: None,
                    ..place
                },
                None
            )
            .await,
        Err(WeatherClientError::Provider(HttpError::InvalidResponse))
    ));
    assert_eq!(requests.try_recv().unwrap()["forecast_days"], "1");
    assert!(
        weather
            .forecast(
                &Location {
                    lat: 47.0,
                    timezone: None,
                    ..place
                },
                None
            )
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(requests.try_recv().unwrap()["forecast_days"], "7");
    assert!(weather.forecast(&place, Some(20)).await.is_ok());
    assert_eq!(requests.try_recv().unwrap()["forecast_days"], "20");
    assert!(weather.hourly(&place, Some(0)).await.unwrap().is_empty());
    assert_eq!(requests.try_recv().unwrap()["forecast_days"], "1");
    server.abort();
}

#[tokio::test]
#[ignore = "uses the public Open-Meteo weather endpoint for a public city"]
async fn open_meteo_live_reports_current_and_forecast_for_public_location() {
    let provider = OpenMeteo::from_environment().expect("Open-Meteo configuration unavailable");
    let registry = Registry::default();
    let weather = WeatherClient::new(&registry);
    weather.set_provider(Arc::new(provider)).unwrap();
    let place = Location {
        lat: 52.52,
        lon: 13.405,
        timezone: Some("Europe/Berlin".to_owned()),
    };
    let current = weather
        .current(&place)
        .await
        .unwrap_or_else(|error| panic!("Open-Meteo current weather failed: {error}"));
    assert!((-90.0..70.0).contains(&current.temperature_c));
    let hourly = weather
        .hourly(&place, Some(2))
        .await
        .unwrap_or_else(|error| panic!("Open-Meteo hourly forecast failed: {error}"));
    assert_eq!(hourly.len(), 2);
    assert!(hourly[0].time < hourly[1].time);
    let daily = weather
        .forecast(&place, Some(2))
        .await
        .unwrap_or_else(|error| panic!("Open-Meteo daily forecast failed: {error}"));
    assert_eq!(daily.len(), 2);
    assert!(daily[0].date < daily[1].date);
    assert!(
        daily
            .iter()
            .all(|day| day.temperature_min_c <= day.temperature_max_c)
    );
}
