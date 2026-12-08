use std::sync::Arc;

use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_order::{Dialect, MerchantAuthorization, Order, OrderRoutes, OrderStore};
use molecule_api_product::{Dialect as ProductDialect, ProductStore};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_orders_reprice_and_serialize_owned_lifecycle() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database), Dialect::Sqlite).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_orders_reprice_and_serialize_owned_lifecycle() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated order database");
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database), Dialect::Postgres).await;
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect) {
    let store = OrderStore::open(database.clone(), dialect).await.unwrap();
    if matches!(dialect, Dialect::Sqlite) {
        database
            .query("ALTER TABLE order_items DROP COLUMN position", &[])
            .await
            .unwrap();
        OrderStore::open(database.clone(), dialect).await.unwrap();
    }
    let root = Arc::new(Registry::default());
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let routes = OrderRoutes::new(store, auth.clone(), root);
    let default = auth.router().merge(routes.router());
    let (buyer, buyer_token) = register(&default, "buyer").await;
    let (merchant, merchant_token) = register(&default, "merchant").await;
    let app = auth.router().merge(
        routes
            .with_merchant_authorization(Arc::new(Merchant(merchant)))
            .router(),
    );
    let product = Uuid::new_v4();
    let variant = Uuid::new_v4();
    let run = tokio::spawn(exercise(Fixture {
        app,
        default,
        database: database.clone(),
        buyer,
        buyer_token,
        merchant_token,
        product,
        variant,
        dialect,
    }))
    .await;
    database
        .query(
            r#"DELETE FROM orders WHERE "userId" = $1"#,
            &[Parameter::Uuid(buyer)],
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM products WHERE id = $1",
            &[Parameter::Uuid(product)],
        )
        .await
        .unwrap();
    run.unwrap();
}

struct Fixture {
    app: Router,
    default: Router,
    database: Arc<dyn Database>,
    buyer: Uuid,
    buyer_token: String,
    merchant_token: String,
    product: Uuid,
    variant: Uuid,
    dialect: Dialect,
}

struct Merchant(Uuid);

#[async_trait]
impl MerchantAuthorization for Merchant {
    async fn allows(&self, order: &Order, actor: Uuid, _headers: &HeaderMap) -> bool {
        order.user_id != actor && self.0 == actor
    }
}

async fn exercise(fixture: Fixture) {
    let Fixture {
        app,
        default,
        database,
        buyer,
        buyer_token,
        merchant_token,
        product,
        variant,
        dialect,
    } = fixture;
    let buyer_token = buyer_token.as_str();
    let merchant_token = merchant_token.as_str();
    let no_auth = call(&app, "GET", "/orders", None, Value::Null).await;
    assert_eq!(no_auth.0, 401);
    assert_eq!(no_auth.1["errorKey"], "order.error.unauthorized");

    if matches!(dialect, Dialect::Sqlite) {
        let drafts = json!({"items":[{"productId":"rust-draft","name":"Draft","price":0.1,"quantity":3}],"shipping":0.01,"discount":0.02});
        let (status, draft) = call(&app, "POST", "/orders", Some(buyer_token), drafts).await;
        assert_eq!(status, 201, "{draft}");
        assert_eq!(draft["total"].as_f64(), Some(0.29));
        let id = format!("/orders/{}/cancel", draft["id"].as_str().unwrap());
        assert_eq!(
            call(&app, "POST", &id, Some(merchant_token), Value::Null)
                .await
                .0,
            403
        );
        assert_eq!(
            call(&app, "POST", &id, Some(buyer_token), Value::Null)
                .await
                .1["status"],
            "cancelled"
        );
    }

    let dialect = match dialect {
        Dialect::Sqlite => ProductDialect::Sqlite,
        Dialect::Postgres => ProductDialect::Postgres,
    };
    ProductStore::open(database.clone(), dialect).await.unwrap();
    let slug = format!("rust-order-{}", product.simple());
    database.query(
        r#"INSERT INTO products (id, name, slug, price, "createdAt", "updatedAt") VALUES ($1, 'Base', $2, 12, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"#,
        &[Parameter::Uuid(product), Parameter::Text(&slug)],
    ).await.unwrap();
    database.query(
        r#"INSERT INTO product_variants (id, "productId", name, price, "createdAt", "updatedAt") VALUES ($1, $2, 'Variant', 15, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"#,
        &[Parameter::Uuid(variant), Parameter::Uuid(product)],
    ).await.unwrap();

    let bad = call(
        &app,
        "POST",
        "/orders",
        Some(buyer_token),
        json!({"items":[]}),
    )
    .await;
    assert_eq!(bad.1["errorKey"], "order.error.itemsRequired");
    let bad = call(
        &app,
        "POST",
        "/orders",
        Some(buyer_token),
        json!({"items":[{"productId":"rust-missing","name":"Unknown","price":0,"quantity":1}]}),
    )
    .await;
    assert_eq!(bad.0, 400);
    assert_eq!(bad.1["errorKey"], "order.error.unknownProduct");

    let request = json!({
        "items":[
            {"productId":product,"variantId":variant,"name":"Rust second alphabetically","price":0,"quantity":2},
            {"productId":product,"name":"Rust first alphabetically","price":0,"quantity":1}
        ],
        "shippingAddress":{"line1":"Rust address","city":"Tallinn","postalCode":"10111","country":"EE"},
        "tax":0.55,"shipping":1.25,"discount":1.80
    });
    let (status, created) = call(&app, "POST", "/orders", Some(buyer_token), request).await;
    assert_eq!(status, 201, "{created}");
    assert_eq!(created["userId"], buyer.to_string());
    assert_eq!(created["subtotal"].as_f64(), Some(42.0));
    assert_eq!(created["total"].as_f64(), Some(42.0));
    assert_eq!(created["items"][0]["price"].as_f64(), Some(15.0));
    assert_eq!(created["items"][1]["price"].as_f64(), Some(12.0));
    assert_eq!(created["shippingAddress"]["city"], "Tallinn");
    assert!(created.get("paymentId").is_none());

    let path = format!("/orders/{}", created["id"].as_str().unwrap());
    let update = format!("{path}/status");
    let history = format!("{path}/history");
    let cancel = format!("{path}/cancel");
    let refund = format!("{path}/refund");
    assert_eq!(
        call(&app, "GET", &path, Some(buyer_token), Value::Null)
            .await
            .1,
        created
    );
    assert_eq!(
        call(&app, "GET", &history, Some(merchant_token), Value::Null)
            .await
            .0,
        403
    );
    let filtered = call(
        &app,
        "GET",
        "/orders?status=pending&page=1&limit=1",
        Some(buyer_token),
        Value::Null,
    )
    .await
    .1;
    assert_eq!(filtered["data"][0], created);
    assert_eq!(filtered["total"], 1);
    assert_eq!(
        call(
            &app,
            "GET",
            "/orders?page=2&limit=1&status=pending",
            Some(buyer_token),
            Value::Null
        )
        .await
        .1["total"],
        1
    );

    let denied = call(
        &default,
        "PUT",
        &update,
        Some(merchant_token),
        json!({"status":"confirmed"}),
    )
    .await;
    assert_eq!(denied.0, 403);
    assert_eq!(denied.1["errorKey"], "order.error.merchantForbidden");
    assert_eq!(
        call(
            &app,
            "PUT",
            &update,
            Some(buyer_token),
            json!({"status":"confirmed"})
        )
        .await
        .0,
        403
    );
    assert_eq!(
        call(
            &app,
            "PUT",
            &update,
            Some(merchant_token),
            json!({"status":"invented"})
        )
        .await
        .1["errorKey"],
        "order.error.invalidStatus"
    );

    let (a, b) = tokio::join!(
        call(
            &app,
            "PUT",
            &update,
            Some(merchant_token),
            json!({"status":"confirmed","metadata":{"source":"rust-test"}})
        ),
        call(
            &app,
            "PUT",
            &update,
            Some(merchant_token),
            json!({"status":"confirmed","metadata":{"source":"rust-test"}})
        ),
    );
    let mut statuses = [a.0, b.0];
    statuses.sort_unstable();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::CONFLICT]);
    let denied = call(
        &app,
        "POST",
        &cancel,
        Some(buyer_token),
        json!({"reason":"Rust"}),
    )
    .await;
    assert_eq!(denied.1["errorKey"], "order.error.merchantForbidden");
    for state in ["processing", "shipped", "delivered"] {
        assert_eq!(
            call(
                &app,
                "PUT",
                &update,
                Some(merchant_token),
                json!({"status":state})
            )
            .await
            .1["status"],
            state
        );
    }
    let excessive = call(
        &app,
        "POST",
        &refund,
        Some(merchant_token),
        json!({"amount":42.01}),
    )
    .await;
    assert_eq!(excessive.1["errorKey"], "order.error.invalidRefundAmount");
    let refunded = call(
        &app,
        "POST",
        &refund,
        Some(merchant_token),
        json!({"amount":11.25,"reason":"Rust partial"}),
    )
    .await;
    assert_eq!(refunded.1["status"], "refunded");
    assert_eq!(refunded.1["amount"].as_f64(), Some(11.25));
    assert_eq!(
        call(&app, "POST", &refund, Some(merchant_token), Value::Null)
            .await
            .0,
        409
    );
    let events = call(&app, "GET", &history, Some(buyer_token), Value::Null)
        .await
        .1;
    let events = events.as_array().unwrap();
    assert_eq!(events.len(), 6);
    assert_eq!(events[0]["status"], "pending");
    assert_eq!(events[1]["metadata"]["source"], "rust-test");
    assert_eq!(events[5]["metadata"]["reason"], "Rust partial");
}
async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-order-{label}-{}", Uuid::new_v4().simple());
    let (status, response) = call(
        app,
        "POST",
        "/users",
        None,
        json!({"username":name,"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        response["user"]["id"].as_str().unwrap().parse().unwrap(),
        response["accessToken"].as_str().unwrap().into(),
    )
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path);
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        request = request.header(header::CONTENT_TYPE, "application/json");
        Body::from(body.to_string())
    };
    let response = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        },
    )
}
