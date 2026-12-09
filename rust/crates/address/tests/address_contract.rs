use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use molecule_api::{
    bond::Registry,
    database::{
        Database, Parameter,
        migration::{MigrationPlan, Migrator},
    },
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use molecule_api_address::{
    AddressCreate, AddressStore, AddressUpdate, Addresses, DefaultAddressKind,
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

struct AddressTranslations;

impl Translator for AddressTranslations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let (meta, body) = response.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    (
        meta.status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn account(app: &Router) -> (Uuid, String) {
    let (status, data) = call(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username": format!("rust-{}", Uuid::new_v4()), "password": Uuid::new_v4(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        Uuid::parse_str(data["user"]["id"].as_str().unwrap()).unwrap(),
        data["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn address_contract(database: Arc<dyn Database>) {
    let signing_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &signing_key, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    registry.bond(I18N, Arc::new(AddressTranslations));
    let address = Addresses::with_registry(database.clone(), auth.clone(), registry)
        .await
        .unwrap();
    let app = auth.router().merge(address.router());
    let (user, token) = account(&app).await;
    let (stranger, stranger_token) = account(&app).await;
    let (status, data) = call(&app, "GET", "/addresses", None, Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(data["errorKey"], "resource.error.unauthorized");
    assert_eq!(data["error"], "rust-resource.error.unauthorized");
    let (status, data) = call(
        &app,
        "POST",
        "/addresses",
        Some(&token),
        json!({ "countryIso": "123" }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(data["errorKey"], "address.error.validationFailed");
    let (status, data) = call(
        &app,
        "POST",
        "/addresses",
        Some(&token),
        json!({
            "label":null,"recipientName":12,"line1":"","city":"💚".repeat(256),
            "countryIso":"1","phone":false,"isDefaultShipping":"yes"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        data,
        json!({
            "errorKey":"address.error.validationFailed",
            "error":concat!(
                "label: Invalid input: expected string, received null, ",
                "recipientName: Invalid input: expected string, received number, ",
                "line1: Too small: expected string to have >=1 characters, ",
                "city: Too big: expected string to have <=255 characters, ",
                "postalCode: Invalid input: expected string, received undefined, ",
                "countryIso: Too small: expected string to have exactly 2 characters, ",
                "countryIso: Invalid string: must match pattern /^[A-Za-z]{2}$/, ",
                "phone: Invalid input: expected string, received boolean, ",
                "isDefaultShipping: Invalid input: expected boolean, received string"
            ),
        })
    );
    let (status, data) = call(&app, "POST", "/addresses", Some(&token), json!([])).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        data["error"],
        ": Invalid input: expected object, received array"
    );

    let city = format!("rust-{}", "💚".repeat(250));
    let body = json!({
        "label": "rust-shipping", "recipientName": "Rust recipient", "line1": "Test address",
        "city": city, "postalCode": "00000", "countryIso": "us", "isDefaultShipping": true,
        "userId": stranger
    });
    let (status, first) = call(&app, "POST", "/addresses", Some(&token), body.clone()).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(first["city"], city);
    assert_eq!(first["countryIso"], "US");
    assert_eq!(first["userId"], user.to_string());
    assert_eq!(first["isDefaultShipping"], true);
    assert!(first["line2"].is_null());
    let first_path = format!("/addresses/{}", first["id"].as_str().unwrap());
    let (status, response) =
        call(&app, "GET", &first_path, Some(&stranger_token), Value::Null).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        response,
        json!({
            "errorKey":"address.error.notFound",
            "error":"rust-address.error.notFound"
        })
    );

    let (status, second) = call(&app, "POST", "/addresses", Some(&token), body).await;
    assert_eq!(status, StatusCode::CREATED);
    let second_path = format!("/addresses/{}", second["id"].as_str().unwrap());
    assert_eq!(address.count_addresses(user).await.unwrap(), 2);
    assert_eq!(address.count_addresses(stranger).await.unwrap(), 0);
    let shipping = address
        .get_default_address(user, DefaultAddressKind::Shipping)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(shipping.id, second["id"].as_str().unwrap());
    assert!(
        address
            .get_default_address(user, DefaultAddressKind::Billing)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        !address
            .set_default_address(
                stranger,
                Uuid::parse_str(&shipping.id).unwrap(),
                DefaultAddressKind::Billing,
            )
            .await
            .unwrap()
    );
    let (status, list) = call(&app, "GET", "/addresses", Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["data"][0]["id"], second["id"]);
    assert_eq!(list["data"][1]["isDefaultShipping"], false);
    let (status, data) = call(
        &app,
        "PATCH",
        &first_path,
        Some(&token),
        json!({"postalCode":null,"countryIso":"USA","isDefaultBilling":1}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        data["error"],
        concat!(
            "postalCode: Invalid input: expected string, received null, ",
            "countryIso: Too big: expected string to have exactly 2 characters, ",
            "countryIso: Invalid string: must match pattern /^[A-Za-z]{2}$/, ",
            "isDefaultBilling: Invalid input: expected boolean, received number"
        )
    );
    let default_path = format!("{first_path}/default");
    let (status, data) = call(
        &app,
        "POST",
        &default_path,
        Some(&token),
        json!({"kind":null}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        data["error"],
        "kind: Invalid option: expected one of \"shipping\"|\"billing\""
    );
    let (status, data) = call(
        &app,
        "PATCH",
        &first_path,
        Some(&token),
        json!({"label":"🚀".repeat(101),"countryIso":"🇬🇧🇫🇷"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        data["error"],
        concat!(
            "label: Too big: expected string to have <=100 characters, ",
            "countryIso: Too big: expected string to have exactly 2 characters, ",
            "countryIso: Invalid string: must match pattern /^[A-Za-z]{2}$/"
        )
    );
    let label = "🚀".repeat(100);
    let (status, data) = call(
        &app,
        "PATCH",
        &first_path,
        Some(&token),
        json!({"label":label}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(data["label"], label);
    let (status, _) = call(
        &app,
        "POST",
        &default_path,
        Some(&token),
        json!({ "kind": "shipping" }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, updated) = call(
        &app,
        "PATCH",
        &first_path,
        Some(&token),
        json!({ "countryIso": "gb", "isDefaultBilling": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["countryIso"], "GB");
    assert_eq!(updated["isDefaultShipping"], true);
    assert_eq!(updated["isDefaultBilling"], true);
    assert_eq!(updated["updatedAt"], first["updatedAt"]);
    let (status, unchanged) = call(
        &app,
        "PATCH",
        &first_path,
        Some(&token),
        json!({"userId":stranger}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated, unchanged);
    let (status, _) = call(
        &app,
        "DELETE",
        &first_path,
        Some(&stranger_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(&app, "DELETE", &first_path, Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(address.count_addresses(user).await.unwrap(), 1);
    for kind in [DefaultAddressKind::Shipping, DefaultAddressKind::Billing] {
        assert!(
            address
                .get_default_address(user, kind)
                .await
                .unwrap()
                .is_none()
        );
    }
    let (status, _) = call(&app, "DELETE", &second_path, Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, list) = call(&app, "GET", "/addresses", Some(&token), Value::Null).await;
    assert_eq!(list["data"], json!([]));
    address_service_contract(address.store(), user, stranger).await;
    for id in [user, stranger] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&id.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

async fn address_service_contract(store: &AddressStore, owner: Uuid, stranger: Uuid) {
    let input: AddressCreate = serde_json::from_value(json!({
        "label":"rust-office", "recipientName":"Rust address", "line1":"Rust line one",
        "line2":"Rust unit", "city":"Rust city", "region":"Rust region",
        "postalCode":"00000", "countryIso":"us", "phone":"fixture phone",
        "isDefaultShipping":true
    }))
    .unwrap();
    let address = store.create(owner, input).await.unwrap();
    let id = Uuid::parse_str(&address.id).unwrap();
    assert_eq!(address.country_iso, "US");
    assert_eq!(store.count(owner).await.unwrap(), 1);
    assert_eq!(store.list(owner).await.unwrap()[0].id, address.id);
    assert!(store.read(stranger, id).await.unwrap().is_none());
    assert!(
        !store
            .set_default(stranger, id, DefaultAddressKind::Billing)
            .await
            .unwrap()
    );
    assert!(
        store
            .update(
                stranger,
                id,
                AddressUpdate {
                    is_default_shipping: Some(false),
                    ..AddressUpdate::default()
                }
            )
            .await
            .unwrap()
            .is_none()
    );

    let nullable: AddressUpdate =
        serde_json::from_value(json!({"label":null,"line2":null,"region":null,"countryIso":"gb"}))
            .unwrap();
    let updated = store.update(owner, id, nullable).await.unwrap().unwrap();
    assert!(updated.label.is_none() && updated.line2.is_none() && updated.region.is_none());
    assert_eq!(updated.phone.as_deref(), Some("fixture phone"));
    assert_eq!(updated.country_iso, "GB");
    assert_eq!(updated.updated_at, address.updated_at);
    assert!(updated.is_default_shipping);
    assert!(
        store
            .set_default(owner, id, DefaultAddressKind::Billing)
            .await
            .unwrap()
    );
    assert_eq!(
        store
            .get_default(owner, DefaultAddressKind::Billing)
            .await
            .unwrap()
            .unwrap()
            .id,
        address.id
    );
    assert!(!store.delete(stranger, id).await.unwrap());
    assert!(store.delete(owner, id).await.unwrap());
    assert!(!store.delete(owner, id).await.unwrap());
    assert_eq!(store.count(owner).await.unwrap(), 0);
}

async fn legacy_defaults_contract(database: Arc<impl Database + Migrator + 'static>) {
    let setup = MigrationPlan::embedded(
        "rust-address-original",
        [(
            "addresses.sql",
            include_str!("../../../../packages/api/resources/address/src/__setup__/addresses.sql"),
        )],
    )
    .unwrap();
    database.migrate(&setup).await.unwrap();
    let owner = Uuid::new_v4();
    let stranger = Uuid::new_v4();
    let old = Uuid::new_v4();
    let shipping = Uuid::new_v4();
    let billing = Uuid::new_v4();
    let other = Uuid::new_v4();
    let insert = r#"INSERT INTO addresses (id, "userId", "recipientName", line1, city,
        "postalCode", "countryIso", "isDefaultShipping", "isDefaultBilling", "createdAt")
        VALUES ($1, $2, 'Rust legacy fixture', 'Line', 'City', '00000', 'US', $3, $4, $5)"#;
    for (id, user, ship, bill, timestamp) in [
        (old, owner, true, true, 100),
        (shipping, owner, true, false, 200),
        (billing, owner, false, true, 300),
        (other, stranger, true, true, 150),
    ] {
        database
            .query(
                insert,
                &[
                    Parameter::Uuid(id),
                    Parameter::Uuid(user),
                    Parameter::Boolean(ship),
                    Parameter::Boolean(bill),
                    Parameter::Timestamp(chrono::DateTime::from_timestamp(timestamp, 0).unwrap()),
                ],
            )
            .await
            .unwrap();
    }
    for _ in 0..2 {
        let store = AddressStore::open(database.clone()).await.unwrap();
        assert_eq!(store.count(owner).await.unwrap(), 3);
        let old = store.read(owner, old).await.unwrap().unwrap();
        assert!(!old.is_default_shipping && !old.is_default_billing);
        for (kind, id) in [
            (DefaultAddressKind::Shipping, shipping),
            (DefaultAddressKind::Billing, billing),
        ] {
            let selected = store.get_default(owner, kind).await.unwrap().unwrap();
            assert_eq!(selected.id, id.to_string());
            let unaffected = store.get_default(stranger, kind).await.unwrap().unwrap();
            assert_eq!(unaffected.id, other.to_string());
        }
    }
}

#[tokio::test]
async fn sqlite_address_routes_and_owner_isolation() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let database = Arc::new(database);
    legacy_defaults_contract(database.clone()).await;
    address_contract(database).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_address_routes_and_owner_isolation() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let database = Arc::new(database);
    legacy_defaults_contract(database.clone()).await;
    address_contract(database).await;
}
