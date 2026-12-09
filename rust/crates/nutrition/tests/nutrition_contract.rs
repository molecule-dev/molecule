use std::{
    collections::BTreeMap,
    num::NonZeroU32,
    sync::Arc,
    time::{Duration, SystemTime},
};

use axum::{
    Json, Router,
    extract::Request,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use molecule_api::{
    bond::{Configure, Registry},
    http::HttpError,
    nutrition::{
        NutritionClient, NutritionClientError, NutritionError, SearchOptions, Unit, provider,
    },
};
use molecule_api_nutrition_open_food_facts::{OpenFoodFacts, Options, RATE_LIMITED};
use serde_json::{Value, json};
use tokio::net::TcpListener;

fn item() -> Value {
    json!({
        "code": "rust-fixture/id",
        "_id": "other-identifier",
        "product_name": "\u{feff} ",
        "product_name_en": "Rust fixture drink",
        "brands": " Rust brand, other ",
        "ingredients_text_en": "rust synthetic ingredients",
        "image_front_url": "https://example.invalid/rust-front.jpg",
        "image_url": "https://example.invalid/rust-other.jpg",
        "quantity":"250 ml",
        "serving_quantity":"125",
        "serving_size":" half bottle ",
        "nutriments": {
            "energy-kcal_100g": 42,
            "energy_100g": 200,
            "sugars_100g": "4.5",
            "fiber_100g": "0x2",
            "fat_100g": 0,
            "salt_100g": 0.5,
            "sodium_serving": 0.04,
            "salt_serving": 0.9,
        }
    })
}

async fn off(request: Request) -> Response {
    assert_eq!(
        request.headers()[header::USER_AGENT],
        "RustNutritionFixture/1.0"
    );
    assert_eq!(request.headers()[header::ACCEPT], "application/json");
    assert_eq!(request.method(), "GET");
    match request.uri().path() {
        "/cgi/search.pl" => {
            let query: BTreeMap<String, String> =
                url::form_urlencoded::parse(request.uri().query().unwrap().as_bytes())
                    .into_owned()
                    .collect();
            assert_eq!(query["search_terms"], "rust téa & milk");
            assert_eq!(query["json"], "1");
            assert_eq!(query["page"], "3");
            assert_eq!(query["page_size"], "4");
            let fields = query["fields"].split(',').collect::<Vec<_>>();
            assert_eq!(fields.len(), 14);
            assert!(fields.contains(&"nutriments"));
            Json(json!({ "products": [
                item(),
                {
                    "_id": "rust-no-barcode",
                    "product_name": "Rust solid example",
                    "serving_quantity": 100,
                    "nutriments": { "proteins_100g": 7 }
                }
            ] }))
            .into_response()
        }
        "/api/v2/product/rust-fixture%2Fid.json" => {
            Json(json!({ "status": 1.0, "product": item() })).into_response()
        }
        "/api/v2/product/rust-missing.json" => Json(json!({ "status": 0 })).into_response(),
        "/api/v2/product/rust-unrecognized-status.json" => {
            Json(json!({ "status": "1", "product": item() })).into_response()
        }
        "/api/v2/product/.json" => Json(json!({})).into_response(),
        "/api/v2/product/rust-throttled.json" => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "3.9")],
            "rust-private",
        )
            .into_response(),
        "/api/v2/product/rust-retry-date.json" => {
            let future = httpdate::fmt_http_date(SystemTime::now() + Duration::from_secs(6));
            (
                StatusCode::TOO_MANY_REQUESTS,
                [(header::RETRY_AFTER, future)],
            )
                .into_response()
        }
        "/api/v2/product/rust-retry-prefixed.json" => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "0xA")],
        )
            .into_response(),
        "/api/v2/product/rust-retry-missing.json" => StatusCode::TOO_MANY_REQUESTS.into_response(),
        _ => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

#[tokio::test]
async fn open_food_facts_normalizes_products_and_preserves_retry_after() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let fixture = tokio::spawn(async move {
        axum::serve(listener, Router::new().fallback(off))
            .await
            .unwrap();
    });
    let bond = Arc::new(
        OpenFoodFacts::new(Options {
            endpoint,
            user_agent: "RustNutritionFixture/1.0".to_owned(),
            ..Options::default()
        })
        .unwrap(),
    );
    let registry = Registry::default();
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    let catalog = NutritionClient::new(&registry);
    assert!(provider(&registry).is_err());
    assert!(!catalog.has_provider());
    assert!(registry.validate_bonds().is_err());
    let missing = catalog.get_food("rust-missing").await.unwrap_err();
    assert!(matches!(
        missing,
        NutritionClientError::NotConfigured { .. }
    ));
    assert_eq!(
        missing.to_string(),
        "Nutrition-database provider not configured. Bond one first using bond('nutrition-database', provider)."
    );
    catalog.set_provider(bond.clone()).unwrap();
    assert!(catalog.set_provider(bond).is_err());
    assert!(catalog.has_provider());
    assert!(registry.validate_bonds().is_ok());
    assert!(!NutritionClient::new(&Registry::default()).has_provider());
    let options = SearchOptions {
        limit: NonZeroU32::new(4),
        page: NonZeroU32::new(3),
    };
    assert_eq!(
        serde_json::to_value(options).unwrap(),
        json!({"limit":4,"page":3})
    );
    let records = catalog
        .search_food("rust téa & milk", options)
        .await
        .unwrap();
    let drink = &records[0];
    assert_eq!(drink.id, "rust-fixture/id");
    assert_eq!(drink.name, "Rust fixture drink");
    assert_eq!(drink.brand.as_deref(), Some("Rust brand"));
    assert_eq!(drink.source, "open-food-facts");
    assert_eq!(drink.ingredients_text, "rust synthetic ingredients");
    assert_eq!(
        drink.image_url.as_deref(),
        Some("https://example.invalid/rust-front.jpg")
    );
    assert_eq!(drink.nutrition.reference_unit, Unit::Ml);
    assert_eq!(drink.nutrition.calories, Some(42.0));
    assert_eq!(drink.nutrition.fat, Some(0.0));
    assert_eq!(drink.nutrition.sugar, Some(4.5));
    assert_eq!(drink.nutrition.fiber, Some(2.0));
    assert_eq!(drink.nutrition.sodium, Some(200.0));
    assert_eq!(drink.nutrition.protein, None);
    let serving = drink.per_serving.as_ref().unwrap();
    assert_eq!(serving.serving.label, "half bottle");
    assert_eq!(serving.nutrition.reference_quantity, 125.0);
    assert_eq!(serving.nutrition.sodium, Some(40.0));
    let wire = serde_json::to_value(drink).unwrap();
    assert_eq!(wire["nutrition"]["referenceUnit"], "ml");
    assert_eq!(wire["perServing"]["referenceQuantity"], 125.0);
    assert_eq!(
        wire["perServing"]["serving"],
        json!({"quantity":125.0,"unit":"ml","label":"half bottle"})
    );
    assert_eq!(wire["nutrition"]["protein"], Value::Null);

    let solid = &records[1];
    assert_eq!(solid.id, "rust-no-barcode");
    assert_eq!(solid.barcode, None);
    assert_eq!(solid.nutrition.reference_unit, Unit::G);
    assert_eq!(solid.per_serving, None);
    assert_eq!(
        catalog
            .get_food_by_barcode(&drink.id)
            .await
            .unwrap()
            .as_ref(),
        Some(drink)
    );
    assert_eq!(
        catalog.get_food(&drink.id).await.unwrap().as_ref(),
        Some(drink)
    );
    assert!(catalog.get_food("rust-missing").await.unwrap().is_none());
    assert!(
        catalog
            .get_food("rust-unrecognized-status")
            .await
            .unwrap()
            .is_none()
    );
    assert!(catalog.get_food("").await.unwrap().is_none());
    let error = catalog.get_food("rust-throttled").await.unwrap_err();
    assert!(matches!(
        error,
        NutritionClientError::Provider(NutritionError::RateLimited {
            retry_after_seconds: Some(3)
        })
    ));
    assert_eq!(RATE_LIMITED, "RATE_LIMITED");
    assert!(!error.to_string().contains("rust-private"));
    assert!(matches!(
        catalog.get_food("rust-retry-date").await,
        Err(NutritionClientError::Provider(
            NutritionError::RateLimited {
                retry_after_seconds: Some(4..=6)
            }
        ))
    ));
    for (id, expected) in [
        ("rust-retry-prefixed", Some(10)),
        ("rust-retry-missing", None),
    ] {
        assert!(matches!(
            catalog.get_food(id).await,
            Err(NutritionClientError::Provider(NutritionError::RateLimited { retry_after_seconds }))
                if retry_after_seconds == expected
        ));
    }
    assert!(matches!(
        catalog.get_food("rust-unavailable").await,
        Err(NutritionClientError::Provider(NutritionError::Transport(
            HttpError::Rejected(503)
        )))
    ));
    fixture.abort();
}

#[tokio::test]
#[ignore = "uses the public Open Food Facts API for a read-only product lookup"]
async fn open_food_facts_live_reads_public_barcode() {
    let bond = OpenFoodFacts::new(Options {
        user_agent: "MoleculeRustParity/0.1 (https://github.com/molecule-dev/molecule)".to_owned(),
        ..Options::default()
    })
    .unwrap();
    let registry = Registry::default();
    let catalog = NutritionClient::new(&registry);
    catalog.set_provider(Arc::new(bond)).unwrap();
    let record = catalog
        .get_food_by_barcode("3017620422003")
        .await
        .unwrap_or_else(|error| panic!("Open Food Facts lookup failed ({error})"))
        .expect("public product is present");
    assert_eq!(record.barcode.as_deref(), Some("3017620422003"));
    assert_eq!(record.nutrition.reference_quantity, 100.0);
    assert!(record.nutrition.calories.is_some_and(|value| value > 0.0));
    assert!(!record.name.trim().is_empty());
}

#[tokio::test]
#[ignore = "uses the public Open Food Facts search API for one read-only request"]
async fn open_food_facts_live_searches_public_catalog() {
    let registry = Registry::default();
    let catalog = NutritionClient::new(&registry);
    let bond = OpenFoodFacts::new(Options {
        user_agent: "MoleculeRustParity/0.1 (https://github.com/molecule-dev/molecule)".to_owned(),
        ..Options::default()
    })
    .unwrap();
    catalog.set_provider(Arc::new(bond)).unwrap();
    let products = catalog
        .search_food(
            "hazelnut chocolate spread",
            SearchOptions {
                limit: NonZeroU32::new(2),
                page: NonZeroU32::new(1),
            },
        )
        .await
        .unwrap_or_else(|error| panic!("Open Food Facts search failed ({error})"));
    assert!(!products.is_empty());
    assert!(products.len() <= 2);
    assert!(products.iter().all(|product| {
        product.source == "open-food-facts" && product.nutrition.reference_quantity == 100.0
    }));
}
