use std::{collections::BTreeMap, path::Path, process::Command, time::Duration};

use axum::extract::{OriginalUri, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use chrono::Utc;
use molecule_api::config::{ConfigProvider, Values};
use molecule_api::geolocation::{AutocompleteOptions, DistanceUnit, GeolocationProvider, LatLng};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_geolocation_google::{
    DEFAULT_BASE_URL, DEFAULT_TIMEOUT_MS, GoogleMaps, Options, create_provider,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use url::form_urlencoded;
use uuid::Uuid;

const BERLIN: LatLng = LatLng {
    lat: 52.52,
    lng: 13.405,
};

type Query = BTreeMap<String, String>;
type Requests = mpsc::UnboundedReceiver<(String, Query)>;

#[test]
fn google_maps_declares_the_required_credential_without_a_default_value() {
    let definitions = Definitions::default();
    GoogleMaps::register_secrets(&definitions);
    GoogleMaps::register_secrets(&definitions);
    let definition = definitions.get("GOOGLE_MAPS_API_KEY").unwrap();
    assert!(definition.required);
    assert!(definition.default.is_none());
    assert_eq!(definition.example.as_deref(), Some("AIza..."));
    assert_eq!(
        definition.help_url.as_deref(),
        Some("https://console.cloud.google.com/google/maps-apis/credentials")
    );
    for service in ["Geocoding API", "Places API", "Time Zone API"] {
        assert!(definition.description.contains(service));
    }
}

async fn reply(
    State(observed): State<mpsc::UnboundedSender<(String, Query)>>,
    OriginalUri(uri): OriginalUri,
) -> Json<Value> {
    let query: Query = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let path = uri.path();
    let reply = match path {
        "/maps/api/geocode/json"
            if query
                .get("address")
                .is_some_and(|value| value == "rust-unknown") =>
        {
            json!({"status":"ZERO_RESULTS","results":[]})
        }
        "/maps/api/geocode/json"
            if query
                .get("address")
                .is_some_and(|value| value == "rust-denied") =>
        {
            json!({"status":"REQUEST_DENIED","error_message":"rust-maps-secret-fixture"})
        }
        "/maps/api/geocode/json" => json!({"status":"OK","results":[{
            "address_components":[
                {"long_name":"Germany","short_name":"DE","types":["country"]},
                {"long_name":"Berlin","short_name":"BE","types":["administrative_area_level_1"]},
                {"long_name":"Berlin District","short_name":"District","types":["administrative_area_level_2"]},
                {"long_name":"Mitte","short_name":"Mitte","types":["sublocality_level_1"]},
                {"long_name":"Rust fixture street","short_name":"Rust","types":["route"]},
                {"long_name":"3","short_name":"3","types":["street_number"]},
                {"long_name":"10117","short_name":"10117","types":["postal_code"]}
            ],
            "formatted_address":"Berlin, Germany","place_id":"rust-berlin",
            "geometry":{"location":{"lat":52.52,"lng":13.405},"viewport":{"northeast":{"lat":53.25,"lng":14.25},"southwest":{"lat":52.25,"lng":13.25}}}
        }]}),
        "/maps/api/place/autocomplete/json" => json!({"status":"OK","predictions":[
            {"place_id":"rust-place-one","description":"Berlin, Germany","structured_formatting":{"main_text":"Berlin","secondary_text":"Germany"}},
            {"place_id":"rust-place-two","description":"Other result","structured_formatting":{"main_text":"Other"}}
        ]}),
        "/maps/api/timezone/json" => {
            json!({"status":"OK","timeZoneId":"Europe/Berlin","timeZoneName":"Central European Standard Time","rawOffset":3600,"dstOffset":0})
        }
        _ => json!({"status":"INVALID_REQUEST"}),
    };
    observed.send((path.to_owned(), query)).unwrap();
    Json(reply)
}

async fn fixture_server() -> (String, Requests, tokio::task::JoinHandle<()>) {
    let (observed, requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/maps/api/geocode/json", get(reply))
        .route("/maps/api/place/autocomplete/json", get(reply))
        .route("/maps/api/timezone/json", get(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/rust-path-prefix", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base_url, requests, task)
}

#[tokio::test]
async fn google_maps_preserves_location_bias_and_normalizes_all_provider_responses() {
    let (base_url, mut requests, task) = fixture_server().await;
    let provider = GoogleMaps::new(
        "rust-maps-fixture",
        Options {
            base_url,
            language: Some("en".to_owned()),
            region: Some("de".to_owned()),
            ..Options::default()
        },
    )
    .unwrap();
    let result = provider.geocode("Rust & Berlin").await.unwrap();
    assert_eq!(result[0].place_id.as_deref(), Some("rust-berlin"));
    assert_eq!(result[0].location, BERLIN);
    assert_eq!(result[0].components.city.as_deref(), Some("Mitte"));
    assert_eq!(result[0].components.country_code.as_deref(), Some("DE"));
    assert_eq!(result[0].components.state_code.as_deref(), Some("BE"));
    assert_eq!(result[0].components.street_number.as_deref(), Some("3"));
    assert_eq!(result[0].components.postal_code.as_deref(), Some("10117"));
    assert_eq!(
        result[0].bounds.as_ref().unwrap().northeast,
        LatLng {
            lat: 53.25,
            lng: 14.25
        }
    );
    let (path, queries) = requests.try_recv().unwrap();
    assert_eq!(path, "/maps/api/geocode/json");
    assert_eq!(queries["key"], "rust-maps-fixture");
    assert_eq!(queries["address"], "Rust & Berlin");
    assert_eq!(queries["language"], "en");
    assert_eq!(queries["region"], "de");
    assert_eq!(provider.reverse_geocode(BERLIN).await.unwrap(), result);
    assert_eq!(requests.try_recv().unwrap().1["latlng"], "52.52,13.405");
    assert!(provider.geocode("rust-unknown").await.unwrap().is_empty());
    requests.try_recv().unwrap();
    let error = provider.geocode("rust-denied").await.unwrap_err();
    assert_eq!(error, HttpError::Rejected(403));
    assert!(!format!("{error:?}").contains("rust-maps-secret-fixture"));
    requests.try_recv().unwrap();
    let suggestions = provider
        .autocomplete(
            "Ber",
            Some(&AutocompleteOptions {
                location: Some(BERLIN),
                radius: Some(500),
                countries: Some(vec!["de".to_owned(), "at".to_owned()]),
                language: Some("de".to_owned()),
                limit: Some(1),
                session_token: Some("rust-session".to_owned()),
            }),
        )
        .await
        .unwrap();
    assert_eq!(suggestions.len(), 1);
    assert_eq!(suggestions[0].main_text, "Berlin");
    let (path, queries) = requests.try_recv().unwrap();
    assert_eq!(path, "/maps/api/place/autocomplete/json");
    assert_eq!(queries["input"], "Ber");
    assert_eq!(queries["radius"], "500");
    assert_eq!(queries["components"], "country:de|country:at");
    assert_eq!(queries["language"], "de");
    assert_eq!(queries["location"], "52.52,13.405");
    assert_eq!(queries["sessiontoken"], "rust-session");
    let utc_before = Utc::now().timestamp();
    let timezone = provider.timezone(BERLIN).await.unwrap();
    assert_eq!(timezone.time_zone_id, "Europe/Berlin");
    assert_eq!(timezone.raw_offset, 3600);
    assert_eq!(timezone.dst_offset, 0);
    let (path, queries) = requests.try_recv().unwrap();
    assert_eq!(path, "/maps/api/timezone/json");
    assert_eq!(queries["location"], "52.52,13.405");
    let sent = queries["timestamp"].parse::<i64>().unwrap();
    assert!((utc_before..=Utc::now().timestamp()).contains(&sent));
    let longitude = LatLng {
        lat: BERLIN.lat,
        lng: BERLIN.lng + 1.0,
    };
    assert!((67.0..69.0).contains(&provider.distance(BERLIN, longitude, DistanceUnit::Km)));
    assert_eq!(
        provider
            .reverse_geocode(LatLng {
                lat: 91.0,
                lng: 0.0
            })
            .await,
        Err(HttpError::InvalidRequest)
    );
    assert!(requests.try_recv().is_err());
    task.abort();
}

struct MapConfig(Values);

impl ConfigProvider for MapConfig {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.get(key).cloned()
    }

    fn get_all(&self) -> Values {
        self.0.clone()
    }
}

async fn edge_reply(OriginalUri(uri): OriginalUri) -> Response {
    let query: Query = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    match uri.path() {
        "/maps/api/geocode/json" => match query.get("address").map(String::as_str) {
            Some("bounds-and-locality") => Json(json!({
                "status": "OK",
                "results": [{
                    "address_components": [
                        {"long_name": "Mountain View", "short_name": "Mountain View", "types": ["locality"]},
                        {"long_name": "Fallback Sub", "short_name": "Sub", "types": ["sublocality_level_1"]},
                        {"long_name": "North Bayshore", "short_name": "North Bayshore", "types": ["neighborhood"]},
                        {"long_name": "Santa Clara County", "short_name": "Santa Clara", "types": ["administrative_area_level_2"]},
                        {"long_name": "California", "short_name": "CA", "types": ["administrative_area_level_1"]},
                        {"long_name": "United States", "short_name": "US", "types": ["country"]},
                        {"long_name": "94043", "short_name": "94043", "types": ["postal_code"]}
                    ],
                    "formatted_address": "1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA",
                    "geometry": {
                        "location": {"lat": 37.4224764, "lng": -122.0842499},
                        "bounds": {
                            "northeast": {"lat": 37.4238, "lng": -122.0829},
                            "southwest": {"lat": 37.4211, "lng": -122.0856}
                        },
                        "viewport": {
                            "northeast": {"lat": 37.9999, "lng": -121.9999},
                            "southwest": {"lat": 37.0000, "lng": -122.9999}
                        }
                    },
                    "place_id": "ChIJ2eUgeAK6j4ARbn5u_wAGqWA"
                }]
            }))
            .into_response(),
            Some("quota") => Json(json!({"status": "OVER_QUERY_LIMIT"})).into_response(),
            Some("bad-req") => Json(json!({"status": "INVALID_REQUEST"})).into_response(),
            Some("unknown") => Json(json!({"status": "UNKNOWN_ERROR"})).into_response(),
            Some("http-500") => (StatusCode::INTERNAL_SERVER_ERROR, "upstream error").into_response(),
            Some("slow") => {
                tokio::time::sleep(Duration::from_millis(200)).await;
                Json(json!({"status": "OK", "results": []})).into_response()
            }
            _ => Json(json!({"status": "ZERO_RESULTS", "results": []})).into_response(),
        },
        "/maps/api/place/autocomplete/json" => match query.get("input").map(String::as_str) {
            Some("zero") => Json(json!({"status": "ZERO_RESULTS", "predictions": []})).into_response(),
            Some("all") => Json(json!({
                "status": "OK",
                "predictions": [
                    {"place_id": "p1", "description": "A, B", "structured_formatting": {"main_text": "A", "secondary_text": "B"}},
                    {"place_id": "p2", "description": "C, D", "structured_formatting": {"main_text": "C", "secondary_text": "D"}}
                ]
            }))
            .into_response(),
            _ => Json(json!({"status": "REQUEST_DENIED", "error_message": "bad key"})).into_response(),
        },
        "/maps/api/timezone/json" => match query.get("location").map(String::as_str) {
            Some("0,0") => Json(json!({"status": "ZERO_RESULTS"})).into_response(),
            Some("1,1") => Json(json!({"status": "INVALID_REQUEST"})).into_response(),
            _ => Json(json!({
                "status": "OK",
                "timeZoneId": "America/New_York",
                "timeZoneName": "Eastern Standard Time",
                "rawOffset": -18000,
                "dstOffset": 0
            }))
            .into_response(),
        },
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn google_maps_handles_bounds_precedence_error_statuses_distance_units_timeout_and_config() {
    assert_eq!(DEFAULT_BASE_URL, "https://maps.googleapis.com");
    assert_eq!(DEFAULT_TIMEOUT_MS, 10_000);
    assert_eq!(GoogleMaps::secret_definitions().len(), 1);

    // Invalid configuration checks: empty key and insecure non-loopback HTTP URL.
    assert_eq!(
        create_provider("", Options::default()).err(),
        Some(HttpError::InvalidConfiguration)
    );
    assert_eq!(
        create_provider(
            "key",
            Options {
                base_url: "http://maps.example.com".to_owned(),
                ..Options::default()
            },
        )
        .err(),
        Some(HttpError::InvalidConfiguration)
    );

    let app = Router::new()
        .route("/maps/api/geocode/json", get(edge_reply))
        .route("/maps/api/place/autocomplete/json", get(edge_reply))
        .route("/maps/api/timezone/json", get(edge_reply));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let config = MapConfig(Values::from([
        (
            "GOOGLE_MAPS_API_KEY".to_owned(),
            SecretValue::new("cfg-key"),
        ),
        (
            "GOOGLE_MAPS_BASE_URL".to_owned(),
            SecretValue::new(base_url.clone()),
        ),
    ]));
    let provider = GoogleMaps::from_config(&config).unwrap();

    // `bounds` takes precedence over `viewport`, and `locality` takes precedence over `sublocality_level_1`.
    let results = provider.geocode("bounds-and-locality").await.unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].components.city.as_deref(), Some("Mountain View"));
    assert_eq!(
        results[0].components.neighborhood.as_deref(),
        Some("North Bayshore")
    );
    assert_eq!(
        results[0].components.county.as_deref(),
        Some("Santa Clara County")
    );
    assert_eq!(
        results[0].bounds.as_ref().unwrap().northeast,
        LatLng {
            lat: 37.4238,
            lng: -122.0829
        }
    );

    // API status mapping & HTTP 500 error propagation.
    assert_eq!(
        provider.geocode("quota").await,
        Err(HttpError::Rejected(429))
    );
    assert_eq!(
        provider.geocode("bad-req").await,
        Err(HttpError::Rejected(400))
    );
    assert_eq!(
        provider.geocode("unknown").await,
        Err(HttpError::Unavailable)
    );
    assert_eq!(
        provider.geocode("http-500").await,
        Err(HttpError::Rejected(500))
    );

    // Autocomplete ZERO_RESULTS returns empty, limit=0 returns all, REQUEST_DENIED rejects.
    assert!(
        provider
            .autocomplete("zero", None)
            .await
            .unwrap()
            .is_empty()
    );
    let all = provider
        .autocomplete(
            "all",
            Some(&AutocompleteOptions {
                limit: Some(0),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(
        provider.autocomplete("denied", None).await,
        Err(HttpError::Rejected(403))
    );

    // Timezone rejects ZERO_RESULTS (404) and INVALID_REQUEST (400), accepts OK.
    assert_eq!(
        provider.timezone(LatLng { lat: 0.0, lng: 0.0 }).await,
        Err(HttpError::Rejected(404))
    );
    assert_eq!(
        provider.timezone(LatLng { lat: 1.0, lng: 1.0 }).await,
        Err(HttpError::Rejected(400))
    );
    let ny_tz = provider
        .timezone(LatLng {
            lat: 40.7128,
            lng: -74.006,
        })
        .await
        .unwrap();
    assert_eq!(ny_tz.time_zone_id, "America/New_York");
    assert_eq!(ny_tz.raw_offset, -18000);

    // Haversine distance parity: NYC <-> LA in km and mi, plus zero for identical point.
    let nyc = LatLng {
        lat: 40.7128,
        lng: -74.006,
    };
    let la = LatLng {
        lat: 34.0522,
        lng: -118.2437,
    };
    let km = provider.distance(nyc, la, DistanceUnit::Km);
    let mi = provider.distance(nyc, la, DistanceUnit::Mi);
    assert!((3900.0..4000.0).contains(&km));
    assert!((2400.0..2500.0).contains(&mi));
    assert_eq!(provider.distance(nyc, nyc, DistanceUnit::Km), 0.0);

    // Request timeout handling.
    let fast_timeout = create_provider(
        "cfg-key",
        Options {
            base_url,
            timeout: Duration::from_millis(30),
            ..Options::default()
        },
    )
    .unwrap();
    assert!(fast_timeout.geocode("slow").await.is_err());

    // Missing required key in config fails with InvalidConfiguration.
    assert_eq!(
        GoogleMaps::from_config(&MapConfig(Values::default())).err(),
        Some(HttpError::InvalidConfiguration)
    );

    server.abort();
}

#[tokio::test]
#[ignore = "requires installing the exact published Google Maps provider"]
async fn google_maps_matches_published_queries_and_response_shapes() {
    let module = std::env::var_os("MOLECULE_TEST_GOOGLE_MAPS_JS_MODULE")
        .expect("set the path to the published Google Maps module");
    let (base_url, mut requests, task) = fixture_server().await;
    let provider = GoogleMaps::new(
        "rust-maps-fixture",
        Options {
            base_url: base_url.clone(),
            language: Some("en".into()),
            region: Some("de".into()),
            ..Options::default()
        },
    )
    .unwrap();
    let forward = provider.geocode("Rust & Berlin").await.unwrap();
    let reverse = provider.reverse_geocode(BERLIN).await.unwrap();
    let empty = provider.geocode("rust-unknown").await.unwrap();
    assert_eq!(
        provider.geocode("rust-denied").await,
        Err(HttpError::Rejected(403))
    );
    let suggestions = provider
        .autocomplete(
            "Ber",
            Some(&AutocompleteOptions {
                location: Some(BERLIN),
                radius: Some(500),
                countries: Some(vec!["de".into(), "at".into()]),
                language: Some("de".into()),
                limit: Some(1),
                session_token: Some("rust-session".into()),
            }),
        )
        .await
        .unwrap();
    let timezone = provider.timezone(BERLIN).await.unwrap();
    let distance = provider.distance(
        BERLIN,
        LatLng {
            lng: BERLIN.lng + 1.0,
            ..BERLIN
        },
        DistanceUnit::Mi,
    );

    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/google-reference.mjs");
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(fixture)
            .arg(module)
            .arg(base_url)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        output.status.success(),
        "published Google Maps fixture failed"
    );
    let mut published: Value = serde_json::from_slice(&output.stdout).unwrap();
    let published_distance = published
        .as_object_mut()
        .unwrap()
        .remove("distance")
        .unwrap()
        .as_f64()
        .unwrap();
    assert!((published_distance - distance).abs() < 1e-9);
    assert_eq!(
        published,
        json!({"forward":forward,"reverse":reverse,"empty":empty,"suggestions":suggestions,"timezone":timezone})
    );

    // The only dynamic query value is the current whole-second timezone timestamp.
    let mut observed = || {
        let (path, mut parameters) = requests.try_recv().unwrap();
        if path == "/maps/api/timezone/json" {
            let seconds: i64 = parameters.remove("timestamp").unwrap().parse().unwrap();
            assert!((Utc::now().timestamp() - 30..=Utc::now().timestamp()).contains(&seconds));
        }
        (path, parameters)
    };
    let native = std::array::from_fn::<_, 6, _>(|_| observed());
    let published = std::array::from_fn::<_, 6, _>(|_| observed());
    assert_eq!(native, published);
    assert!(requests.try_recv().is_err());
    task.abort();
}

#[tokio::test]
#[ignore = "requires configured Google Maps credentials and queries a public city"]
async fn google_maps_live_geocodes_and_reverse_geocodes_public_landmarks() {
    let provider = GoogleMaps::from_environment().expect("Google Maps configuration unavailable");
    let results = provider
        .geocode("Brandenburg Gate, Berlin, Germany")
        .await
        .unwrap_or_else(|error| panic!("Google Maps geocoding failed: {error}"));
    assert!(
        results
            .iter()
            .any(|entry| (52.0..53.0).contains(&entry.location.lat)
                && entry.components.country_code.as_deref() == Some("DE"))
    );
    let results = provider
        .reverse_geocode(BERLIN)
        .await
        .unwrap_or_else(|error| panic!("Google Maps reverse geocoding failed: {error}"));
    assert!(results.iter().any(
        |entry| entry.components.country_code.as_deref() == Some("DE")
            && !entry.formatted_address.is_empty()
    ));
}

#[tokio::test]
#[ignore = "requires configured Google Places credentials for a public city query"]
async fn google_maps_live_autocomplete_produces_public_place_suggestions() {
    let provider = GoogleMaps::from_environment().expect("Google Maps configuration unavailable");
    let suggestions = provider
        .autocomplete(
            "Berlin",
            Some(&AutocompleteOptions {
                countries: Some(vec!["de".to_owned()]),
                session_token: Some(Uuid::new_v4().simple().to_string()),
                limit: Some(3),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap_or_else(|error| panic!("Google Maps autocomplete failed: {error}"));
    assert!(
        suggestions
            .iter()
            .any(|item| item.main_text.contains("Berlin") && !item.place_id.is_empty())
    );
}

#[tokio::test]
#[ignore = "requires configured Google Time Zone credentials for a public location"]
async fn google_maps_live_resolves_timezone_for_public_coordinates() {
    let provider = GoogleMaps::from_environment().expect("Google Maps configuration unavailable");
    let result = provider
        .timezone(BERLIN)
        .await
        .unwrap_or_else(|error| panic!("Google Maps timezone failed: {error}"));
    assert_eq!(result.time_zone_id, "Europe/Berlin");
    assert_eq!(result.raw_offset, 3600);
}
