use std::{collections::BTreeMap, path::Path, process::Command};

use axum::extract::{OriginalUri, State};
use axum::routing::get;
use axum::{Json, Router};
use chrono::Utc;
use molecule_api::geolocation::{AutocompleteOptions, DistanceUnit, GeolocationProvider, LatLng};
use molecule_api::http::HttpError;
use molecule_api::secrets::Definitions;
use molecule_api_geolocation_google::{GoogleMaps, Options};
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
