use std::sync::Arc;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    http::HttpError,
    shipping::{SHIPPING, Shipment, ShippingError, ShippingProvider, TrackingStatusCode},
};
use molecule_api_shipping::{Shippo, ShippoConfig};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};

struct Call {
    method: Method,
    path: String,
    headers: HeaderMap,
    body: Value,
}

async fn vendor(
    State(observed): State<mpsc::UnboundedSender<Call>>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let path = uri.path();
    let body: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    let reply = match path {
        "/wire/shipments/" => Json(json!({
            "object_id":"rust-shipment",
            "rates":[
                {"object_id":"rust-first-rate","provider":"UPS","servicelevel":{"name":"Ground","token":"ground"},"amount":"4.50","currency":"USD","estimated_days":0},
                {"object_id":"rust-second-rate","provider":"USPS","servicelevel":{"token":"priority"},"amount":"12.01","currency":"USD","estimated_days":null}
            ]
        })).into_response(),
        "/wire/transactions/" if body["rate"] == "rust-rejected-rate" => Json(json!({
            "object_id":"rust-denied-label","status":"ERROR","messages":[{"text":"rust-synthetic-credential"}]
        })).into_response(),
        "/wire/transactions/" => Json(json!({
            "object_id":"rust-label","status":"success","tracking_number":"rust-tracking","label_url":"https://example.test/rust-label.pdf"
        })).into_response(),
        "/wire/refunds/" => (StatusCode::ACCEPTED, Json(json!({"status":"QUEUED"}))).into_response(),
        "/wire/tracks/usps/rust%2Ftrack%20%3F" => Json(json!({
            "carrier":"USPS","tracking_number":"rust/track ?","tracking_status":{"status":"out_for_delivery"},
            "tracking_history":[
                {"status":"PRE_TRANSIT","location":{"city":"","state":"CA","country":"US","zip":"12345"}},
                {"status":"TRANSIT","status_details":"Departed","status_date":"2026-01-02T03:04:05-05:00"},
                {"status":"UNRECOGNIZED","status_details":"Custom"}
            ],
            "eta":"2026-01-03"
        })).into_response(),
        _ => (StatusCode::FORBIDDEN, "rust-synthetic-credential").into_response(),
    };
    observed
        .send(Call {
            method,
            path: path.to_owned(),
            headers,
            body,
        })
        .unwrap();
    reply
}

async fn fixture() -> (
    Arc<dyn ShippingProvider>,
    mpsc::UnboundedReceiver<Call>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, calls) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/wire/shipments/", post(vendor))
        .route("/wire/transactions/", post(vendor))
        .route("/wire/refunds/", post(vendor))
        .route("/wire/tracks/{carrier}/{number}", get(vendor))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/wire/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let registry = Registry::default();
    assert!(registry.get(SHIPPING).is_none());
    registry.bond(
        SHIPPING,
        Arc::new(
            Shippo::new(
                "rust-shippo-fixture",
                ShippoConfig {
                    base_url,
                    ..ShippoConfig::default()
                },
            )
            .unwrap(),
        ),
    );
    (registry.require(SHIPPING).unwrap(), calls, server)
}

fn shipment() -> Shipment {
    serde_json::from_value(json!({
        "from":{"name":"Rust Sender","street1":"1 Test Avenue","city":"Test","state":"CA","postalCode":"12345","country":"US"},
        "to":{"street1":"2 Test Avenue","street2":"Suite 1","city":"Fixture","postalCode":"23456","country":"US"},
        "parcels":[
            {"length":2.5,"width":3,"height":4,"weight":0.5},
            {"length":10,"width":11,"height":12,"weight":750,"distanceUnit":"cm","massUnit":"g"}
        ]
    })).unwrap()
}

#[tokio::test]
async fn shippo_quotes_all_parcels_and_preserves_handles_for_purchase_and_refund() {
    let (provider, mut calls, server) = fixture().await;
    assert_eq!(
        provider.list_supported_carriers().await.unwrap(),
        [
            "usps",
            "ups",
            "fedex",
            "dhl_express",
            "dhl_ecommerce",
            "canada_post",
            "royal_mail",
            "australia_post",
            "aramex",
            "on_trac",
            "lasership",
            "purolator"
        ]
    );
    let shipment = shipment();
    let quote = provider.create_shipment(&shipment).await.unwrap();
    assert_eq!(
        serde_json::to_value(&quote).unwrap(),
        json!({
            "shipmentId":"rust-shipment",
            "rates":[
                {"carrier":"ups","service":"Ground","amount":{"amount":"4.50","currency":"USD"},"rateId":"rust-first-rate","deliveryEstimate":{"businessDays":0}},
                {"carrier":"usps","service":"priority","amount":{"amount":"12.01","currency":"USD"},"rateId":"rust-second-rate"}
            ]
        })
    );
    let request = calls.try_recv().unwrap();
    assert_eq!(request.method, Method::POST);
    assert_eq!(request.path, "/wire/shipments/");
    assert_eq!(
        request.headers[header::AUTHORIZATION],
        "ShippoToken rust-shippo-fixture"
    );
    assert_eq!(request.headers[header::ACCEPT], "application/json");
    assert_eq!(request.headers[header::CONTENT_TYPE], "application/json");
    assert_eq!(
        request.body,
        json!({
            "address_from":{"name":"Rust Sender","street1":"1 Test Avenue","city":"Test","state":"CA","zip":"12345","country":"US"},
            "address_to":{"street1":"2 Test Avenue","street2":"Suite 1","city":"Fixture","zip":"23456","country":"US"},
            "parcels":[
                {"length":"2.5","width":"3","height":"4","weight":"0.5","distance_unit":"in","mass_unit":"lb"},
                {"length":"10","width":"11","height":"12","weight":"750","distance_unit":"cm","mass_unit":"g"}
            ],
            "async":false
        })
    );
    assert_eq!(provider.get_rates(&shipment).await.unwrap(), quote.rates);
    assert_eq!(calls.try_recv().unwrap().path, "/wire/shipments/");
    let label = provider
        .create_label(&quote.shipment_id, &quote.rates[0])
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&label).unwrap(),
        json!({
            "id":"rust-label","labelUrl":"https://example.test/rust-label.pdf","trackingNumber":"rust-tracking",
            "carrier":"ups","service":"Ground","amount":{"amount":"4.50","currency":"USD"}
        })
    );
    let request = calls.try_recv().unwrap();
    assert_eq!(request.path, "/wire/transactions/");
    assert_eq!(
        request.body,
        json!({"rate":"rust-first-rate","label_file_type":"PDF","async":false})
    );
    provider.void_label(&label.id).await.unwrap();
    let request = calls.try_recv().unwrap();
    assert_eq!(request.path, "/wire/refunds/");
    assert_eq!(
        request.body,
        json!({"transaction":"rust-label","async":false})
    );
    let mut missing = shipment;
    missing.parcels.clear();
    assert_eq!(
        provider.create_shipment(&missing).await.unwrap_err(),
        ShippingError::MissingParcel
    );
    let mut rate = quote.rates[0].clone();
    rate.rate_id = None;
    assert_eq!(
        provider
            .create_label("rust-shipment", &rate)
            .await
            .unwrap_err(),
        ShippingError::MissingRateId
    );
    assert!(calls.try_recv().is_err());
    rate.rate_id = Some("rust-rejected-rate".to_owned());
    let error = provider
        .create_label("rust-shipment", &rate)
        .await
        .unwrap_err();
    assert_eq!(error, ShippingError::RejectedTransaction);
    assert!(!format!("{error:?}").contains("rust-synthetic-credential"));
    assert_eq!(calls.try_recv().unwrap().path, "/wire/transactions/");
    server.abort();
}

#[tokio::test]
async fn shippo_tracking_encodes_both_handles_and_normalizes_wire_history() {
    let (provider, mut calls, server) = fixture().await;
    let tracking = provider
        .track_package("USPS", "rust/track ?")
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(tracking).unwrap(),
        json!({
            "carrier":"usps","trackingNumber":"rust/track ?","status":"out_for_delivery",
            "events":[
                {"timestamp":"1970-01-01T00:00:00.000Z","status":"pre_transit","description":"","location":"CA, US"},
                {"timestamp":"2026-01-02T08:04:05.000Z","status":"in_transit","description":"Departed"},
                {"timestamp":"1970-01-01T00:00:00.000Z","status":"unknown","description":"Custom"}
            ],
            "estimatedDelivery":{"latest":"2026-01-03T00:00:00.000Z"}
        })
    );
    let request = calls.try_recv().unwrap();
    assert_eq!(request.method, Method::GET);
    assert_eq!(request.path, "/wire/tracks/usps/rust%2Ftrack%20%3F");
    assert_eq!(request.body, Value::Null);
    let error = provider
        .track_package("US/PS", "rust-forbidden")
        .await
        .unwrap_err();
    assert_eq!(error, ShippingError::Transport(HttpError::Rejected(403)));
    assert!(!format!("{error:?}").contains("rust-synthetic-credential"));
    assert_eq!(
        calls.try_recv().unwrap().path,
        "/wire/tracks/us%2Fps/rust-forbidden"
    );
    server.abort();
}

#[tokio::test]
#[ignore = "requires an explicitly configured Shippo sandbox token"]
async fn shippo_live_tracks_the_documented_sandbox_fixture() {
    let key =
        std::env::var("SHIPPO_API_KEY").expect("Shippo sandbox credential must be configured");
    assert!(
        key.starts_with("shippo_test_"),
        "Shippo test requires a sandbox credential"
    );
    let provider = Shippo::new(&key, ShippoConfig::default()).unwrap();
    let status = provider
        .track_package("shippo", "SHIPPO_TRANSIT")
        .await
        .unwrap();
    assert_eq!(status.status, TrackingStatusCode::InTransit);
    assert!(!status.events.is_empty());
}
