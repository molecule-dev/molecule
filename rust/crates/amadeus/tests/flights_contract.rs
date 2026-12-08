use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Form, Json, Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::NaiveDate;
use molecule_api::{
    bond::{Configure, Registry},
    flights::{CabinClass, FlightsClient, FlightsProvider, SearchFlights, TravelerType},
    http::HttpError,
    secrets::SecretValue,
    travel::{TravelClientError, TravelError},
};
use molecule_api_amadeus::{AmadeusConfig, AmadeusFlights, AmadeusGateway};
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[derive(Clone, Default)]
struct Recorder {
    tokens: Arc<AtomicUsize>,
    pricing: Arc<AtomicUsize>,
}

async fn token(
    State(recorder): State<Recorder>,
    Form(values): Form<BTreeMap<String, String>>,
) -> Response {
    recorder.tokens.fetch_add(1, Ordering::Relaxed);
    if values
        .get("client_id")
        .is_some_and(|id| id == "rust-throttled")
    {
        return (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "3")]).into_response();
    }
    assert!(
        values
            .get("grant_type")
            .is_some_and(|value| value == "client_credentials")
    );
    assert!(
        values
            .get("client_id")
            .is_some_and(|value| value == "rust-app")
    );
    assert!(
        values
            .get("client_secret")
            .is_some_and(|value| value == "rust-fixture-secret")
    );
    Json(json!({"access_token":"rust-fixture-access","expires_in":3600,"token_type":"Bearer"}))
        .into_response()
}

fn offer(id: &str, grand: &str) -> Value {
    json!({
        "type":"flight-offer","id":id,"rust-extra":{"mustBeReplayed":true},
        "itineraries":[
            {"duration":"PT2H45M","segments":[{
                "departure":{"iataCode":"TLL","at":"2027-01-05T08:40:00","terminal":"1"},
                "arrival":{"iataCode":"FRA","at":"2027-01-05T10:25:00"},
                "carrierCode":"LH","number":"883","aircraft":{"code":"32N"},"duration":"PT2H45M"
            }]},
            {"duration":"PT3H15M","segments":[]}
        ],
        "price":{"total":"99.00","grandTotal":grand,"currency":"EUR"},
        "travelerPricings":[{"travelerId":"1","travelerType":"CHILD","price":{"total":"25.50"},
            "fareDetailsBySegment":[{"cabin":"BUSINESS"},{"cabin":"ECONOMY"}]}]
    })
}

fn authorized(headers: &HeaderMap) {
    assert!(
        headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| value == "Bearer rust-fixture-access")
    );
}

async fn search(headers: HeaderMap, Query(values): Query<BTreeMap<String, String>>) -> Response {
    authorized(&headers);
    if values
        .get("originLocationCode")
        .is_some_and(|origin| origin == "RUST_LIMIT")
    {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "7.5")],
        )
            .into_response();
    }
    assert_eq!(
        values.get("originLocationCode").map(String::as_str),
        Some("TLL")
    );
    assert_eq!(
        values.get("destinationLocationCode").map(String::as_str),
        Some("FRA")
    );
    assert_eq!(
        values.get("departureDate").map(String::as_str),
        Some("2027-01-05")
    );
    assert_eq!(
        values.get("returnDate").map(String::as_str),
        Some("2027-01-10")
    );
    assert_eq!(
        values.get("travelClass").map(String::as_str),
        Some("PREMIUM_ECONOMY")
    );
    assert_eq!(values.get("nonStop").map(String::as_str), Some("false"));
    assert_eq!(values.get("adults").map(String::as_str), Some("1"));
    assert_eq!(values.get("children").map(String::as_str), Some("1"));
    assert_eq!(values.get("max").map(String::as_str), Some("20"));
    assert!(!values.contains_key("infants"));
    Json(json!({"data":[offer("rust-old","102.50"),offer("rust-current","122.50")]}))
        .into_response()
}

async fn price(
    State(recorder): State<Recorder>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    authorized(&headers);
    recorder.pricing.fetch_add(1, Ordering::Relaxed);
    assert_eq!(body["data"]["type"], "flight-offers-pricing");
    let cached = &body["data"]["flightOffers"][0];
    assert_eq!(cached["id"], "rust-current");
    assert_eq!(cached["price"]["grandTotal"], "122.50");
    assert_eq!(cached["rust-extra"]["mustBeReplayed"], true);
    Json(
        json!({"data":{"type":"flight-offers-pricing","flightOffers":[offer("rust-current","129.50")]}}),
    )
}

async fn fixture() -> (String, Recorder, tokio::task::JoinHandle<()>) {
    let recorder = Recorder::default();
    let app = Router::new()
        .route("/v1/security/oauth2/token", post(token))
        .route("/v2/shopping/flight-offers", get(search))
        .route("/v1/shopping/flight-offers/pricing", post(price))
        .with_state(recorder.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base_url, recorder, server)
}

fn options() -> SearchFlights {
    SearchFlights {
        origin: "TLL".to_owned(),
        destination: "FRA".to_owned(),
        departure_date: NaiveDate::from_ymd_opt(2027, 1, 5).unwrap(),
        return_date: NaiveDate::from_ymd_opt(2027, 1, 10),
        adults: None,
        children: Some(1),
        infants: Some(0),
        cabin: Some(CabinClass::PremiumEconomy),
        max_results: Some(20),
    }
}

fn config(base_url: String, id: Option<&str>) -> AmadeusConfig {
    AmadeusConfig {
        base_url: Some(base_url),
        client_id: id.map(SecretValue::new),
        client_secret: id.map(|_| SecretValue::new("rust-fixture-secret")),
        ..AmadeusConfig::default()
    }
}

#[tokio::test]
async fn amadeus_flights_cache_access_token_and_reprice_original_offer() {
    let (base, recorder, server) = fixture().await;
    let gateway = Arc::new(AmadeusGateway::new(config(base, Some("rust-app"))).unwrap());
    let registry = Registry::default();
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    let flights = FlightsClient::new(&registry);
    assert!(!flights.has_provider());
    assert_eq!(
        flights
            .get_offer("rust-unknown")
            .await
            .unwrap_err()
            .to_string(),
        "Flights provider not configured. Bond one first using bond('flights', provider)."
    );
    let provider = Arc::new(AmadeusFlights::with_capacity(gateway, 1));
    flights.set_provider(provider.clone()).unwrap();
    assert!(flights.set_provider(provider).is_err());
    assert!(flights.has_provider());
    assert!(!FlightsClient::new(&Registry::default()).has_provider());
    assert!(registry.validate_bonds().is_ok());
    assert!(matches!(
        flights.get_offer("rust-unknown").await,
        Err(TravelClientError::Provider(TravelError::UnknownOffer))
    ));
    assert_eq!(recorder.tokens.load(Ordering::Relaxed), 0);
    let options = options();
    let wire = serde_json::to_value(&options).unwrap();
    assert_eq!(wire["cabin"], "premium-economy");
    assert_eq!(wire["infants"], 0);
    assert!(wire.get("adults").is_none());
    let (one, two) = tokio::join!(
        flights.search_flights(&options),
        flights.search_flights(&options)
    );
    let offers = one.unwrap();
    assert_eq!(two.unwrap(), offers);
    assert_eq!(offers[1].id, "rust-current");
    assert_eq!(offers[1].duration, "PT6H");
    assert_eq!(offers[1].segments[0].aircraft.as_deref(), Some("32N"));
    assert_eq!(offers[1].segments[0].arrival.terminal, None);
    assert_eq!(offers[1].price, 122.50);
    assert!(matches!(
        flights.price_offer("rust-old").await,
        Err(TravelClientError::Provider(TravelError::UnknownOffer))
    ));
    let detail = flights.get_offer("rust-current").await.unwrap();
    assert_eq!(detail.offer.price, 129.50);
    let travelers = detail.traveler_pricings.as_ref().unwrap();
    assert_eq!(travelers[0].traveler_type, TravelerType::Child);
    assert_eq!(travelers[0].cabin, None);
    assert_eq!(travelers[0].price, 25.50);
    let priced = flights.price_offer("rust-current").await.unwrap();
    assert_eq!(priced.price, 129.50);
    assert_eq!(priced.offer_id, "rust-current");
    let wire = serde_json::to_value(&priced).unwrap();
    let priced_at = wire["pricedAt"].as_str().unwrap();
    assert!(priced_at.ends_with('Z'));
    assert_eq!(priced_at.len(), 24);
    assert_eq!(recorder.tokens.load(Ordering::Relaxed), 1);
    assert_eq!(recorder.pricing.load(Ordering::Relaxed), 2);
    server.abort();
}

#[tokio::test]
async fn amadeus_flights_preserve_missing_credentials_and_rate_limit_categories() {
    let (base, recorder, server) = fixture().await;
    let missing = AmadeusFlights::new(Arc::new(
        AmadeusGateway::new(config(base.clone(), None)).unwrap(),
    ));
    assert_eq!(
        missing.search_flights(&options()).await,
        Err(TravelError::MissingCredentials)
    );
    assert_eq!(recorder.tokens.load(Ordering::Relaxed), 0);
    let limited = AmadeusFlights::new(Arc::new(
        AmadeusGateway::new(config(base.clone(), Some("rust-throttled"))).unwrap(),
    ));
    assert_eq!(
        limited.search_flights(&options()).await,
        Err(TravelError::RateLimited {
            retry_after_seconds: Some(3)
        })
    );
    let valid = AmadeusFlights::new(Arc::new(
        AmadeusGateway::new(config(base, Some("rust-app"))).unwrap(),
    ));
    let mut reduced = options();
    reduced.origin = "RUST_LIMIT".to_owned();
    assert_eq!(
        valid.search_flights(&reduced).await,
        Err(TravelError::RateLimited {
            retry_after_seconds: Some(7)
        })
    );
    let unsafe_endpoint =
        AmadeusGateway::new(config("http://example.test".to_owned(), Some("rust-app")));
    assert!(matches!(
        unsafe_endpoint,
        Err(TravelError::Upstream(HttpError::InvalidConfiguration))
    ));
    server.abort();
}
