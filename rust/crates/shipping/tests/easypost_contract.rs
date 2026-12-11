use std::sync::{Arc, Mutex};

use axum::{
    Router,
    body::to_bytes,
    extract::{Request, State},
    http::{Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::any,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    http::HttpError,
    shipping::{
        DistanceUnit, MassUnit, Parcel, Shipment, ShippingAddress, ShippingError, ShippingProvider,
        TrackingStatusCode,
    },
};
use molecule_api_shipping::{EasyPost, EasyPostConfig};
use serde_json::{Value, json};
use tokio::net::TcpListener;

const TEST_KEY: &str = "rust-easypost-fixture";
const SHIPMENT: &str = "rust-test-shipment";
const RECEIPT: &str = "rust-track-fixture";

#[tokio::test]
async fn easypost_quotes_buys_refunds_and_tracks_without_crossing_the_configured_origin() {
    let hits = Arc::new(Mutex::new(Vec::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v2/", listener.local_addr().unwrap());
    let app = Router::new().fallback(any(vendor)).with_state(hits.clone());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = EasyPost::new(
        TEST_KEY,
        EasyPostConfig {
            base_url: endpoint,
            ..EasyPostConfig::default()
        },
    )
    .unwrap();

    let address = ShippingAddress {
        name: Some("Rust fixture".into()),
        company: None,
        street1: "Synthetic address".into(),
        street2: None,
        city: "Fixture".into(),
        state: Some("CA".into()),
        postal_code: "00000".into(),
        country: "US".into(),
        phone: None,
        email: None,
    };
    let parcel = Parcel {
        length: 25.4,
        width: 20.32,
        height: 15.24,
        weight: 1.0,
        distance_unit: Some(DistanceUnit::Cm),
        mass_unit: Some(MassUnit::Kg),
    };
    let mut shipment = Shipment {
        from: address.clone(),
        to: address,
        parcels: Vec::new(),
        service_level: None,
        declared_value: None,
    };
    assert_eq!(
        provider.create_shipment(&shipment).await.unwrap_err(),
        ShippingError::MissingParcel
    );
    shipment.parcels = vec![parcel.clone(), parcel.clone()];
    assert_eq!(
        provider.create_shipment(&shipment).await.unwrap_err(),
        ShippingError::TooManyParcels
    );
    shipment.parcels = vec![Parcel {
        weight: f64::NAN,
        ..parcel.clone()
    }];
    assert_eq!(
        provider.create_shipment(&shipment).await.unwrap_err(),
        ShippingError::InvalidParcel
    );
    assert!(hits.lock().unwrap().is_empty());
    shipment.parcels = vec![parcel];
    assert!(
        provider
            .list_supported_carriers()
            .await
            .unwrap()
            .contains(&"amazon_mws".into())
    );
    let quote = provider.create_shipment(&shipment).await.unwrap();
    assert_eq!(quote.shipment_id, SHIPMENT);
    let rate = &quote.rates[0];
    assert_eq!(rate.carrier, "usps");
    assert_eq!(rate.amount.amount, "12.30");
    let estimate = rate.delivery_estimate.as_ref().unwrap();
    assert_eq!(estimate.business_days, Some(2));
    assert_eq!(
        estimate.latest.unwrap().date_naive().to_string(),
        "2026-12-15"
    );
    assert_eq!(provider.get_rates(&shipment).await.unwrap(), quote.rates);
    let mut missing_rate = rate.clone();
    missing_rate.rate_id = None;
    assert_eq!(
        provider
            .create_label(SHIPMENT, &missing_rate)
            .await
            .unwrap_err(),
        ShippingError::MissingRateId
    );

    let label = provider.create_label(SHIPMENT, rate).await.unwrap();
    assert_eq!(label.id, SHIPMENT);
    assert_eq!(label.tracking_number, RECEIPT);
    assert_eq!(label.label_url, "https://example.test/rust-label.pdf");
    assert_eq!(label.carrier, "ups");
    assert_eq!(label.service, "Expedited");
    assert_eq!(label.amount.unwrap().amount, "10.05");
    provider.void_label(SHIPMENT).await.unwrap();

    let tracking = provider.track_package("USPS", RECEIPT).await.unwrap();
    assert_eq!(tracking.carrier, "usps");
    assert_eq!(tracking.tracking_number, RECEIPT);
    assert_eq!(tracking.status, TrackingStatusCode::InTransit);
    assert_eq!(tracking.events[0].location.as_deref(), Some("Fixture, US"));
    assert_eq!(tracking.events[0].status, TrackingStatusCode::PreTransit);
    assert_eq!(tracking.events[1].status, TrackingStatusCode::Failure);
    assert_eq!(tracking.events[1].timestamp.timestamp(), 0);
    assert_eq!(
        tracking
            .estimated_delivery
            .unwrap()
            .latest
            .unwrap()
            .date_naive()
            .to_string(),
        "2026-12-15"
    );

    let error = provider.void_label("rust-redirect").await.unwrap_err();
    assert_eq!(error, ShippingError::Transport(HttpError::Rejected(307)));
    assert!(!error.to_string().contains(TEST_KEY));
    assert_eq!(
        hits.lock().unwrap().as_slice(),
        [
            "/v2/shipments",
            "/v2/shipments",
            "/v2/shipments/rust-test-shipment/buy",
            "/v2/shipments/rust-test-shipment/refund",
            "/v2/trackers",
            "/v2/shipments/rust-redirect/refund",
        ]
    );
    task.abort();
}

async fn vendor(State(hits): State<Arc<Mutex<Vec<String>>>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path();
    assert_eq!(parts.method, Method::POST);
    assert_eq!(
        parts.headers[header::AUTHORIZATION],
        format!("Basic {}", STANDARD.encode(format!("{TEST_KEY}:")))
    );
    hits.lock().unwrap().push(path.into());
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    let data: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    match path {
        "/v2/shipments" => {
            assert_eq!(
                data["shipment"]["parcel"],
                json!({"length":10.0,"width":8.0,"height":6.0,"weight":35.274})
            );
            assert_eq!(data["shipment"]["from_address"]["zip"], "00000");
            assert!(data["shipment"]["to_address"].get("email").is_none());
            axum::Json(json!({"id":SHIPMENT,"rates":[{"id":"rust-rate","carrier":"USPS","service":"Priority","rate":"12.30","currency":"USD","delivery_days":null,"est_delivery_days":2,"delivery_date":"2026-12-15"}]})).into_response()
        }
        "/v2/shipments/rust-test-shipment/buy" => {
            assert_eq!(data, json!({"rate":{"id":"rust-rate"}}));
            axum::Json(json!({"id":SHIPMENT,"tracking_code":RECEIPT,"selected_rate":{"carrier":"UPS","service":"Expedited","rate":"10.05","currency":"USD"},"postage_label":{"label_url":"https://example.test/rust-label.pdf"}})).into_response()
        }
        "/v2/shipments/rust-test-shipment/refund" => {
            assert!(data.is_null());
            StatusCode::NO_CONTENT.into_response()
        }
        "/v2/trackers" => {
            assert_eq!(
                data,
                json!({"tracker":{"carrier":"USPS","tracking_code":RECEIPT}})
            );
            axum::Json(json!({"carrier":"USPS","tracking_code":RECEIPT,"status":"IN_TRANSIT","est_delivery_date":"2026-12-15T01:00:00+01:00","tracking_details":[{"datetime":"2026-12-12T00:00:00Z","status":"pre_transit","message":"Rust fixture","tracking_location":{"city":"Fixture","state":"","country":"US"}},{"status":"cancelled"}]})).into_response()
        }
        "/v2/shipments/rust-redirect/refund" => (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, "/v2/forbidden")],
            TEST_KEY,
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn easypost_registers_secrets_converts_all_units_and_handles_wire_edge_cases() {
    use molecule_api::secrets::Definitions;
    use molecule_api::shipping::{MonetaryAmount, ShippingRate};

    let definitions = Definitions::default();
    EasyPost::register_secrets(&definitions);
    let secret = definitions.get("EASYPOST_API_KEY").unwrap();
    assert!(secret.required);
    assert_eq!(
        secret.help_url.as_deref(),
        Some("https://app.easypost.com/account/api-keys")
    );
    assert_eq!(secret.example.as_deref(), Some("EZAK..."));

    // Configuration validation.
    assert_eq!(
        EasyPost::new("   ", EasyPostConfig::default()).err(),
        Some(ShippingError::MissingApiKey)
    );
    assert_eq!(
        EasyPost::new(
            TEST_KEY,
            EasyPostConfig {
                base_url: "http://example.test/v2".into(),
                ..EasyPostConfig::default()
            }
        )
        .err(),
        Some(ShippingError::Transport(HttpError::InvalidConfiguration))
    );
    assert_eq!(
        EasyPost::new(
            TEST_KEY,
            EasyPostConfig {
                timeout: std::time::Duration::ZERO,
                ..EasyPostConfig::default()
            }
        )
        .err(),
        Some(ShippingError::Transport(HttpError::InvalidConfiguration))
    );

    let captured_parcels = Arc::new(Mutex::new(Vec::<Value>::new()));
    let state_parcels = captured_parcels.clone();
    let app = Router::new().fallback(any(move |request: Request| {
        let parcels = state_parcels.clone();
        async move {
            let (parts, body) = request.into_parts();
            assert_eq!(
                parts.headers[header::AUTHORIZATION],
                format!("Basic {}", STANDARD.encode(format!("{TEST_KEY}:")))
            );
            let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
            let data: Value = if bytes.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&bytes).unwrap()
            };
            match parts.uri.path() {
                "/v2/shipments" => {
                    parcels
                        .lock()
                        .unwrap()
                        .push(data["shipment"]["parcel"].clone());
                    axum::Json(json!({
                        "id": SHIPMENT,
                        "rates": [{
                            "id": "rate-1",
                            "carrier": "FedEx",
                            "service": "Ground",
                            "rate": "9.50",
                            "currency": "USD",
                            "delivery_days": 3,
                            "delivery_date": "2026-12-20 14:30:00"
                        }]
                    }))
                    .into_response()
                }
                "/v2/shipments/fallback-label/buy" => axum::Json(json!({
                    "id": "fallback-label",
                    "tracking_code": null,
                    "selected_rate": null,
                    "postage_label": null
                }))
                .into_response(),
                "/v2/shipments/bad-json/refund" => (StatusCode::OK, "not-json").into_response(),
                "/v2/shipments/http-422/refund" => (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    format!("error with {TEST_KEY}"),
                )
                    .into_response(),
                "/v2/trackers" => {
                    let code = data["tracker"]["tracking_code"].as_str().unwrap();
                    axum::Json(json!({
                        "carrier": "UPS",
                        "tracking_code": code,
                        "status": code,
                        "est_delivery_date": "2026-12-22T09:15:00+0000",
                        "tracking_details": []
                    }))
                    .into_response()
                }
                _ => StatusCode::NOT_FOUND.into_response(),
            }
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v2///", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    // Trimmed key and multiple trailing slashes on base_url.
    let provider = EasyPost::new(
        &format!("  {TEST_KEY}  "),
        EasyPostConfig {
            base_url: endpoint,
            ..EasyPostConfig::default()
        },
    )
    .unwrap();

    let address = ShippingAddress {
        name: None,
        company: Some("Rust Co".into()),
        street1: "1 Main St".into(),
        street2: None,
        city: "Fixture".into(),
        state: None,
        postal_code: "10001".into(),
        country: "US".into(),
        phone: None,
        email: None,
    };

    // Test default units (in + lb), oz, and g conversions.
    for (parcel, expected) in [
        (
            Parcel {
                length: 10.0,
                width: 6.0,
                height: 4.0,
                weight: 2.0,
                distance_unit: None,
                mass_unit: None,
            },
            json!({"length": 10.0, "width": 6.0, "height": 4.0, "weight": 32.0}),
        ),
        (
            Parcel {
                length: 5.0,
                width: 5.0,
                height: 5.0,
                weight: 12.0,
                distance_unit: Some(DistanceUnit::In),
                mass_unit: Some(MassUnit::Oz),
            },
            json!({"length": 5.0, "width": 5.0, "height": 5.0, "weight": 12.0}),
        ),
        (
            Parcel {
                length: 2.54,
                width: 2.54,
                height: 2.54,
                weight: 28.3495,
                distance_unit: Some(DistanceUnit::Cm),
                mass_unit: Some(MassUnit::G),
            },
            json!({"length": 1.0, "width": 1.0, "height": 1.0, "weight": 1.0}),
        ),
    ] {
        let quote = provider
            .create_shipment(&Shipment {
                from: address.clone(),
                to: address.clone(),
                parcels: vec![parcel],
                service_level: None,
                declared_value: None,
            })
            .await
            .unwrap();
        assert_eq!(quote.rates[0].carrier, "fedex");
        assert_eq!(captured_parcels.lock().unwrap().last().unwrap(), &expected);
    }

    // Label purchase falls back to input rate when selected_rate / postage_label / tracking_code are null.
    let fallback_rate = ShippingRate {
        carrier: "USPS".into(),
        service: "Priority".into(),
        amount: MonetaryAmount {
            amount: "8.25".into(),
            currency: "USD".into(),
        },
        delivery_estimate: None,
        rate_id: Some("rate-1".into()),
    };
    let bought = provider
        .create_label("fallback-label", &fallback_rate)
        .await
        .unwrap();
    assert_eq!(bought.carrier, "usps");
    assert_eq!(bought.service, "Priority");
    assert_eq!(bought.tracking_number, "");
    assert_eq!(bought.label_url, "");
    assert_eq!(bought.amount.unwrap().amount, "8.25");

    // All 8 tracking status codes + compact +0000 timestamp.
    for (raw, expected) in [
        ("pre_transit", TrackingStatusCode::PreTransit),
        ("in_transit", TrackingStatusCode::InTransit),
        ("out_for_delivery", TrackingStatusCode::OutForDelivery),
        ("delivered", TrackingStatusCode::Delivered),
        (
            "available_for_pickup",
            TrackingStatusCode::AvailableForPickup,
        ),
        ("return_to_sender", TrackingStatusCode::ReturnToSender),
        ("error", TrackingStatusCode::Failure),
        ("unrecognized_status", TrackingStatusCode::Unknown),
    ] {
        let tracked = provider.track_package("ups", raw).await.unwrap();
        assert_eq!(tracked.status, expected);
        assert!(tracked.estimated_delivery.unwrap().latest.is_some());
    }

    // Invalid JSON and HTTP error redaction.
    assert_eq!(
        provider.void_label("bad-json").await.unwrap_err(),
        ShippingError::Transport(HttpError::InvalidResponse)
    );
    let err = provider.void_label("http-422").await.unwrap_err();
    assert_eq!(err, ShippingError::Transport(HttpError::Rejected(422)));
    assert!(!err.to_string().contains(TEST_KEY));
    assert_eq!(
        provider.void_label("..").await.unwrap_err(),
        ShippingError::Transport(HttpError::InvalidRequest)
    );

    server.abort();
}
