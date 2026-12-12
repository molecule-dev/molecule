use std::{process::Command, time::Duration};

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
    secrets::Definitions,
};
use molecule_api_geolocation_open::{
    DEFAULT_SERVICES_URL, MOLECULE_MAX_ADDRESS_CHARS, Molecule, MoleculeConfig,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

async fn fixture() -> (
    MoleculeConfig,
    mpsc::UnboundedReceiver<Value>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, requests) = mpsc::unbounded_channel();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let services_url = format!(
        "http://{}/api/v1/services///",
        listener.local_addr().unwrap()
    );
    let app = Router::new()
        .route("/api/v1/services/geocoding/{operation}", post(request))
        .with_state(observed);
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (
        MoleculeConfig {
            services_url,
            ..MoleculeConfig::default()
        },
        requests,
        task,
    )
}

#[tokio::test]
async fn hosted_geocoding_validates_inputs_and_preserves_service_owned_failure_keys() {
    let (fixture, requests, task) = fixture().await;
    let config = || MoleculeConfig {
        services_url: fixture.services_url.clone(),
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
    assert!(requests.is_empty());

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
    assert_eq!(requests.len(), 6);
    task.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule geolocation provider"]
async fn hosted_geocoding_matches_published_wire_coordinates_distance_and_setup() {
    let (config, mut observed, task) = fixture().await;
    let endpoint = config.services_url.clone();
    let module = std::env::var_os("MOLECULE_TEST_MOLECULE_GEOLOCATION_JS_MODULE").unwrap();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/molecule-reference.mjs"
            ))
            .arg(module)
            .arg(endpoint)
            .env_remove("MOLECULE_API_KEY")
            .env_remove("MOLECULE_SERVICES_URL")
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let definitions = Definitions::default();
    Molecule::register_secrets(&definitions);
    let key = definitions.get("MOLECULE_API_KEY").unwrap();
    assert_eq!(
        reference["setup"],
        json!({
            "name": "molecule", "base": DEFAULT_SERVICES_URL,
            "limits": {"maxAddressChars": MOLECULE_MAX_ADDRESS_CHARS, "maxLat": 90, "maxLng": 180},
            "secret": {"key": key.key, "required": key.required, "description": key.description,
                       "helpUrl": key.help_url, "example": key.example}
        })
    );
    for entry in reference["endpoints"].as_array().unwrap() {
        let endpoint = entry[0].as_str().unwrap();
        assert_eq!(
            Molecule::new(
                Some("rust-synthetic-project-key"),
                MoleculeConfig {
                    services_url: endpoint.to_owned(),
                    ..MoleculeConfig::default()
                }
            )
            .is_ok(),
            entry[1].as_bool().unwrap(),
            "{endpoint}"
        );
    }
    let provider = Molecule::new(
        Some("rust-synthetic-project-key"),
        MoleculeConfig {
            services_url: config.services_url.clone(),
            ..MoleculeConfig::default()
        },
    )
    .unwrap();
    let unconfigured = Molecule::new(
        None,
        MoleculeConfig {
            services_url: config.services_url.clone(),
            ..MoleculeConfig::default()
        },
    )
    .unwrap();
    let point = LatLng {
        lat: 59.437,
        lng: 24.7535,
    };
    let destination = LatLng {
        lat: 59.3293,
        lng: 18.0686,
    };
    for (index, unit) in [DistanceUnit::Km, DistanceUnit::Mi].into_iter().enumerate() {
        let expected = reference["distances"][index].as_f64().unwrap();
        assert!((provider.distance(point, destination, unit) - expected).abs() < 1e-9);
    }
    assert!(!provider.capabilities().autocomplete && !provider.capabilities().timezone);
    let results = [
        provider.geocode("Rust fixture").await.unwrap(),
        provider.reverse_geocode(point).await.unwrap(),
        provider.geocode("rust-no-match").await.unwrap(),
        provider.geocode(&"🌍".repeat(150)).await.unwrap(),
        provider.geocode("\u{0085}").await.unwrap(),
    ];
    assert_eq!(json!(results), reference["results"]);
    let errors = [
        unconfigured
            .search_address("Rust fixture")
            .await
            .unwrap_err(),
        provider.search_address("\u{feff} \t").await.unwrap_err(),
        provider
            .search_address(&"🌍".repeat(151))
            .await
            .unwrap_err(),
        provider
            .search_coordinates(LatLng {
                lat: 90.0001,
                lng: 5.0,
            })
            .await
            .unwrap_err(),
        provider
            .search_coordinates(LatLng {
                lat: 10.0,
                lng: f64::INFINITY,
            })
            .await
            .unwrap_err(),
        provider.search_address("rust-budget").await.unwrap_err(),
        provider.search_address("rust-proxy").await.unwrap_err(),
        provider
            .search_address("rust-invalid-key")
            .await
            .unwrap_err(),
    ];
    let failures: Vec<_> = errors
        .into_iter()
        .map(|error| {
            let HttpError::Rejected(status) = error.kind else {
                panic!("expected a service refusal")
            };
            assert!(!format!("{error:?}").contains("rust-synthetic-project-key"));
            json!([status, error.error_key])
        })
        .collect();
    assert_eq!(json!(failures), reference["failures"]);
    let limited = Molecule::new(
        Some("rust-synthetic-project-key"),
        MoleculeConfig {
            timeout: Duration::from_millis(150),
            ..config
        },
    )
    .unwrap();
    assert_eq!(
        limited.search_address("rust-slow").await.unwrap_err().kind,
        HttpError::TimedOut
    );
    assert_eq!(reference["timedOut"], true);
    let mut wire = Vec::new();
    while let Ok(request) = observed.try_recv() {
        wire.push(request);
    }
    assert_eq!(wire.len(), 18);
    assert_eq!(wire[..9], wire[9..]);
    task.abort();
}

async fn request(
    State(observed): State<mpsc::UnboundedSender<Value>>,
    Path(operation): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-synthetic-project-key"
    );
    observed
        .send(json!([
            operation,
            headers[header::AUTHORIZATION].to_str().unwrap(),
            body
        ]))
        .unwrap();
    match operation.as_str() {
        "reverse" => assert_eq!(body, json!({"lat":59.437,"lng":24.7535})),
        "geocode" => match body["address"].as_str().unwrap() {
            "rust-no-match" => return Json(json!([])).into_response(),
            "rust-budget" => return (StatusCode::PAYMENT_REQUIRED, Json(json!({"errorKey":"broker.error.budgetExceeded","error":"rust-synthetic-project-key"}))).into_response(),
            "rust-proxy" => return (StatusCode::SERVICE_UNAVAILABLE, "proxy unavailable").into_response(),
            "rust-invalid-key" => return (StatusCode::TOO_MANY_REQUESTS, Json(json!({"errorKey":"broker.error.invalid user content"}))).into_response(),
            "rust-slow" => tokio::time::sleep(Duration::from_millis(500)).await,
            "\u{0085}" => (),
            text if text == "🌍".repeat(150) => (),
            text => assert_eq!(text, "Rust fixture"),
        },
        _ => panic!("unexpected hosted geocoding operation"),
    }
    Json(json!([{"lat":59.437,"lng":24.7535,"formattedAddress":"Rust fixture","components":{"country":"Estonia","countryCode":"EE"},"placeId":"rust-geocode-1"}])).into_response()
}
