use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Json, Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::NaiveDate;
use molecule_api::{
    bond::Registry,
    hotels::{Guest, HotelOffers, HotelSearch, HotelsClient},
    secrets::SecretValue,
    travel::{
        Destination, GeoLocation, SearchActivities, SearchCars, SearchTrip, TravelClient,
        TravelClientError, TravelError, TravelerCounts,
    },
};
use molecule_api_amadeus::{AmadeusConfig, AmadeusGateway, AmadeusHotels, AmadeusTravel};
use serde_json::{Value, json};
use tokio::net::TcpListener;

type Parameters = BTreeMap<String, String>;

#[derive(Default)]
struct Recorder {
    auth: AtomicUsize,
    flights: AtomicUsize,
    city_lookups: AtomicUsize,
    activity_lookups: AtomicUsize,
    groups: Mutex<Vec<Parameters>>,
}

async fn authorization(State(state): State<Arc<Recorder>>) -> Json<Value> {
    state.auth.fetch_add(1, Ordering::Relaxed);
    Json(json!({"access_token":"rust-stub-travel-access","expires_in":3600}))
}

fn assert_auth(headers: &HeaderMap) {
    assert!(
        headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| value == "Bearer rust-stub-travel-access")
    );
}

async fn hotels_by_city(headers: HeaderMap, Query(query): Query<Parameters>) -> Json<Value> {
    assert_auth(&headers);
    assert_eq!(query.get("cityCode").map(String::as_str), Some("FRA"));
    let mut rows = vec![json!({"name":"rust-missing-id"})];
    rows.extend((1..=21).map(|n|json!({
        "hotelId":format!("rust-hotel-{n:02}"),"name":format!("Rust Hotel {n:02}"),
        "iataCode":"FRA","rating":"4","geoCode":{"latitude":50.0,"longitude":8.0},
        "address":{"countryCode":"DE","cityName":"Frankfurt","lines":["Rust Str 1","North"],"postalCode":"rust-post"},
        "distance":{"value":2.5,"unit":"KM"}
    })));
    Json(json!({"data":rows}))
}

async fn hotels_by_geocode(headers: HeaderMap, Query(query): Query<Parameters>) -> Json<Value> {
    assert_auth(&headers);
    assert_eq!(query.get("latitude").map(String::as_str), Some("59.4"));
    assert_eq!(query.get("longitude").map(String::as_str), Some("24.7"));
    assert_eq!(query.get("radius").map(String::as_str), Some("5"));
    assert_eq!(query.get("ratings").map(String::as_str), Some("4,5"));
    Json(json!({"data":[{"hotelId":"rust-geo","rating":"None","address":{}}]}))
}

fn raw_offer(id: &str, amount: &str, nights: u32) -> Value {
    json!({
        "id":id,"checkInDate":"2027-01-05","checkOutDate":"2027-01-10","rateCode":"RUST",
        "guests":{"adults":2},"room":{"description":{"text":"Rust room"}},
        "price":{"total":amount,"currency":"EUR"},
        "policies":{"cancellations":[{"numberOfNights":nights}]}
    })
}

async fn offers(
    State(state): State<Arc<Recorder>>,
    headers: HeaderMap,
    Query(query): Query<Parameters>,
) -> Response {
    assert_auth(&headers);
    assert_eq!(
        query.get("checkInDate").map(String::as_str),
        Some("2027-01-05")
    );
    assert_eq!(
        query.get("checkOutDate").map(String::as_str),
        Some("2027-01-10")
    );
    let ids = query.get("hotelIds").unwrap().clone();
    state.groups.lock().unwrap().push(query);
    if matches!(ids.as_str(), "rust-hotel-21" | "rust-geo") {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let rows = ids
        .split(',')
        .map(|id| {
            json!({
                "hotel":{"hotelId":id,"name":format!("Rust {id}"),"rating":4},
                "offers":[{"id":"rust-missing-price"},
                    raw_offer(&format!("{id}-flexible"),"205.00",0),
                    raw_offer(&format!("{id}-advance"),"141.20",1)
                ]
            })
        })
        .collect::<Vec<_>>();
    Json(json!({"data":rows})).into_response()
}

async fn flights(
    State(state): State<Arc<Recorder>>,
    headers: HeaderMap,
    Query(query): Query<Parameters>,
) -> Json<Value> {
    assert_auth(&headers);
    state.flights.fetch_add(1, Ordering::Relaxed);
    assert_eq!(
        query.get("originLocationCode").map(String::as_str),
        Some("TLL")
    );
    assert_eq!(
        query.get("destinationLocationCode").map(String::as_str),
        Some("FRA")
    );
    assert_eq!(query.get("max").map(String::as_str), Some("2"));
    assert_eq!(query.get("adults").map(String::as_str), Some("2"));
    assert!(!query.contains_key("travelClass"));
    Json(json!({"data":[{
        "id":"rust-flight","price":{"total":"112.00","grandTotal":"128.00","currency":"EUR"},
        "itineraries":[{"duration":"PT2H45M","segments":[{
            "departure":{"iataCode":"TLL","at":"2027-01-05T08:40:00"},
            "arrival":{"iataCode":"FRA","at":"2027-01-05T10:25:00"},
            "carrierCode":"LH","number":"883","aircraft":{"code":"32N"}
        }]}]
    }]}))
}

async fn city(
    State(state): State<Arc<Recorder>>,
    headers: HeaderMap,
    Query(query): Query<Parameters>,
) -> Json<Value> {
    assert_auth(&headers);
    state.city_lookups.fetch_add(1, Ordering::Relaxed);
    assert_eq!(query.get("max").map(String::as_str), Some("1"));
    if query
        .get("keyword")
        .is_some_and(|keyword| keyword == "RUST_UNKNOWN")
    {
        return Json(json!({"data":[{"geoCode":{}}]}));
    }
    assert_eq!(query.get("keyword").map(String::as_str), Some("FRA"));
    Json(json!({"data":[{"geoCode":{"latitude":50.0,"longitude":8.0}}]}))
}

async fn activities(
    State(state): State<Arc<Recorder>>,
    headers: HeaderMap,
    Query(query): Query<Parameters>,
) -> Json<Value> {
    assert_auth(&headers);
    state.activity_lookups.fetch_add(1, Ordering::Relaxed);
    assert_eq!(query.get("latitude").map(String::as_str), Some("50"));
    assert_eq!(query.get("longitude").map(String::as_str), Some("8"));
    Json(json!({"data":[
        {"id":"rust-invalid","price":{"amount":"invalid","currencyCode":"EUR"}},
        {"id":"rust-tour","name":"Rust Tour","shortDescription":"Rust description",
          "geoCode":{"latitude":50.0,"longitude":8.0},"pictures":["https://images.example.test/rust.png"],
          "bookingLink":"https://vendor.example.test/rust-tour","minimumDuration":"PT2H",
          "price":{"amount":"12.50","currencyCode":"EUR"}},
        {"id":"rust-walk","name":"Rust Walk","price":{"amount":"10.00","currencyCode":"EUR"}}
    ]}))
}

async fn fixture() -> (
    Arc<AmadeusGateway>,
    Arc<Recorder>,
    tokio::task::JoinHandle<()>,
) {
    let state = Arc::new(Recorder::default());
    let app = Router::new()
        .route("/v1/security/oauth2/token", post(authorization))
        .route(
            "/v1/reference-data/locations/hotels/by-city",
            get(hotels_by_city),
        )
        .route(
            "/v1/reference-data/locations/hotels/by-geocode",
            get(hotels_by_geocode),
        )
        .route("/v3/shopping/hotel-offers", get(offers))
        .route("/v2/shopping/flight-offers", get(flights))
        .route("/v1/reference-data/locations/cities", get(city))
        .route("/v1/shopping/activities", get(activities))
        .with_state(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gateway = Arc::new(
        AmadeusGateway::new(AmadeusConfig {
            base_url: Some(format!("http://{}", listener.local_addr().unwrap())),
            client_id: Some(SecretValue::new("rust-travel")),
            client_secret: Some(SecretValue::new("rust-travel-fixture")),
            ..AmadeusConfig::default()
        })
        .unwrap(),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (gateway, state, server)
}

fn dates() -> HotelOffers {
    HotelOffers {
        check_in_date: NaiveDate::from_ymd_opt(2027, 1, 5).unwrap(),
        check_out_date: NaiveDate::from_ymd_opt(2027, 1, 10).unwrap(),
        adults: Some(2),
    }
}

#[tokio::test]
async fn amadeus_hotels_batch_enrichment_and_preserve_unpriced_inventory() {
    let (gateway, state, server) = fixture().await;
    let registry = Registry::default();
    let hotels = HotelsClient::new(&registry);
    assert!(!hotels.has_provider());
    assert_eq!(
        hotels.provider().err().unwrap().to_string(),
        "Hotels provider not configured. Bond one first using bond('hotels', provider)."
    );
    hotels
        .set_provider(Arc::new(AmadeusHotels::new(gateway)))
        .unwrap();
    assert!(hotels.has_provider());
    assert!(registry.validate_bonds().is_ok());
    let date = dates();
    let search = HotelSearch {
        city_code: Some("FRA".to_owned()),
        location: None,
        check_in_date: date.check_in_date,
        check_out_date: date.check_out_date,
        adults: date.adults,
        rooms: Some(3),
        ratings: None,
    };
    let wire = serde_json::to_value(&search).unwrap();
    assert_eq!(wire["cityCode"], "FRA");
    assert!(wire.get("location").is_none());
    assert!(wire.get("ratings").is_none());
    let rows = hotels.search_hotels(&search).await.unwrap();
    assert_eq!(rows.len(), 21);
    assert_eq!(rows[0].rating, Some(4.0));
    assert_eq!(
        rows[0].address.as_ref().unwrap().line.as_deref(),
        Some("Rust Str 1, North")
    );
    assert_eq!(rows[0].distance, Some(2.5));
    assert_eq!(rows[0].from_price.as_ref().unwrap().total, 141.20);
    assert!(rows[20].from_price.is_none());
    {
        let groups = state.groups.lock().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["hotelIds"].split(',').count(), 20);
        assert_eq!(groups[0]["roomQuantity"], "3");
        assert_eq!(groups[1]["hotelIds"], "rust-hotel-21");
    }
    let priced = hotels
        .get_hotel_offers("rust-hotel-01", &date)
        .await
        .unwrap();
    assert_eq!(priced.len(), 2);
    assert_eq!(priced[0].refundable, Some(true));
    assert_eq!(priced[1].refundable, Some(false));
    assert_eq!(priced[0].room_description.as_deref(), Some("Rust room"));
    assert_eq!(priced[0].adults, Some(2));
    let geo = hotels
        .search_hotels(&HotelSearch {
            city_code: None,
            location: Some(GeoLocation {
                lat: 59.4,
                lon: 24.7,
                radius: Some(5.0),
            }),
            ratings: Some(vec![4, 5]),
            ..search
        })
        .await
        .unwrap();
    assert_eq!(geo[0].name, "rust-geo");
    assert!(geo[0].rating.is_none());
    assert!(geo[0].address.is_none());
    assert!(matches!(
        hotels
            .book_hotel(
                "rust-offer",
                &Guest {
                    first_name: "Rust".to_owned(),
                    last_name: "Fixture".to_owned(),
                    email: "rust@example.test".to_owned(),
                    phone: None,
                }
            )
            .await
            .err(),
        Some(TravelClientError::Provider(
            TravelError::BookingNotSupported
        ))
    ));
    assert_eq!(state.auth.load(Ordering::Relaxed), 1);
    server.abort();
}

#[tokio::test]
async fn amadeus_combines_requested_trip_categories_and_limits_activity_results() {
    let (gateway, state, server) = fixture().await;
    let registry = Registry::default();
    let travel = TravelClient::new(&registry);
    assert!(!travel.has_provider());
    assert_eq!(
        travel.provider().err().unwrap().to_string(),
        "Travel provider not configured. Bond one first using bond('travel', provider)."
    );
    travel
        .set_provider(Arc::new(AmadeusTravel::new(gateway)))
        .unwrap();
    assert!(travel.has_provider());
    assert!(registry.validate_bonds().is_ok());
    let date = dates();
    let search = SearchTrip {
        origin: "TLL".to_owned(),
        destination: "FRA".to_owned(),
        departure_date: date.check_in_date,
        return_date: Some(date.check_out_date),
        travelers: Some(TravelerCounts {
            adults: date.adults,
            ..TravelerCounts::default()
        }),
        include_flights: None,
        include_hotels: None,
        include_cars: Some(true),
        include_activities: Some(true),
        max_results_per_category: Some(2),
    };
    let wire = serde_json::to_value(&search).unwrap();
    assert_eq!(wire["travelers"], json!({"adults":2}));
    assert_eq!(wire["includeActivities"], true);
    assert!(wire.get("includeFlights").is_none());
    let combined = travel.search_trip_options(&search).await.unwrap();
    assert_eq!(combined.flights[0].price.total, 128.00);
    assert!(
        !serde_json::to_value(&combined.flights[0].segments[0])
            .unwrap()
            .as_object()
            .unwrap()
            .contains_key("aircraft")
    );
    assert_eq!(combined.hotels.len(), 2);
    assert_eq!(combined.hotels[0].name, "Rust rust-hotel-01");
    assert_eq!(combined.hotels[0].refundable, Some(true));
    assert_eq!(combined.activities.len(), 2);
    assert!(combined.cars.is_empty());
    let empty = travel
        .search_trip_options(&SearchTrip {
            include_flights: Some(false),
            include_activities: None,
            return_date: None,
            ..search
        })
        .await
        .unwrap();
    assert!(empty.flights.is_empty() && empty.hotels.is_empty() && empty.activities.is_empty());
    let points = travel
        .search_activities(&SearchActivities {
            destination: Destination::Coordinates(GeoLocation {
                lat: 50.0,
                lon: 8.0,
                radius: None,
            }),
            dates: None,
            max_results: Some(1),
        })
        .await
        .unwrap();
    assert_eq!(points.len(), 1);
    assert_eq!(points[0].id, "rust-tour");
    assert_eq!(points[0].price.total, 12.50);
    assert_eq!(points[0].location.unwrap().lat, 50.0);
    let absent = travel
        .search_activities(&SearchActivities {
            destination: Destination::Code("RUST_UNKNOWN".to_owned()),
            dates: None,
            max_results: None,
        })
        .await
        .unwrap();
    assert!(absent.is_empty());
    let cars = travel
        .search_cars(&SearchCars {
            pickup_location: "FRA".to_owned(),
            pickup_date: "2027-01-05".to_owned(),
            return_date: "2027-01-10".to_owned(),
            dropoff_location: None,
            max_results: Some(2),
        })
        .await
        .unwrap();
    assert!(cars.is_empty());
    assert_eq!(state.auth.load(Ordering::Relaxed), 1);
    assert_eq!(state.flights.load(Ordering::Relaxed), 1);
    assert_eq!(state.city_lookups.load(Ordering::Relaxed), 2);
    assert_eq!(state.activity_lookups.load(Ordering::Relaxed), 2);
    server.abort();
}

#[tokio::test]
async fn amadeus_hotels_surfaces_error_envelopes_re_mints_stale_tokens_and_validates_criteria() {
    use molecule_api::{hotels::HotelsProvider, http::HttpError};
    use molecule_api_amadeus::{
        BOOKING_NOT_SUPPORTED, TOKEN_MINT_FAILED, UPSTREAM_ERROR, sanitize_error_message,
    };
    use std::time::Duration;

    assert_eq!(
        sanitize_error_message("Invalid hotel id"),
        "Invalid hotel id"
    );
    assert_eq!(
        TravelError::BookingNotSupported.code(),
        BOOKING_NOT_SUPPORTED
    );

    let mints = Arc::new(AtomicUsize::new(0));
    let offer_calls = Arc::new(AtomicUsize::new(0));
    let mints_route = mints.clone();
    let offer_calls_route = offer_calls.clone();

    let app = Router::new()
        .route(
            "/v1/security/oauth2/token",
            post(move |axum::Form(values): axum::Form<Parameters>| {
                let mints = mints_route.clone();
                async move {
                    mints.fetch_add(1, Ordering::Relaxed);
                    if values.get("client_id").map(String::as_str) == Some("bad-client") {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    if values.get("client_id").map(String::as_str) == Some("envelope-token-err") {
                        return Json(json!({
                            "errors": [{ "title": "Token mint rejected" }]
                        }))
                        .into_response();
                    }
                    Json(json!({
                        "access_token": "skew-token",
                        "expires_in": 1799,
                        "token_type": "Bearer"
                    }))
                    .into_response()
                }
            }),
        )
        .route(
            "/v1/reference-data/locations/hotels/by-city",
            get(|Query(query): Query<Parameters>| async move {
                if query.get("cityCode").map(String::as_str) == Some("EMPTY") {
                    return Json(json!({ "data": [] })).into_response();
                }
                Json(json!({
                    "errors": [{ "code": 1234, "title": "INVALID", "detail": "Bad city" }]
                }))
                .into_response()
            }),
        )
        .route(
            "/v3/shopping/hotel-offers",
            get(move |Query(query): Query<Parameters>| {
                let offer_calls = offer_calls_route.clone();
                async move {
                    offer_calls.fetch_add(1, Ordering::Relaxed);
                    match query.get("hotelIds").map(String::as_str) {
                        Some("ERR_ENVELOPE") => Json(json!({
                            "errors": [{ "code": 1234, "status": 400, "detail": "Check-in must be in the future" }]
                        }))
                        .into_response(),
                        Some("MIXED_ROWS") => Json(json!({
                            "data": [{
                                "hotel": { "hotelId": "MIXED_ROWS", "name": "Mixed" },
                                "offers": [
                                    { "id": "bad-date", "checkInDate": "not-a-date", "checkOutDate": "2027-01-10", "price": { "total": "100", "currency": "EUR" } },
                                    { "id": "empty-cancel", "checkInDate": "2027-01-05", "checkOutDate": "2027-01-10", "price": { "total": "200.00", "currency": "EUR" }, "policies": { "cancellations": [] } }
                                ]
                            }]
                        }))
                        .into_response(),
                        _ => Json(json!({ "data": [] })).into_response(),
                    }
                }
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    // Token skew equal to expires_in forces re-mint on each request.
    let skewed = AmadeusHotels::new(Arc::new(
        AmadeusGateway::new(AmadeusConfig {
            base_url: Some(base_url.clone()),
            client_id: Some(SecretValue::new("skew-client")),
            client_secret: Some(SecretValue::new("skew-secret")),
            token_skew: Duration::from_secs(1799),
            ..AmadeusConfig::default()
        })
        .unwrap(),
    ));
    let date = dates();

    // Empty reference-data skips offers call.
    let empty_hits = skewed
        .search_hotels(&HotelSearch {
            city_code: Some("EMPTY".to_owned()),
            location: None,
            check_in_date: date.check_in_date,
            check_out_date: date.check_out_date,
            adults: None,
            rooms: None,
            ratings: None,
        })
        .await
        .unwrap();
    assert!(empty_hits.is_empty());
    assert_eq!(offer_calls.load(Ordering::Relaxed), 0);

    // HTTP 200 structured errors[] envelope rejected with UPSTREAM_ERROR.
    let envelope_err = skewed
        .get_hotel_offers("ERR_ENVELOPE", &date)
        .await
        .unwrap_err();
    assert_eq!(envelope_err.code(), UPSTREAM_ERROR);
    assert_eq!(
        envelope_err,
        TravelError::Upstream(HttpError::Rejected(400))
    );

    // Malformed offer row is skipped while valid sibling with empty cancellations -> refundable: Some(true).
    let mixed = skewed.get_hotel_offers("MIXED_ROWS", &date).await.unwrap();
    assert_eq!(mixed.len(), 1);
    assert_eq!(mixed[0].offer_id, "empty-cancel");
    assert_eq!(mixed[0].refundable, Some(true));

    // Three calls with skew=1799 minted three tokens.
    assert_eq!(mints.load(Ordering::Relaxed), 3);

    // Invalid criteria validated locally without hitting upstream.
    assert_eq!(
        skewed
            .search_hotels(&HotelSearch {
                city_code: None,
                location: None,
                check_in_date: date.check_in_date,
                check_out_date: date.check_out_date,
                adults: None,
                rooms: None,
                ratings: None,
            })
            .await
            .unwrap_err(),
        TravelError::InvalidCriteria
    );
    assert_eq!(
        skewed
            .search_hotels(&HotelSearch {
                city_code: None,
                location: Some(GeoLocation {
                    lat: 91.0,
                    lon: 0.0,
                    radius: None,
                }),
                check_in_date: date.check_in_date,
                check_out_date: date.check_out_date,
                adults: None,
                rooms: None,
                ratings: None,
            })
            .await
            .unwrap_err(),
        TravelError::InvalidCriteria
    );

    // Token mint 401 and HTTP 200 errors[] produce TOKEN_MINT_FAILED without leaking secret.
    let bad = AmadeusHotels::new(Arc::new(
        AmadeusGateway::new(AmadeusConfig {
            base_url: Some(base_url.clone()),
            client_id: Some(SecretValue::new("bad-client")),
            client_secret: Some(SecretValue::new("hotels-top-secret-value")),
            ..AmadeusConfig::default()
        })
        .unwrap(),
    ));
    let auth_err = bad.get_hotel_offers("A", &date).await.unwrap_err();
    assert_eq!(auth_err.code(), TOKEN_MINT_FAILED);
    assert_eq!(auth_err, TravelError::TokenMintFailed(Some(401)));
    assert!(!auth_err.to_string().contains("hotels-top-secret-value"));

    let env_token = AmadeusHotels::new(Arc::new(
        AmadeusGateway::new(AmadeusConfig {
            base_url: Some(base_url),
            client_id: Some(SecretValue::new("envelope-token-err")),
            client_secret: Some(SecretValue::new("hotels-top-secret-value")),
            ..AmadeusConfig::default()
        })
        .unwrap(),
    ));
    assert_eq!(
        env_token.get_hotel_offers("A", &date).await.unwrap_err(),
        TravelError::TokenMintFailed(None)
    );

    server.abort();
}

#[tokio::test]
async fn amadeus_travel_propagates_upstream_errors_and_swallows_hotel_batch_errors() {
    use molecule_api::{http::HttpError, travel::TravelProvider};
    use molecule_api_amadeus::{TOKEN_MINT_FAILED, UPSTREAM_ERROR};

    let app = Router::new()
        .route(
            "/v1/security/oauth2/token",
            post(|axum::Form(values): axum::Form<Parameters>| async move {
                if values.get("client_id").map(String::as_str) == Some("bad-travel") {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                Json(json!({
                    "access_token": "travel-token",
                    "expires_in": 1799,
                    "token_type": "Bearer"
                }))
                .into_response()
            }),
        )
        .route(
            "/v2/shopping/flight-offers",
            get(|Query(query): Query<Parameters>| async move {
                if query.get("destinationLocationCode").map(String::as_str) == Some("ERR") {
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(json!({ "errors": [{ "title": "bad" }] })),
                    )
                        .into_response();
                }
                Json(json!({ "data": [] })).into_response()
            }),
        )
        .route(
            "/v1/reference-data/locations/hotels/by-city",
            get(|| async { Json(json!({ "data": [{ "hotelId": "PAR01", "name": "H1" }] })) }),
        )
        .route(
            "/v3/shopping/hotel-offers",
            get(|| async { Json(json!({ "errors": [{ "title": "no-availability" }] })) }),
        )
        .route(
            "/v1/shopping/activities",
            get(|| async {
                Json(json!({
                    "data": [
                        {
                            "id": "act-desc",
                            "name": "Fallback description",
                            "description": "Longer description",
                            "pictures": [null],
                            "price": { "amount": "20.00", "currencyCode": "EUR" }
                        },
                        {
                            "id": "act-empty-short",
                            "name": "Empty short description",
                            "shortDescription": "",
                            "description": "Should not override empty shortDescription",
                            "price": { "amount": "15.00", "currencyCode": "EUR" }
                        }
                    ]
                }))
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let travel = AmadeusTravel::new(Arc::new(
        AmadeusGateway::new(AmadeusConfig {
            base_url: Some(base_url.clone()),
            client_id: Some(SecretValue::new("travel-ok")),
            client_secret: Some(SecretValue::new("travel-secret-do-not-leak")),
            ..AmadeusConfig::default()
        })
        .unwrap(),
    ));

    let date = dates();
    // HTTP 200 errors[] on hotel-offers batch is swallowed, returning hotels: [].
    let partial = travel
        .search_trip(&SearchTrip {
            origin: "JFK".to_owned(),
            destination: "PAR".to_owned(),
            departure_date: date.check_in_date,
            return_date: Some(date.check_out_date),
            travelers: None,
            include_flights: Some(false),
            include_hotels: Some(true),
            include_cars: None,
            include_activities: None,
            max_results_per_category: None,
        })
        .await
        .unwrap();
    assert!(partial.hotels.is_empty());

    // Flight search upstream 502 propagates as UPSTREAM_ERROR without leaking secret.
    let err = travel
        .search_trip(&SearchTrip {
            origin: "JFK".to_owned(),
            destination: "ERR".to_owned(),
            departure_date: date.check_in_date,
            return_date: None,
            travelers: None,
            include_flights: Some(true),
            include_hotels: Some(false),
            include_cars: None,
            include_activities: None,
            max_results_per_category: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), UPSTREAM_ERROR);
    assert_eq!(err, TravelError::Upstream(HttpError::Rejected(502)));
    assert!(!err.to_string().contains("travel-secret-do-not-leak"));

    // Activity mapping: description fallback when shortDescription omitted, empty shortDescription -> None, null pictures[0] -> None.
    let activities = travel
        .search_activities(&SearchActivities {
            destination: Destination::Coordinates(GeoLocation {
                lat: 48.8566,
                lon: 2.3522,
                radius: None,
            }),
            dates: None,
            max_results: None,
        })
        .await
        .unwrap();
    assert_eq!(activities.len(), 2);
    assert_eq!(
        activities[0].description.as_deref(),
        Some("Longer description")
    );
    assert_eq!(activities[0].picture_url, None);
    assert_eq!(activities[1].description, None);

    // Token mint failure yields TOKEN_MINT_FAILED without leaking secret, while search_cars makes no network call.
    let bad = AmadeusTravel::new(Arc::new(
        AmadeusGateway::new(AmadeusConfig {
            base_url: Some(base_url),
            client_id: Some(SecretValue::new("bad-travel")),
            client_secret: Some(SecretValue::new("travel-secret-do-not-leak")),
            ..AmadeusConfig::default()
        })
        .unwrap(),
    ));
    let mint_err = bad
        .search_activities(&SearchActivities {
            destination: Destination::Coordinates(GeoLocation {
                lat: 48.8566,
                lon: 2.3522,
                radius: None,
            }),
            dates: None,
            max_results: None,
        })
        .await
        .unwrap_err();
    assert_eq!(mint_err.code(), TOKEN_MINT_FAILED);
    assert!(!mint_err.to_string().contains("travel-secret-do-not-leak"));
    assert!(
        bad.search_cars(&SearchCars {
            pickup_location: "CDG".to_owned(),
            pickup_date: "2027-01-05".to_owned(),
            return_date: "2027-01-10".to_owned(),
            dropoff_location: None,
            max_results: None,
        })
        .await
        .unwrap()
        .is_empty()
    );

    server.abort();
}
