use std::{collections::BTreeMap, path::Path, process::Command, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use molecule_api::{
    bond::Registry,
    geolocation::{
        AutocompleteOptions, DistanceUnit, GEOLOCATION, GeolocationClient, GeolocationProvider,
        LatLng,
    },
    http::HttpError,
};
use molecule_api_geolocation_open::{Nominatim, NominatimOptions, Photon, PhotonOptions};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};
use url::form_urlencoded;

type Parameters = BTreeMap<String, String>;
type Calls = mpsc::UnboundedSender<(String, Parameters)>;

fn nominatim_place() -> Value {
    json!({
        "place_id":42,"lat":"59.438","lon":"24.745","display_name":"Rust Place, Tallinn, Estonia","name":"Rust Place",
        "boundingbox":["59.4","59.5","24.7","24.8"],
        "address":{"house_number":"10","road":"Rust Road","town":"Tallinn","state":"Harju",
            "ISO3166-2-lvl4":"EE-37","country":"Estonia","country_code":"ee","postcode":"rust-code",
            "county":"Rust County","suburb":"Rust District","neighbourhood":"Rust Neighborhood"}
    })
}

fn photon_features() -> Value {
    json!({"features":[
        {"geometry":{"coordinates":[24.745,59.438]},"properties":{
            "name":["","Rust Place"],"housenumber":"10","street":"Rust Road","city":"Tallinn",
            "country":"Estonia","countrycode":"ee","district":"Rust District","state":"Harju",
            "osm_id":"42","osm_type":"W","extent":[24.7,59.5,24.8,59.4]
        }},
        {"geometry":{"coordinates":[13.4,52.52]},"properties":{"name":"Rust Berlin","countrycode":"DE"}},
        {"geometry":{"type":"Point"},"properties":{"name":"Rust Missing Coords","countrycode":"EE"}},
        {"geometry":{"coordinates":[null,null]},"properties":{"name":"Rust Invalid","countrycode":"EE"}}
    ]})
}

async fn answer(
    State(calls): State<Calls>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let values: Parameters = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let path = uri.path();
    if path.starts_with("/nominatim/") {
        assert_eq!(headers[header::ACCEPT], "application/json");
        assert_eq!(headers[header::USER_AGENT], "rust-nominatim-fixture");
    }
    if path == "/nominatim/search" && values["q"] == "rust-denied" {
        calls.send((path.to_owned(), values)).unwrap();
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error":"rust fixture limit"})),
        )
            .into_response();
    }
    if path == "/nominatim/search" && values["q"] == "rust-invalid-json" {
        calls.send((path.to_owned(), values)).unwrap();
        return ([(header::CONTENT_TYPE, "application/json")], "{").into_response();
    }
    if path == "/nominatim/search" && values["q"] == "rust-slow" {
        calls.send((path.to_owned(), values)).unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        return Json(json!([])).into_response();
    }
    let answer = match path {
        "/nominatim/search" if values["q"] == "rust-empty" => Json(json!([])),
        "/nominatim/search" => Json(json!([nominatim_place()])),
        "/nominatim/reverse" if values["lat"] == "0" => Json(json!({"error":"Unable to geocode"})),
        "/nominatim/reverse" if values["lat"] == "1" => {
            let mut place = nominatim_place();
            place["error"] = Value::Null;
            Json(place)
        }
        "/nominatim/reverse" => Json(nominatim_place()),
        _ => Json(photon_features()),
    };
    calls.send((path.to_owned(), values)).unwrap();
    answer.into_response()
}

async fn fixture() -> (
    String,
    mpsc::UnboundedReceiver<(String, Parameters)>,
    tokio::task::JoinHandle<()>,
) {
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", socket.local_addr().unwrap());
    let (tx, rx) = mpsc::unbounded_channel();
    let app = Router::new().route("/{*path}", get(answer)).with_state(tx);
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    (origin, rx, server)
}

const TALLINN: LatLng = LatLng {
    lat: 59.438,
    lng: 24.745,
};

#[tokio::test]
#[ignore = "requires the exact published Nominatim provider"]
async fn nominatim_matches_the_published_provider_against_loopback() {
    let entry = std::env::var_os("MOLECULE_TEST_NOMINATIM_JS_MODULE")
        .expect("set MOLECULE_TEST_NOMINATIM_JS_MODULE to the published entry point");
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/nominatim-reference.mjs");
    let (origin, mut calls, server) = fixture().await;
    let base_url = format!("{origin}/nominatim");
    let output = tokio::task::spawn_blocking({
        let base_url = base_url.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .arg(script)
                .arg(entry)
                .arg(base_url)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "published Nominatim fixture failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let mut expected_calls = Vec::new();
    while let Ok(call) = calls.try_recv() {
        expected_calls.push(call);
    }
    assert_eq!(expected_calls.len(), 11);

    let config = |timeout| NominatimOptions {
        base_url: base_url.clone(),
        user_agent: "rust-nominatim-fixture".into(),
        email: Some("rust-contact@example.test".into()),
        language: Some("et".into()),
        country_codes: vec!["EE".into(), "FI".into()],
        limit: 60,
        timeout,
    };
    let timeout_provider = Nominatim::new(config(Duration::from_millis(100))).unwrap();
    let provider = Nominatim::new(config(Duration::from_secs(3))).unwrap();
    let geocode = provider.geocode("Rust Tallinn & Harbor").await.unwrap();
    let empty = provider.geocode("rust-empty").await.unwrap();
    let reverse = provider.reverse_geocode(TALLINN).await.unwrap();
    let missing = provider
        .reverse_geocode(LatLng { lat: 0.0, lng: 0.0 })
        .await
        .unwrap();
    let null_error = provider
        .reverse_geocode(LatLng { lat: 1.0, lng: 0.0 })
        .await
        .unwrap();
    let autocomplete = provider
        .autocomplete(
            "Rust addresses",
            Some(&AutocompleteOptions {
                location: Some(TALLINN),
                radius: Some(3000),
                limit: Some(4),
                language: Some("en".into()),
                countries: Some(vec!["DE".into()]),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap();
    let fallback = provider
        .autocomplete(
            "Rust default",
            Some(&AutocompleteOptions {
                language: Some(String::new()),
                countries: Some(Vec::new()),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap();
    let dateline = provider
        .autocomplete(
            "Rust dateline",
            Some(&AutocompleteOptions {
                location: Some(LatLng {
                    lat: 52.0,
                    lng: 179.99,
                }),
                limit: Some(0),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap();
    let unavailable = matches!(
        provider.geocode("rust-denied").await,
        Err(HttpError::Rejected(429))
    );
    assert!(unavailable);
    let invalid_response = matches!(
        provider.geocode("rust-invalid-json").await,
        Err(HttpError::InvalidResponse)
    );
    let timeout = matches!(
        timeout_provider.geocode("rust-slow").await,
        Err(HttpError::TimedOut)
    );
    assert!(invalid_response && timeout);
    let helsinki = LatLng {
        lat: 60.169,
        lng: 24.935,
    };
    for (index, unit) in [DistanceUnit::Km, DistanceUnit::Mi].into_iter().enumerate() {
        let expected = reference["distance"][index].as_f64().unwrap();
        assert!((provider.distance(TALLINN, helsinki, unit) - expected).abs() < 1e-10);
    }
    let mut expected = reference;
    expected.as_object_mut().unwrap().remove("distance");
    assert_eq!(
        json!({
            "geocode": geocode, "empty": empty, "reverse": reverse, "missing": missing,
            "nullError": null_error, "autocomplete": autocomplete, "fallback": fallback,
            "dateline": dateline,
            "unavailable": unavailable, "timezone": provider.capabilities().timezone,
            "invalidResponse": invalid_response, "timeout": timeout,
        }),
        expected
    );

    for (path, mut expected) in expected_calls {
        let (actual_path, mut actual) = calls.try_recv().unwrap();
        assert_eq!(actual_path, path);
        if let Some(viewbox) = expected.remove("viewbox") {
            let actual_viewbox = actual.remove("viewbox").unwrap();
            let coordinates = |value: &str| {
                value
                    .split(',')
                    .map(|part| part.parse::<f64>().unwrap())
                    .collect::<Vec<_>>()
            };
            let expected = coordinates(&viewbox);
            let actual = coordinates(&actual_viewbox);
            assert_eq!(actual.len(), 4);
            for (actual, expected) in actual.into_iter().zip(expected) {
                assert!((actual - expected).abs() < 1e-12);
            }
        }
        assert_eq!(actual, expected);
    }
    assert!(calls.try_recv().is_err());
    server.abort();
}

#[tokio::test]
async fn nominatim_maps_coordinates_and_address_and_biases_self_hosted_search() {
    let (origin, mut calls, server) = fixture().await;
    let registry = Registry::default();
    registry.bond(
        GEOLOCATION,
        Arc::new(
            Nominatim::new(NominatimOptions {
                base_url: format!("{origin}/nominatim"),
                user_agent: "rust-nominatim-fixture".to_owned(),
                email: Some("rust-contact@example.test".to_owned()),
                language: Some("et".to_owned()),
                country_codes: vec!["EE".to_owned()],
                limit: 12,
                ..NominatimOptions::default()
            })
            .unwrap(),
        ),
    );
    let api = registry.require(GEOLOCATION).unwrap();
    assert!(api.capabilities().autocomplete);
    assert!(!api.capabilities().timezone);
    let found = api.geocode("Tallinn").await.unwrap();
    assert_eq!(found[0].location, TALLINN);
    assert_eq!(found[0].components.city.as_deref(), Some("Tallinn"));
    assert_eq!(found[0].components.state_code.as_deref(), Some("37"));
    assert_eq!(found[0].components.country_code.as_deref(), Some("EE"));
    assert_eq!(
        found[0].components.neighborhood.as_deref(),
        Some("Rust Neighborhood")
    );
    assert_eq!(found[0].bounds.as_ref().unwrap().northeast.lng, 24.8);
    let (route, query) = calls.recv().await.unwrap();
    assert_eq!(route, "/nominatim/search");
    assert_eq!(
        (
            query["format"].as_str(),
            query["addressdetails"].as_str(),
            query["limit"].as_str()
        ),
        ("jsonv2", "1", "12")
    );
    assert_eq!(
        (query["countrycodes"].as_str(), query["email"].as_str()),
        ("ee", "rust-contact@example.test")
    );
    assert_eq!(
        api.reverse_geocode(TALLINN).await.unwrap()[0]
            .place_id
            .as_deref(),
        Some("42")
    );
    assert_eq!(calls.recv().await.unwrap().0, "/nominatim/reverse");
    assert!(
        api.reverse_geocode(LatLng { lat: 0.0, lng: 0.0 })
            .await
            .unwrap()
            .is_empty()
    );
    calls.recv().await.unwrap();
    assert!(
        api.reverse_geocode(LatLng { lat: 1.0, lng: 0.0 })
            .await
            .unwrap()
            .is_empty()
    );
    calls.recv().await.unwrap();
    let suggested = api
        .autocomplete(
            "Rust",
            Some(&AutocompleteOptions {
                location: Some(TALLINN),
                radius: Some(3000),
                limit: Some(4),
                language: Some("en".to_owned()),
                countries: Some(vec!["DE".to_owned()]),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(suggested[0].place_id, "42");
    assert_eq!(suggested[0].main_text, "Rust Place");
    assert_eq!(suggested[0].secondary_text, "Tallinn, Harju, Estonia");
    let (_, query) = calls.recv().await.unwrap();
    assert_eq!(
        (
            query["countrycodes"].as_str(),
            query["accept-language"].as_str(),
            query["limit"].as_str()
        ),
        ("de", "en", "4")
    );
    assert_eq!(query["viewbox"].split(',').count(), 4);
    assert_eq!(query["bounded"], "0");
    api.autocomplete(
        "Rust",
        Some(&AutocompleteOptions {
            language: Some(String::new()),
            countries: Some(Vec::new()),
            ..AutocompleteOptions::default()
        }),
    )
    .await
    .unwrap();
    let (_, fallback) = calls.recv().await.unwrap();
    assert_eq!(fallback["accept-language"], "et");
    assert_eq!(fallback["countrycodes"], "ee");
    assert_eq!(fallback["limit"], "10");
    let public = Nominatim::new(NominatimOptions::default()).unwrap();
    assert!(!public.capabilities().autocomplete);
    assert_eq!(
        public.autocomplete("Rust", None).await,
        Err(HttpError::Unavailable)
    );
    server.abort();
}

#[tokio::test]
async fn photon_maps_geojson_bbox_country_filter_and_location_bias() {
    let (origin, mut calls, server) = fixture().await;
    let api = Photon::new(PhotonOptions {
        base_url: format!("{origin}/photon"),
        language: Some("et".to_owned()),
        country_codes: vec!["ee".to_owned()],
        limit: 80,
        ..PhotonOptions::default()
    })
    .unwrap();
    let found = api.geocode("Tallinn").await.unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].location, TALLINN);
    assert_eq!(found[0].place_id.as_deref(), Some("photon:w42"));
    assert_eq!(found[0].bounds.as_ref().unwrap().southwest.lat, 59.4);
    assert_eq!(
        found[0].formatted_address,
        "Rust Place, 10 Rust Road, Tallinn, Harju, Estonia"
    );
    let (route, params) = calls.recv().await.unwrap();
    assert_eq!(route, "/photon/api");
    assert_eq!(
        (params["lang"].as_str(), params["limit"].as_str()),
        ("et", "50")
    );
    assert_eq!(api.reverse_geocode(TALLINN).await.unwrap().len(), 2);
    let (route, params) = calls.recv().await.unwrap();
    assert_eq!(route, "/photon/reverse");
    assert_eq!(
        (params["lon"].as_str(), params["limit"].as_str()),
        ("24.745", "1")
    );
    let suggested = api
        .autocomplete(
            "Rust",
            Some(&AutocompleteOptions {
                location: Some(TALLINN),
                radius: Some(4000),
                countries: Some(vec!["de".to_owned()]),
                language: Some("en".to_owned()),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(suggested.len(), 1);
    assert_eq!(suggested[0].place_id, "photon:52.52,13.4");
    assert_eq!(suggested[0].main_text, "Rust Berlin");
    let (_, params) = calls.recv().await.unwrap();
    assert_eq!(params["zoom"], "13");
    assert_eq!(params["lang"], "en");
    let inherited = api
        .autocomplete(
            "Rust",
            Some(&AutocompleteOptions {
                language: Some(String::new()),
                location: Some(TALLINN),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(inherited.len(), 1);
    assert_eq!(inherited[0].location, Some(TALLINN));
    let (_, params) = calls.recv().await.unwrap();
    assert_eq!(params["lang"], "et");
    let unrestricted: AutocompleteOptions =
        serde_json::from_value(json!({"countries":[]})).unwrap();
    assert_eq!(
        api.autocomplete("Rust", Some(&unrestricted))
            .await
            .unwrap()
            .len(),
        2
    );
    calls.recv().await.unwrap();
    assert!(
        api.distance(
            TALLINN,
            LatLng {
                lat: 60.1699,
                lng: 24.9384
            },
            DistanceUnit::Km
        ) > 80.0
    );
    assert_eq!(
        api.reverse_geocode(LatLng {
            lat: 91.0,
            lng: 0.0
        })
        .await,
        Err(HttpError::InvalidRequest)
    );
    assert!(calls.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "two rate-limited public Nominatim reads for a public place"]
async fn nominatim_live_locates_public_city() {
    let provider = Nominatim::new(NominatimOptions {
        limit: 1,
        country_codes: vec!["ee".to_owned()],
        ..NominatimOptions::default()
    })
    .unwrap();
    let result = provider.geocode("Tallinn, Estonia").await.unwrap();
    let city = result
        .into_iter()
        .find(|place| place.components.country_code.as_deref() == Some("EE"))
        .unwrap();
    let reverse = provider.reverse_geocode(city.location).await.unwrap();
    assert!(reverse.iter().any(|place| {
        place.components.country_code.as_deref() == Some("EE")
            && !place.formatted_address.is_empty()
    }));
}

#[tokio::test]
#[ignore = "reads one public landmark with the Photon search and reverse endpoints"]
async fn photon_live_locates_public_landmark() {
    let provider = Photon::new(PhotonOptions {
        limit: 3,
        ..PhotonOptions::default()
    })
    .unwrap();
    let registry = Registry::default();
    let client = GeolocationClient::new(&registry);
    client.set_provider(Arc::new(provider)).unwrap();
    let result = client
        .geocode("Tallinn Town Hall, Tallinn, Estonia")
        .await
        .unwrap();
    let landmark = result
        .iter()
        .find(|place| place.components.country_code.as_deref() == Some("EE"))
        .unwrap();
    assert!(
        client
            .reverse_geocode(landmark.location)
            .await
            .unwrap()
            .iter()
            .any(|place| place.components.country_code.as_deref() == Some("EE"))
    );
    let suggestions = client
        .autocomplete(
            "Tallinn Town Hall",
            Some(&AutocompleteOptions {
                countries: Some(vec!["ee".to_owned()]),
                limit: Some(3),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap();
    assert!(
        suggestions
            .iter()
            .any(|suggestion| suggestion.location.is_some())
    );
}
