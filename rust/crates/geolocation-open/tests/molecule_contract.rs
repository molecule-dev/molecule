use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use molecule_api::{
    geolocation::{DistanceUnit, GeolocationProvider, LatLng},
    http::HttpError,
};
use molecule_api_geolocation_open::{Molecule, MoleculeConfig};
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[tokio::test]
async fn hosted_geocoding_validates_inputs_and_preserves_service_owned_failure_keys() {
    let requests = Arc::new(AtomicUsize::new(0));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let services_url = format!("http://{}/api/v1/services/", listener.local_addr().unwrap());
    let app = Router::new()
        .route("/api/v1/services/geocoding/{operation}", post(request))
        .with_state(requests.clone());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let config = || MoleculeConfig {
        services_url: services_url.clone(),
        ..MoleculeConfig::default()
    };
    let keyless = Molecule::new(None, config()).unwrap();
    assert_eq!(
        keyless
            .search_address("Rust fixture")
            .await
            .unwrap_err()
            .error_key
            .as_deref(),
        Some("hostedServices.error.tokenInvalid")
    );
    let provider = Molecule::new(Some("rust-synthetic-project-key"), config()).unwrap();
    assert_eq!(
        provider.search_address(" \t").await.unwrap_err().kind,
        HttpError::Rejected(400)
    );
    let payload = "🌍".repeat(151);
    assert_eq!(
        provider
            .search_address(&payload)
            .await
            .unwrap_err()
            .error_key
            .as_deref(),
        Some("hostedServices.error.inputTooLarge")
    );
    assert_eq!(
        provider
            .search_coordinates(LatLng {
                lat: 92.0,
                lng: 0.0
            })
            .await
            .unwrap_err()
            .kind,
        HttpError::Rejected(400)
    );
    assert_eq!(requests.load(Ordering::Relaxed), 0);

    let point = LatLng {
        lat: 59.437,
        lng: 24.7535,
    };
    let forward = provider.geocode("Rust fixture").await.unwrap();
    let reverse = provider.reverse_geocode(point).await.unwrap();
    assert_eq!(forward, reverse);
    assert_eq!(forward[0].location, point);
    assert_eq!(forward[0].components.country_code.as_deref(), Some("EE"));
    assert_eq!(forward[0].place_id.as_deref(), Some("rust-geocode-1"));
    assert_eq!(provider.distance(point, point, DistanceUnit::Km), 0.0);
    assert!(provider.geocode("rust-no-match").await.unwrap().is_empty());

    let refused = provider.search_address("rust-budget").await.unwrap_err();
    assert_eq!(refused.kind, HttpError::Rejected(402));
    assert_eq!(
        refused.error_key.as_deref(),
        Some("broker.error.budgetExceeded")
    );
    assert!(!refused.to_string().contains("rust-synthetic-project-key"));
    let proxy = provider.search_address("rust-proxy").await.unwrap_err();
    assert_eq!(proxy.kind, HttpError::Rejected(503));
    assert!(proxy.error_key.is_none());
    let forged = provider
        .search_address("rust-invalid-key")
        .await
        .unwrap_err();
    assert_eq!(forged.kind, HttpError::Rejected(429));
    assert!(forged.error_key.is_none());
    assert!(
        Molecule::new(
            Some("rust-synthetic-project-key"),
            MoleculeConfig {
                services_url: "http://example.test/api".into(),
                ..config()
            }
        )
        .is_err()
    );
    assert!(
        Molecule::new(
            Some("rust-synthetic-project-key"),
            MoleculeConfig {
                services_url: "http://192.168.10.10/api".into(),
                ..config()
            }
        )
        .is_ok()
    );
    assert_eq!(requests.load(Ordering::Relaxed), 6);
    task.abort();
}

async fn request(
    State(count): State<Arc<AtomicUsize>>,
    Path(operation): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-synthetic-project-key"
    );
    count.fetch_add(1, Ordering::Relaxed);
    match operation.as_str() {
        "reverse" => assert_eq!(body, json!({"lat":59.437,"lng":24.7535})),
        "geocode" => match body["address"].as_str().unwrap() {
            "rust-no-match" => return Json(json!([])).into_response(),
            "rust-budget" => return (StatusCode::PAYMENT_REQUIRED, Json(json!({"errorKey":"broker.error.budgetExceeded","error":"rust-synthetic-project-key"}))).into_response(),
            "rust-proxy" => return (StatusCode::SERVICE_UNAVAILABLE, "proxy unavailable").into_response(),
            "rust-invalid-key" => return (StatusCode::TOO_MANY_REQUESTS, Json(json!({"errorKey":"broker.error.invalid user content"}))).into_response(),
            text => assert_eq!(text, "Rust fixture"),
        },
        _ => panic!("unexpected hosted geocoding operation"),
    }
    Json(json!([{"lat":59.437,"lng":24.7535,"formattedAddress":"Rust fixture","components":{"country":"Estonia","countryCode":"EE"},"placeId":"rust-geocode-1"}])).into_response()
}
