use std::sync::Arc;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, Parameter},
    rate_limit::{Limit, Limiter, Options, RATE_LIMIT},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_cart::{CartStore, Carts, Coupon, DiscountType, DisplayPrice, compute_discount};
use molecule_api_rate_limit::Memory;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_cart_contract() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    contract(database, "rust-cart-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_cart_contract() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated cart database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let nonce = Uuid::new_v4().simple().to_string();
    let prefix = format!("rust-cart-{}", &nonce[..16]);
    let outcome = {
        let database = database.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(database, &prefix).await }).await
    };
    let pattern = format!("{prefix}%");
    for sql in [
        r#"DELETE FROM carts WHERE "userId" IN (SELECT id FROM users WHERE username LIKE $1)"#,
        "DELETE FROM cart_owner_locks WHERE owner IN (SELECT id FROM users WHERE username LIKE $1)",
        "DELETE FROM coupons WHERE code LIKE $1",
        "DELETE FROM users WHERE username LIKE $1",
    ] {
        database
            .query(sql, &[Parameter::Text(&pattern)])
            .await
            .unwrap();
    }
    outcome.unwrap();
}

struct Fixture {
    app: Router,
    owner: Actor,
    stranger: Actor,
    limiter: Arc<Memory>,
}

async fn contract(database: Arc<dyn Database>, prefix: &str) {
    let store = CartStore::open(database.clone()).await.unwrap();
    let registry = Arc::new(Registry::default());
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let limiter = Arc::new(Memory::new(Options {
        limit: Limit {
            max: 3,
            ..Limit::default()
        },
        key_prefix: prefix.to_owned(),
    }));
    registry.bond(RATE_LIMIT, limiter.clone());
    let app = auth
        .router()
        .merge(Carts::new(store, auth, registry).router());
    let owner = signup(&app, &format!("{prefix}-owner")).await;
    let stranger = signup(&app, &format!("{prefix}-stranger")).await;
    let f = Fixture {
        app,
        owner,
        stranger,
        limiter,
    };
    request(&f.app, "GET", "/cart", None, Value::Null)
        .await
        .error(StatusCode::UNAUTHORIZED, "cart.error.unauthorized");
    let empty = request(&f.app, "GET", "/cart/summary", Some(&f.owner), Value::Null)
        .await
        .status(StatusCode::OK);
    assert_eq!(
        empty,
        json!({"itemCount":0,"uniqueItems":0,"subtotal":0.0,"total":0.0})
    );
    let contents = database
        .query(
            r#"SELECT COUNT(*) AS count FROM carts WHERE "userId" = $1"#,
            &[Parameter::Text(&f.owner.id.to_string())],
        )
        .await
        .unwrap();
    assert_eq!(contents.rows[0]["count"], Cell::Integer(0));
    request(
        &f.app,
        "DELETE",
        "/cart/coupon",
        Some(&f.stranger),
        Value::Null,
    )
    .await
    .error(StatusCode::NOT_FOUND, "cart.error.notFound");
    request(&f.app, "DELETE", "/cart", Some(&f.stranger), Value::Null)
        .await
        .status(StatusCode::NO_CONTENT);

    let cart_id = verify_items(&f, prefix).await;
    verify_coupons(&f, database.as_ref(), prefix, &cart_id).await;
    verify_decimal_cart(&f, database.as_ref(), prefix).await;
    let children = database
        .query(
            r#"SELECT id FROM cart_items WHERE "cartId"=$1"#,
            &[Parameter::Uuid(cart_id.parse().unwrap())],
        )
        .await
        .unwrap();
    assert!(children.rows.is_empty());
}

#[test]
fn decimal_cart_rounds_half_up_and_clamps_legacy_discounts() {
    for (input, expected) in [
        (1.005, 1.01),
        (2.675, 2.68),
        (3.335, 3.34),
        (99_999_999.99, 99_999_999.99),
    ] {
        assert_eq!(DisplayPrice::from_amount(input).unwrap().amount(), expected);
    }
    assert!(DisplayPrice::from_amount(99_999_999.991).is_none());
    let mut coupon = Coupon {
        code: "rust-decimal".to_owned(),
        discount_type: DiscountType::Percentage,
        value: 50.0,
    };
    assert_eq!(compute_discount(Some(&coupon), 2.01), 1.01);
    coupon.value = 125.0;
    assert_eq!(compute_discount(Some(&coupon), 2.01), 2.01);
    coupon.discount_type = DiscountType::Fixed;
    coupon.value = 0.005;
    assert_eq!(compute_discount(Some(&coupon), 2.01), 0.005);
}

async fn verify_decimal_cart(f: &Fixture, database: &dyn Database, prefix: &str) {
    let legacy_price = request(&f.app, "POST", "/cart/items", Some(&f.stranger), json!({
        "productId":format!("{prefix}-decimal"), "name":"Rust half-cent fixture", "price":1.005, "quantity":1,
    })).await.status(StatusCode::CREATED);
    assert_eq!(legacy_price["items"][0]["price"], 1.01);
    let cart_id: Uuid = legacy_price["id"].as_str().unwrap().parse().unwrap();
    let coupon = json!({"code":"rust-legacy-precision","type":"fixed","value":"0.005"});
    database
        .query(
            "UPDATE carts SET coupon=$2 WHERE id=$1",
            &[Parameter::Uuid(cart_id), Parameter::Json(&coupon)],
        )
        .await
        .unwrap();
    let decoded = request(&f.app, "GET", "/cart", Some(&f.stranger), Value::Null)
        .await
        .status(StatusCode::OK);
    assert_eq!(decoded["subtotal"], 1.01);
    assert_eq!(decoded["discount"], 0.005);
    assert_eq!(decoded["total"], 1.005);
    request(&f.app, "DELETE", "/cart", Some(&f.stranger), Value::Null)
        .await
        .status(StatusCode::NO_CONTENT);
}

async fn verify_items(f: &Fixture, prefix: &str) -> String {
    for (input, key) in [
        (json!({"productId":prefix}), "cart.error.itemRequired"),
        (
            json!({"productId":prefix,"name":"Fixture","price":-1,"quantity":1}),
            "cart.error.invalidPrice",
        ),
        (
            json!({"productId":prefix,"name":"Fixture","price":10,"quantity":1.5}),
            "cart.error.invalidQuantity",
        ),
        (
            json!({"productId":prefix,"name":"Fixture","price":99_999_999.991,"quantity":1}),
            "cart.error.invalidPrice",
        ),
        (
            json!({"productId":prefix,"name":"Fixture","price":10,"quantity":1,"variantId":true}),
            "cart.error.itemRequired",
        ),
        (
            json!({"productId":prefix,"name":"Fixture","price":10,"quantity":1,"image":5}),
            "cart.error.itemRequired",
        ),
        (
            json!({"productId":prefix,"name":"Fixture","price":10,"quantity":1,"metadata":[]}),
            "cart.error.itemRequired",
        ),
    ] {
        request(&f.app, "POST", "/cart/items", Some(&f.owner), input)
            .await
            .error(StatusCode::BAD_REQUEST, key);
    }
    let item = json!({"productId":prefix,"name":"Fixture product","price":19.95,"quantity":2,"metadata":{"kind":"rust"}});
    let (left, right) = tokio::join!(
        request(&f.app, "POST", "/cart/items", Some(&f.owner), item.clone()),
        request(&f.app, "POST", "/cart/items", Some(&f.owner), item),
    );
    let left = left.status(StatusCode::CREATED);
    let right = right.status(StatusCode::CREATED);
    assert_eq!(left["id"], right["id"]);
    assert_eq!(left["items"][0]["id"], right["items"][0]["id"]);
    assert_eq!(left["userId"], f.owner.id.to_string());
    let cart = request(&f.app, "GET", "/cart", Some(&f.owner), Value::Null)
        .await
        .status(StatusCode::OK);
    assert_eq!(cart["items"].as_array().unwrap().len(), 1);
    assert_eq!(cart["items"][0]["quantity"], 4);
    assert_eq!(cart["items"][0]["price"], 19.95);
    assert_eq!(cart["items"][0]["metadata"], json!({"kind":"rust"}));
    assert_eq!(cart["subtotal"], 79.80);
    assert_eq!(cart["total"], 79.80);
    assert!(cart.get("coupon").is_none());
    let item_id = cart["items"][0]["id"].as_str().unwrap();
    let item_path = format!("/cart/items/{item_id}");
    request(
        &f.app,
        "PUT",
        &item_path,
        Some(&f.stranger),
        json!({"quantity":1}),
    )
    .await
    .error(StatusCode::NOT_FOUND, "cart.error.notFound");
    request(&f.app, "GET", "/cart", Some(&f.stranger), Value::Null)
        .await
        .status(StatusCode::OK);
    request(&f.app, "DELETE", &item_path, Some(&f.stranger), Value::Null)
        .await
        .error(StatusCode::NOT_FOUND, "cart.error.itemNotFound");
    let variant=request(&f.app,"POST","/cart/items",Some(&f.owner),json!({
        "productId":prefix,"variantId":"rust-variant","name":"Fixture variant","price":2.00,"quantity":1,
        "image":"https://example.test/rust-cover",
    })).await.status(StatusCode::CREATED);
    assert_eq!(variant["items"].as_array().unwrap().len(), 2);
    let variant_id = variant["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|value| value["variantId"] == "rust-variant")
        .unwrap()["id"]
        .as_str()
        .unwrap();
    request(
        &f.app,
        "DELETE",
        &format!("/cart/items/{variant_id}"),
        Some(&f.owner),
        Value::Null,
    )
    .await
    .status(StatusCode::OK);
    let updated = request(
        &f.app,
        "PUT",
        &item_path,
        Some(&f.owner),
        json!({"quantity":5.0}),
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(updated["items"][0]["quantity"], 5);
    assert_eq!(updated["subtotal"], 99.75);
    assert_eq!(updated["total"], 99.75);
    let summary = request(&f.app, "GET", "/cart/summary", Some(&f.owner), Value::Null)
        .await
        .status(StatusCode::OK);
    assert_eq!(
        summary,
        json!({"itemCount":5,"uniqueItems":1,"subtotal":99.75,"total":99.75})
    );
    cart["id"].as_str().unwrap().to_owned()
}

async fn verify_coupons(f: &Fixture, database: &dyn Database, prefix: &str, cart_id: &str) {
    let percent = format!("{prefix}-percent");
    let fixed = format!("{prefix}-fixed");
    let inactive = format!("{prefix}-inactive");
    for (code, kind, value, active) in [
        (&percent, "percentage", 10, true),
        (&fixed, "fixed", 500, true),
        (&inactive, "fixed", 10, false),
    ] {
        database
            .query(
                "INSERT INTO coupons (id,code,type,value,active) VALUES ($1,$2,$3,$4,$5)",
                &[
                    Parameter::Uuid(Uuid::new_v4()),
                    Parameter::Text(code),
                    Parameter::Text(kind),
                    Parameter::Integer(value),
                    Parameter::Boolean(active),
                ],
            )
            .await
            .unwrap();
    }
    request(
        &f.app,
        "POST",
        "/cart/coupon",
        Some(&f.owner),
        json!({"code":inactive}),
    )
    .await
    .error(StatusCode::NOT_FOUND, "cart.error.couponNotFound");
    let discounted = request(
        &f.app,
        "POST",
        "/cart/coupon",
        Some(&f.owner),
        json!({"code":percent}),
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(
        discounted["coupon"],
        json!({"code":percent,"type":"percentage","value":10.0})
    );
    assert_eq!(discounted["discount"], 9.98);
    assert_eq!(discounted["total"], 89.77);
    let clamped = request(
        &f.app,
        "POST",
        "/cart/coupon",
        Some(&f.owner),
        json!({"code":fixed}),
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(clamped["discount"], 99.75);
    assert_eq!(clamped["total"].as_f64(), Some(0.0));
    let denied = request(
        &f.app,
        "POST",
        "/cart/coupon",
        Some(&f.owner),
        json!({"code":percent}),
    )
    .await;
    assert!(denied.headers.contains_key(header::RETRY_AFTER));
    denied.error(
        StatusCode::TOO_MANY_REQUESTS,
        "rateLimit.error.tooManyRequests",
    );
    f.limiter
        .reset(&format!("resource:cart:coupon:actor:{}", f.owner.id))
        .await
        .unwrap();
    let removed = request(
        &f.app,
        "DELETE",
        "/cart/coupon",
        Some(&f.owner),
        Value::Null,
    )
    .await
    .status(StatusCode::OK);
    assert_eq!(removed["total"], 99.75);
    assert!(removed.get("coupon").is_none());
    request(
        &f.app,
        "POST",
        "/cart/coupon",
        Some(&f.owner),
        json!({"code":percent}),
    )
    .await
    .status(StatusCode::OK);
    request(&f.app, "DELETE", "/cart", Some(&f.owner), Value::Null)
        .await
        .status(StatusCode::NO_CONTENT);
    let empty = request(&f.app, "GET", "/cart", Some(&f.owner), Value::Null)
        .await
        .status(StatusCode::OK);
    assert_eq!(empty["id"], cart_id);
    assert_eq!(empty["items"], json!([]));
    assert!(empty.get("coupon").is_none());
}

struct Actor {
    id: Uuid,
    access: String,
}

async fn signup(app: &Router, name: &str) -> Actor {
    let data=request(app,"POST","/users",None,json!({
        "username":name,"email":format!("{name}@example.test"),"password":Uuid::new_v4().to_string(),
    })).await.status(StatusCode::CREATED);
    Actor {
        id: data["user"]["id"].as_str().unwrap().parse().unwrap(),
        access: data["accessToken"].as_str().unwrap().to_owned(),
    }
}

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: Value,
}

impl Reply {
    #[track_caller]
    fn status(self, status: StatusCode) -> Value {
        assert_eq!(
            self.status, status,
            "response key: {}",
            self.body["errorKey"]
        );
        self.body
    }
    #[track_caller]
    fn error(self, status: StatusCode, key: &str) {
        let body = self.status(status);
        assert_eq!(body["errorKey"], key);
    }
}

async fn request(
    app: &Router,
    method: &str,
    uri: &str,
    actor: Option<&Actor>,
    input: Value,
) -> Reply {
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(actor) = actor {
        request = request.header(header::AUTHORIZATION, format!("Bearer {}", actor.access));
    }
    let body = if input.is_null() {
        Body::empty()
    } else {
        Body::from(input.to_string())
    };
    let reply = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let (head, body) = reply.into_parts();
    let data = to_bytes(body, 256 * 1024).await.unwrap();
    let body = if data.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&data).unwrap()
    };
    Reply {
        status: head.status,
        headers: head.headers,
        body,
    }
}
