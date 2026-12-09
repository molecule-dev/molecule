use std::{collections::BTreeMap, sync::Arc};

use axum::{
    Json, Router,
    extract::{OriginalUri, State},
    http::{HeaderMap, header},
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
) -> Json<Value> {
    let values: Parameters = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let path = uri.path();
    let answer = match path {
        "/nominatim/search" => {
            assert!(
                headers
                    .get(header::USER_AGENT)
                    .is_some_and(|value| value == "rust-nominatim-fixture")
            );
            Json(json!([nominatim_place()]))
        }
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
    answer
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
