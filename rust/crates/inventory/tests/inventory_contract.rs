use std::sync::Arc;

use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
    jwt::{Algorithm, JwtProvider, SignOptions, VerifyOptions},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_inventory::{Inventory, InventoryRoutes, TrustedInventoryClaims};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_inventory_keeps_reservations_and_stock_ledger_consistent() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_inventory_keeps_reservations_and_stock_ledger_consistent() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated inventory database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database = Postgres::open(&address, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

async fn contract(database: Arc<dyn Database>) {
    let product = format!("rust-stock-{}", Uuid::new_v4().simple());
    let result = tokio::spawn(run_contract(database.clone(), product.clone())).await;
    for table in [
        "inventory_reservations",
        "inventory_movements",
        "inventory_stock",
    ] {
        database
            .query(
                &format!(r#"DELETE FROM {table} WHERE "productId" = $1"#),
                &[Parameter::Text(&product)],
            )
            .await
            .unwrap();
    }
    database
        .query(
            "DELETE FROM inventory_stock_locks WHERE product_id = $1",
            &[Parameter::Text(&product)],
        )
        .await
        .unwrap();
    result.unwrap();
}

async fn run_contract(database: Arc<dyn Database>, product: String) {
    database
        .query(
            r#"CREATE TABLE inventory_reservations (
                id UUID PRIMARY KEY NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT,
                quantity INTEGER NOT NULL CHECK (quantity >= 1), "orderId" TEXT NOT NULL,
                "createdAt" TIMESTAMPTZ NOT NULL
            )"#,
            &[],
        )
        .await
        .unwrap();
    let store = Inventory::open(database.clone()).await.unwrap();
    Inventory::open(database.clone()).await.unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database, &secret, AuthConfig::default())
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(InventoryRoutes::new(store, auth, Arc::new(Registry::default())).router());
    let (admin, admin_token) = register(&app, "admin").await;
    let (owner, token) = register(&app, "owner").await;
    let (_, other_token) = register(&app, "other").await;
    let operator = app.clone().layer(Extension(TrustedInventoryClaims {
        user: admin,
        is_admin: false,
        role: None,
        roles: Vec::new(),
        permissions: vec!["inventory:manage".into()],
    }));
    let stock = format!("/inventory/{product}");
    let reserve = format!("{stock}/reserve");

    for (method, path) in [
        ("DELETE", "/inventory/reservations/rust-not-a-uuid"),
        ("POST", "/inventory/reservations/rust-not-a-uuid/confirm"),
    ] {
        assert_eq!(
            call(&app, method, path, Some(&token), Value::Null).await,
            (
                StatusCode::BAD_REQUEST,
                json!({"error":"Reservation ID must be a UUID","errorKey":"inventory.error.invalidReservationId"}),
            ),
        );
    }
    assert_eq!(call(&app, "GET", &stock, None, Value::Null).await.0, 401);
    assert_eq!(
        call(&app, "GET", &stock, Some(&token), Value::Null).await.1["errorKey"],
        "inventory.error.stockNotFound"
    );
    let initial = json!({"type":"set","quantity":20,"reason":"rust-initial"});
    assert_eq!(
        call(&operator, "PUT", &stock, Some(&token), initial.clone()).await,
        (
            StatusCode::FORBIDDEN,
            json!({"error":"Admin access required to manage inventory","errorKey":"inventory.error.forbidden"}),
        ),
    );
    let signer = JsonWebToken::hmac(Algorithm::HS256, &secret).unwrap();
    let mut signed = signer
        .verify(&admin_token, VerifyOptions::default())
        .unwrap()
        .claims;
    signed.remove("exp");
    signed.insert("isAdmin".to_owned(), json!("true"));
    let malformed = signer.sign(signed.clone(), SignOptions::default()).unwrap();
    assert_eq!(
        call(&app, "PUT", &stock, Some(&malformed), initial.clone())
            .await
            .0,
        403
    );
    signed.insert("isAdmin".to_owned(), json!(true));
    let signed_admin = signer.sign(signed, SignOptions::default()).unwrap();
    for quantity in [i64::from(i32::MAX) + 1, i64::from(i32::MIN)] {
        assert_eq!(
            call(
                &app,
                "PUT",
                &stock,
                Some(&signed_admin),
                json!({"type":"set","quantity":quantity})
            )
            .await
            .1["errorKey"],
            "inventory.error.invalidAdjustment",
        );
    }
    for order in [json!(""), Value::Null, json!(42)] {
        assert_eq!(
            call(
                &app,
                "POST",
                &reserve,
                Some(&token),
                json!({"quantity":1.0,"orderId":order})
            )
            .await
            .1["errorKey"],
            "inventory.error.orderIdRequired",
        );
    }
    for quantity in [json!(0), json!(1.5), json!(2147483648_i64), json!("1")] {
        assert_eq!(
            call(
                &app,
                "POST",
                &reserve,
                Some(&token),
                json!({"quantity":quantity,"orderId":42})
            )
            .await
            .1["errorKey"],
            "inventory.error.invalidQuantity",
        );
    }
    let (status, created) = call(&app, "PUT", &stock, Some(&signed_admin), initial).await;
    assert_eq!(status, 200);
    assert_eq!(
        created,
        json!({"productId":product,"available":20,"reserved":0,"total":20,"lowStockThreshold":10,"isLowStock":false})
    );
    assert_eq!(
        call(
            &app,
            "PUT",
            &stock,
            Some(&signed_admin),
            json!({"type":"add","quantity":i32::MAX})
        )
        .await,
        (
            StatusCode::BAD_REQUEST,
            json!({"error":"Stock exceeds the supported quantity","errorKey":"inventory.error.invalidAdjustment"})
        ),
    );
    let (first, second) = tokio::join!(
        call(
            &app,
            "POST",
            &reserve,
            Some(&token),
            json!({"quantity":13,"orderId":"rust-order-first"})
        ),
        call(
            &app,
            "POST",
            &reserve,
            Some(&token),
            json!({"quantity":13,"orderId":"rust-order-second"})
        ),
    );
    let (created, denied) = if first.0 == 201 {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(created.0, 201);
    assert_eq!(created.1["userId"], json!(owner));
    assert_eq!(denied.0, 409);
    assert_eq!(
        denied.1["errorKey"],
        "inventory.error.insufficientAvailable"
    );
    let id = created.1["id"].as_str().unwrap();
    let resolution = format!("/inventory/reservations/{id}");
    assert_eq!(
        call(
            &app,
            "POST",
            &format!("{resolution}/confirm"),
            Some(&other_token),
            Value::Null
        )
        .await
        .1["errorKey"],
        "inventory.error.reservationForbidden"
    );
    assert_eq!(
        call(
            &operator,
            "PUT",
            &stock,
            Some(&admin_token),
            json!({"type":"set","quantity":12})
        )
        .await
        .1["errorKey"],
        "inventory.error.insufficientStockSet"
    );

    let more = call(
        &operator,
        "POST",
        "/inventory/bulk",
        Some(&admin_token),
        json!({"adjustments":[
            {"productId":product,"type":"remove","quantity":8},
            {"productId":product,"variantId":"rust-blue","type":"add","quantity":2},
            {"productId":product,"type":"invalid","quantity":5},
        ]}),
    )
    .await
    .1;
    assert_eq!(
        (
            more["total"].as_u64(),
            more["succeeded"].as_u64(),
            more["failed"].as_u64()
        ),
        (Some(3), Some(1), Some(2))
    );
    assert_eq!(
        more["results"][0]["error"],
        "Would drop below reserved quantity"
    );
    assert_eq!(more["results"][1]["stock"]["variantId"], "rust-blue");
    assert_eq!(more["results"][2]["error"], "Invalid adjustment parameters");

    let variant = call(
        &app,
        "POST",
        &format!("{reserve}?variantId=rust-blue"),
        Some(&token),
        json!({"quantity":2,"orderId":"rust-order-blue"}),
    )
    .await;
    assert_eq!(variant.0, 201);
    let variant_path = format!(
        "/inventory/reservations/{}",
        variant.1["id"].as_str().unwrap()
    );
    assert_eq!(
        call(
            &operator,
            "DELETE",
            &variant_path,
            Some(&admin_token),
            Value::Null
        )
        .await
        .0,
        204
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{stock}?variantId=rust-blue"),
            Some(&token),
            Value::Null
        )
        .await
        .1["available"],
        2
    );

    let confirmation = format!("{resolution}/confirm");
    let (first, second) = tokio::join!(
        call(&app, "POST", &confirmation, Some(&token), Value::Null),
        call(&app, "POST", &confirmation, Some(&token), Value::Null)
    );
    assert!(matches!(
        (first.0.as_u16(), second.0.as_u16()),
        (204, 404) | (404, 204)
    ));
    let remaining = call(&app, "GET", &stock, Some(&token), Value::Null).await.1;
    assert_eq!(remaining["total"], 7);
    assert_eq!(remaining["available"], 7);
    assert_eq!(remaining["reserved"], 0);
    let report = call(
        &app,
        "GET",
        &format!("{stock}/movements?limit=100&page=1"),
        Some(&token),
        Value::Null,
    )
    .await
    .1;
    let rows = report["data"].as_array().unwrap();
    assert_eq!(report["total"], 6);
    assert_eq!(
        rows.iter()
            .filter(|row| row["type"] == "confirmation" && row["quantity"] == -13)
            .count(),
        1
    );
    assert_eq!(
        rows.iter()
            .filter(|row| row["type"] == "release" && row["quantity"] == 2)
            .count(),
        1
    );
    for (query, page, limit, count) in [
        ("page=2e0&limit=0x2", 2, 2, 2),
        ("page=0&limit=2rows", 1, 20, 6),
        ("page=2&page=3&limit=1&limit=2", 1, 20, 6),
    ] {
        let (status, result) = call(
            &app,
            "GET",
            &format!("{stock}/movements?{query}"),
            Some(&token),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(result["page"], page);
        assert_eq!(result["limit"], limit);
        assert_eq!(result["data"].as_array().unwrap().len(), count);
    }
    for (query, count) in [
        ("threshold=2", 1),
        ("threshold=0x2", 1),
        ("threshold=", 2),
        ("threshold=%EF%BB%BF", 0),
        ("threshold=Infinity", 2),
        ("threshold=2&threshold=7", 0),
    ] {
        let (status, alerts) = call(
            &app,
            "GET",
            &format!("/inventory/alerts?{query}"),
            Some(&token),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let local: Vec<_> = alerts
            .as_array()
            .unwrap()
            .iter()
            .filter(|alert| alert["productId"] == product)
            .collect();
        assert_eq!(local.len(), count);
        if count == 1 {
            assert_eq!(
                local[0],
                &json!({"productId":product,"variantId":"rust-blue","available":2,"threshold":10})
            );
        }
    }
}

async fn register(app: &Router, label: &str) -> (Uuid, String) {
    let name = format!("rust-inventory-{label}-{}", Uuid::new_v4().simple());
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
