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

#[tokio::test]
async fn inventory_legacy_non_uuid_user_duplicate_query_bulk_and_loopback_contract() {
    use molecule_api::i18n::{I18N, TranslateOptions, Translator, Values};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct CustomI18n;
    impl Translator for CustomI18n {
        fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
            format!("i18n:{key}")
        }
    }

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let store = Inventory::open(database.clone()).await.unwrap();
    let secret = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    registry.bond(I18N, Arc::new(CustomI18n));
    let app = auth
        .router()
        .merge(InventoryRoutes::new(store, auth, registry).router());
    let (admin_id, admin_token) = register(&app, "admin").await;
    let (_user_id, user_token) = register(&app, "user").await;
    let admin_app = app.clone().layer(Extension(TrustedInventoryClaims {
        user: admin_id,
        is_admin: true,
        role: None,
        roles: Vec::new(),
        permissions: Vec::new(),
    }));

    let product = format!("rust-edge-{}", Uuid::new_v4().simple());
    let stock_path = format!("/inventory/{product}");

    // 401 on protected routes; localized errorKey responses on 404/400/403.
    for (method, path) in [
        ("GET", "/inventory/alerts"),
        ("PUT", stock_path.as_str()),
        ("POST", "/inventory/bulk"),
    ] {
        assert_eq!(call(&app, method, path, None, Value::Null).await.0, 401);
    }
    let missing = call(&app, "GET", &stock_path, Some(&user_token), Value::Null).await;
    assert_eq!(missing.0, 404);
    assert_eq!(missing.1["error"], "i18n:inventory.error.stockNotFound");

    // Duplicate variantId query params return clean JSON (never plain-text 400).
    let dup = call(
        &app,
        "GET",
        &format!("{stock_path}?variantId=a&variantId=b"),
        Some(&user_token),
        Value::Null,
    )
    .await;
    assert_eq!(dup.0, 404);
    assert_eq!(dup.1["errorKey"], "inventory.error.stockNotFound");

    // PUT negative quantity -> 400 negativeQuantity; remove on missing product creates row with total=0.
    let neg = call(
        &admin_app,
        "PUT",
        &stock_path,
        Some(&admin_token),
        json!({"type": "add", "quantity": -5}),
    )
    .await;
    assert_eq!(neg.0, 400);
    assert_eq!(neg.1["errorKey"], "inventory.error.negativeQuantity");

    let remove_missing = call(
        &admin_app,
        "PUT",
        &stock_path,
        Some(&admin_token),
        json!({"type": "remove", "quantity": 4, "reason": "shrinkage"}),
    )
    .await;
    assert_eq!(remove_missing.0, 200);
    assert_eq!(remove_missing.1["total"], 0);
    assert_eq!(remove_missing.1["available"], 0);

    // Add stock, reserve, and verify remove dropping below reserved -> 409 insufficientStock.
    assert_eq!(
        call(
            &admin_app,
            "PUT",
            &stock_path,
            Some(&admin_token),
            json!({"type": "add", "quantity": 10})
        )
        .await
        .0,
        200
    );
    let res = call(
        &app,
        "POST",
        &format!("{stock_path}/reserve"),
        Some(&user_token),
        json!({"quantity": 6, "orderId": "ord-1"}),
    )
    .await;
    assert_eq!(res.0, 201);
    let below = call(
        &admin_app,
        "PUT",
        &stock_path,
        Some(&admin_token),
        json!({"type": "remove", "quantity": 5}),
    )
    .await;
    assert_eq!(below.0, 409);
    assert_eq!(below.1["errorKey"], "inventory.error.insufficientStock");

    // Legacy ownerless (userId IS NULL) and non-UUID userId reservations:
    // regular user receives 403, admin succeeds with 204 even when stock row is absent.
    let null_owner_res = Uuid::new_v4();
    let legacy_str_res = Uuid::new_v4();
    database
        .query(
            r#"INSERT INTO inventory_reservations (id, "productId", "variantId", quantity, "orderId", "userId", "createdAt")
               VALUES ($1, $2, NULL, 2, 'ord-null', NULL, '2026-12-01T00:00:00.000Z')"#,
            &[Parameter::Uuid(null_owner_res), Parameter::Text("orphan-p")],
        )
        .await
        .unwrap();
    database
        .query(
            r#"INSERT INTO inventory_reservations (id, "productId", "variantId", quantity, "orderId", "userId", "createdAt")
               VALUES ($1, $2, NULL, 3, 'ord-legacy', 'legacy-user-42', '2026-12-01T00:00:00.000Z')"#,
            &[Parameter::Uuid(legacy_str_res), Parameter::Text("orphan-p")],
        )
        .await
        .unwrap();
    for res_id in [null_owner_res, legacy_str_res] {
        let path = format!("/inventory/reservations/{res_id}");
        let denied = call(&app, "DELETE", &path, Some(&user_token), Value::Null).await;
        assert_eq!(denied.0, 403);
        assert_eq!(denied.1["errorKey"], "inventory.error.reservationForbidden");
    }
    assert_eq!(
        call(
            &admin_app,
            "DELETE",
            &format!("/inventory/reservations/{null_owner_res}"),
            Some(&admin_token),
            Value::Null
        )
        .await
        .0,
        204
    );
    assert_eq!(
        call(
            &admin_app,
            "POST",
            &format!("/inventory/reservations/{legacy_str_res}/confirm"),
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
            "DELETE",
            &format!("/inventory/reservations/{}", Uuid::new_v4()),
            Some(&user_token),
            Value::Null
        )
        .await
        .0,
        404
    );

    // Bulk validation & movements limit capping (limit=999 -> 100, negative page -> 1).
    assert_eq!(
        call(
            &admin_app,
            "POST",
            "/inventory/bulk",
            Some(&admin_token),
            json!({"adjustments": []})
        )
        .await
        .1["errorKey"],
        "inventory.error.adjustmentsRequired"
    );
    let bulk_edge = call(
        &admin_app,
        "POST",
        "/inventory/bulk",
        Some(&admin_token),
        json!({"adjustments": [
            {"productId": product, "type": "set", "quantity": 2},
            null,
            {"productId": "", "type": "add", "quantity": 1}
        ]}),
    )
    .await;
    assert_eq!(bulk_edge.0, 200);
    assert_eq!(bulk_edge.1["failed"], 3);
    assert_eq!(
        bulk_edge.1["results"][0]["error"],
        "Value is below reserved quantity"
    );
    assert_eq!(bulk_edge.1["results"][1]["productId"], "unknown");

    let moves = call(
        &app,
        "GET",
        &format!("{stock_path}/movements?page=-5&limit=999"),
        Some(&user_token),
        Value::Null,
    )
    .await;
    assert_eq!(moves.0, 200);
    assert_eq!(moves.1["page"], 1);
    assert_eq!(moves.1["limit"], 100);

    // Real loopback TCP HTTP request against axum::serve.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let serve_app = app.clone();
    let server = tokio::spawn(async move { axum::serve(listener, serve_app).await.unwrap() });
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let raw_req = format!(
        "GET {stock_path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {user_token}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(raw_req.as_bytes()).await.unwrap();
    let mut raw_resp = String::new();
    stream.read_to_string(&mut raw_resp).await.unwrap();
    assert!(raw_resp.starts_with("HTTP/1.1 200 OK"));
    assert!(raw_resp.contains("\"total\":10"));
    server.abort();
}
