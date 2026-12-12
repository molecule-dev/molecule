use std::{path::Path, process::Command, sync::Arc};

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

#[tokio::test]
#[ignore = "requires the published Express order package and a disposable PostgreSQL database"]
async fn orders_share_catalog_and_lifecycle_with_the_published_provider() {
    let modules = std::env::var_os("MOLECULE_TEST_ORDER_JS_MODULES").unwrap();
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    let endpoint =
        url::Url::parse(&address).expect("configure an isolated PostgreSQL test database");
    assert!(matches!(endpoint.scheme(), "postgres" | "postgresql"));
    assert!(matches!(
        endpoint.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]")
    ));
    assert!(
        endpoint
            .path()
            .strip_prefix("/rust-")
            .is_some_and(|name| !name.is_empty() && !name.contains('/'))
    );
    assert!(!endpoint.query_pairs().any(|(key, _)| matches!(
        key.to_ascii_lowercase().as_str(),
        "host" | "hostaddr" | "port" | "database" | "dbname" | "service" | "servicefile"
    )));
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let app = auth.router();
    let (buyer, buyer_token) = register(&app, "published-buyer").await;
    let (merchant, merchant_token) = register(&app, "published-merchant").await;
    let buyer_token = Some(buyer_token.as_str());
    let merchant_token = Some(merchant_token.as_str());
    let product = Uuid::new_v4();
    let variant = Uuid::new_v4();
    product_fixture(database.clone(), ProductDialect::Postgres, product, variant).await;
    let store = OrderStore::open(database.clone(), Dialect::Postgres)
        .await
        .unwrap();
    let routes = OrderRoutes::new(store, auth, Arc::new(Registry::default()));
    let default = app.clone().merge(routes.router());
    let app = app.merge(
        routes
            .with_merchant_authorization(Arc::new(Merchant(merchant)))
            .router(),
    );
    let root = "/orders";
    let (status, seeded) = call(&app, "POST", root, buyer_token, json!({
        "items":[
            {"productId":product,"variantId":variant,"name":"Rust variant", "price":0.01,"quantity":2},
            {"productId":product,"name":"Rust base", "price":0.01,"quantity":1},
        ],
        "shippingAddress":{"line1":"Rust address","city":"Tallinn","postalCode":"10111","country":"EE"},
        "tax":0.75,"notes":"rust axum seed",
    })).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(seeded["total"].as_f64(), Some(42.75));
    let seed_id = seeded["id"].as_str().unwrap().to_owned();
    let path = format!("{root}/{seed_id}");
    let history = format!("{path}/history");
    let status = format!("{path}/status");
    let refund = format!("{path}/refund");
    let missing = Uuid::new_v4();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/order-reference.mjs");
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("TZ", "Etc/UTC")
            .env("MOLECULE_TEST_POSTGRESQL_URL", address)
            .arg(fixture)
            .arg(modules)
            .arg(buyer.to_string())
            .arg(merchant.to_string())
            .arg(seed_id)
            .arg(product.to_string())
            .arg(variant.to_string())
            .arg(missing.to_string())
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let diagnostics = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "published order failed at {}",
        diagnostics
            .lines()
            .find(|line| line.starts_with("rust-order-check-"))
            .unwrap_or("initialization")
    );
    let published: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        comparable_order(published["initial"][1].clone()),
        comparable_order(seeded)
    );
    let disjoint = format!(
        "{root}/{}",
        published["cancelled"][1]["id"].as_str().unwrap()
    );
    for (field, target) in [
        ("refundedOrder", path.as_str()),
        ("cancelled", disjoint.as_str()),
    ] {
        let (status, actual) = call(&app, "GET", target, buyer_token, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            comparable_order(actual),
            comparable_order(published[field][1].clone()),
            "published order {field}"
        );
    }
    for (field, method, target, actor, body) in [
        ("unauthorized", "GET", root, None, Value::Null),
        ("foreignRead", "GET", &path, merchant_token, Value::Null),
        (
            "foreignHistory",
            "GET",
            &history,
            merchant_token,
            Value::Null,
        ),
        ("history", "GET", &history, buyer_token, Value::Null),
        (
            "buyerRefund",
            "POST",
            &refund,
            buyer_token,
            json!({"amount":2.75}),
        ),
        (
            "terminalTransition",
            "PUT",
            &status,
            merchant_token,
            json!({"status":"shipped"}),
        ),
        (
            "invalidStatus",
            "PUT",
            &status,
            merchant_token,
            json!({"status":"rust-invalid"}),
        ),
        (
            "unknownProduct",
            "POST",
            root,
            buyer_token,
            json!({"items":[{"productId":missing,"name":"rust missing","price":0,"quantity":1}]}),
        ),
    ] {
        let (status, actual) = call(&app, method, target, actor, body).await;
        assert_eq!(
            json!([status.as_u16(), actual]),
            published[field],
            "published order response for {field}"
        );
    }
    let (status, actual) = call(
        &default,
        "PUT",
        &status,
        merchant_token,
        json!({"status":"confirmed"}),
    )
    .await;
    assert_eq!(
        json!([status.as_u16(), actual]),
        published["defaultMerchantDenied"]
    );
    let (status, list) = call(
        &app,
        "GET",
        "/orders?status=refunded&page=1&limit=1",
        buyer_token,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let expected_list = &published["list"][1];
    for field in ["page", "limit", "total"] {
        assert_eq!(list[field], expected_list[field]);
    }
    assert_eq!(
        comparable_order(list["data"][0].clone()),
        comparable_order(expected_list["data"][0].clone())
    );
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
    for actor in [buyer, merchant] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&actor.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

fn comparable_order(mut value: Value) -> Value {
    let sample = serde_json::from_value::<Order>(value.clone()).expect("public order record");
    for (field, amount) in [
        ("subtotal", sample.subtotal),
        ("tax", sample.tax),
        ("shipping", sample.shipping),
        ("discount", sample.discount),
        ("total", sample.total),
    ] {
        value[field] = Value::from(amount);
    }
    for (item, normalized) in value["items"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .zip(sample.items)
    {
        item["price"] = Value::from(normalized.price);
    }
    value
}

async fn product_fixture(
    database: Arc<dyn Database>,
    dialect: ProductDialect,
    product: Uuid,
    variant: Uuid,
) {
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
    product_fixture(database.clone(), dialect, product, variant).await;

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
