use std::{collections::BTreeMap, sync::Arc};

use axum::extract::{OriginalUri, State};
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use molecule_api::bond::Registry;
use molecule_api::geolocation::{
    AutocompleteOptions, DistanceUnit, GeolocationClient, GeolocationProvider, LatLng,
};
use molecule_api::{http::HttpError, secrets::Definitions};
use molecule_api_geolocation_mapbox::{Mapbox, Options};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};
use url::form_urlencoded;
use uuid::Uuid;

async fn reply(
    State(observed): State<mpsc::UnboundedSender<(String, BTreeMap<String, String>)>>,
    OriginalUri(uri): OriginalUri,
) -> (StatusCode, Json<Value>) {
    let query: BTreeMap<String, String> =
        form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
            .into_owned()
            .collect();
    let denied = query
        .get("q")
        .is_some_and(|address| address == "rust-denied");
    observed.send((uri.path().to_owned(), query)).unwrap();
    if denied {
        (
            StatusCode::FORBIDDEN,
            Json(json!({"message":"rust-mapbox-fixture"})),
        )
    } else if uri.path().ends_with("suggest") {
        (
            StatusCode::OK,
            Json(
                json!({"suggestions":[{"mapbox_id":"rust-suggestion","name":"Rust","place_formatted":"Rust, Germany","full_address":"Rust, Baden-Württemberg, Germany"}]}),
            ),
        )
    } else {
        (
            StatusCode::OK,
            Json(json!({"features":[{
                "geometry":{"coordinates":[7.72,48.26]},
                "bbox":[7.70,48.24,7.74,48.28],
                "properties":{"mapbox_id":"rust-location","name":"Rust","place_formatted":"Rust, Germany","full_address":"Rust, Baden-Württemberg, Germany",
                    "context":{
                        "country":{"name":"Germany","country_code":"de"},"region":{"name":"Baden-Württemberg","region_code":"BW"},
                        "place":{"name":"Rust"},"postcode":{"name":"77977"},"address":{"address_number":"1","name":"Rust fixture street"}
                    }
                }
            }]})),
        )
    }
}

#[tokio::test]
async fn mapbox_preserves_v6_coordinates_structured_addresses_and_suggestions() {
    let catalog = Definitions::default();
    Mapbox::register_secrets(&catalog);
    let access = catalog.get("MAPBOX_ACCESS_TOKEN").unwrap();
    assert!(access.required);
    assert_eq!(
        access.help_url.as_deref(),
        Some("https://account.mapbox.com/access-tokens/")
    );
    assert_eq!(access.example.as_deref(), Some("pk.ey..."));
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/search/geocode/v6/forward", get(reply))
        .route("/search/geocode/v6/reverse", get(reply))
        .route("/search/searchbox/v1/suggest", get(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Mapbox::new(
        "rust-mapbox-fixture",
        Options {
            base_url,
            language: Some("en".to_owned()),
            country: Some("de".to_owned()),
            ..Options::default()
        },
    )
    .unwrap();
    let matches = provider.geocode("Rust & Germany").await.unwrap();
    let point = LatLng {
        lat: 48.26,
        lng: 7.72,
    };
    assert_eq!(matches[0].location, point);
    assert_eq!(
        matches[0].formatted_address,
        "Rust, Baden-Württemberg, Germany"
    );
    assert_eq!(matches[0].components.country_code.as_deref(), Some("DE"));
    assert_eq!(matches[0].components.street_number.as_deref(), Some("1"));
    assert_eq!(
        matches[0].bounds.as_ref().unwrap().northeast,
        LatLng {
            lat: 48.28,
            lng: 7.74
        }
    );
    let (path, query) = requests.try_recv().unwrap();
    assert!(path.ends_with("/forward"));
    assert_eq!(query["access_token"], "rust-mapbox-fixture");
    assert_eq!(query["q"], "Rust & Germany");
    assert_eq!(query["country"], "de");
    assert_eq!(query["language"], "en");
    assert_eq!(provider.reverse_geocode(point).await.unwrap(), matches);
    let (path, query) = requests.try_recv().unwrap();
    assert!(path.ends_with("/reverse"));
    assert_eq!(query["longitude"], "7.72");
    assert_eq!(query["latitude"], "48.26");
    assert!(!query.contains_key("country"));
    let suggestions = provider
        .autocomplete(
            "Ru",
            Some(&AutocompleteOptions {
                location: Some(point),
                countries: Some(vec!["de".to_owned(), "fr".to_owned()]),
                limit: Some(20),
                session_token: Some("rust-session".to_owned()),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(suggestions[0].place_id, "rust-suggestion");
    assert_eq!(suggestions[0].main_text, "Rust");
    assert_eq!(suggestions[0].secondary_text, "Rust, Germany");
    assert_eq!(
        suggestions[0].description,
        "Rust, Baden-Württemberg, Germany"
    );
    let (path, query) = requests.try_recv().unwrap();
    assert!(path.ends_with("/suggest"));
    assert_eq!(query["country"], "de,fr");
    assert_eq!(query["proximity"], "7.72,48.26");
    assert_eq!(query["limit"], "10");
    assert_eq!(query["session_token"], "rust-session");
    let other = LatLng {
        lat: 48.26,
        lng: 8.72,
    };
    let kilometers = provider.distance(point, other, DistanceUnit::Km);
    assert!((73.0..75.0).contains(&kilometers));
    assert!((45.0..47.0).contains(&provider.distance(point, other, DistanceUnit::Mi)));
    let error = provider.geocode("rust-denied").await.unwrap_err();
    assert_eq!(error, HttpError::Rejected(403));
    assert!(!format!("{error:?} {error}").contains("rust-mapbox-fixture"));
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Mapbox credentials and uses public geocoding lookups"]
async fn mapbox_live_forward_and_reverse_geocoding_returns_public_results() {
    let registry = Registry::default();
    let client = configured_mapbox(&registry);
    let matches = client
        .geocode("Rust, Baden-Württemberg, Germany")
        .await
        .unwrap_or_else(|error| panic!("Mapbox forward geocoding failed: {error}"));
    let expected = matches
        .iter()
        .find(|item| {
            item.components.country_code.as_deref() == Some("DE")
                && (47.0..50.0).contains(&item.location.lat)
        })
        .expect("Mapbox returned no matching public place");
    let reverse = client
        .reverse_geocode(expected.location)
        .await
        .unwrap_or_else(|error| panic!("Mapbox reverse geocoding failed: {error}"));
    assert!(
        reverse
            .iter()
            .any(|item| !item.formatted_address.is_empty() && item.location.is_valid()),
        "Mapbox returned no usable reverse results"
    );
}

#[tokio::test]
#[ignore = "requires configured Mapbox credentials for one public Search Box query"]
async fn mapbox_live_search_box_returns_public_suggestions() {
    let registry = Registry::default();
    let client = configured_mapbox(&registry);
    let results = client
        .autocomplete(
            "Berlin",
            Some(&AutocompleteOptions {
                limit: Some(3),
                countries: Some(vec!["DE".to_owned()]),
                session_token: Some(Uuid::new_v4().to_string()),
                ..AutocompleteOptions::default()
            }),
        )
        .await
        .unwrap_or_else(|error| panic!("Mapbox suggestions failed: {error}"));
    assert!(
        results
            .iter()
            .any(|item| !item.place_id.is_empty() && !item.main_text.is_empty()),
        "Mapbox produced no usable suggestions"
    );
}

fn configured_mapbox(registry: &Registry) -> GeolocationClient<'_> {
    let provider =
        Mapbox::from_env().unwrap_or_else(|_| panic!("Mapbox configuration unavailable"));
    let client = GeolocationClient::new(registry);
    client.set_provider(Arc::new(provider)).unwrap();
    registry.validate_bonds().unwrap();
    client
}
