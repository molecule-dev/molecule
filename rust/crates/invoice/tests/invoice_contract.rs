use std::{
    io::Write,
    num::NonZeroU32,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_invoice::{
    Dialect, INVOICE_STATUSES, InvoicePatch, InvoiceStatus, InvoiceStore, InvoiceStoreError,
    Invoices, LineItem, MAX_AMOUNT, NewInvoice, compute_totals,
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[test]
fn invoice_totals_match_typescript_currency_rounding_and_fractional_quantity() {
    let cases = [
        json!({"items":[{"description":"rust-unit","quantity":2.5,"unit_price":24}],"tax_rate":7.25}),
        json!({"items":[{"description":"rust-discrete","quantity":1,"unit_price":1.005},{"description":"rust-supplement","quantity":2,"unit_price":0.045}],"tax_rate":9.125}),
        json!({"items":[{"description":"rust-half-cent","quantity":1,"unit_price":1.005}],"tax_rate":0}),
        json!({"items":[{"description":"rust-half-tax-cent","quantity":1,"unit_price":10}],"tax_rate":10.05}),
        json!({"items":[{"description":"rust-scientific","quantity":1e21,"unit_price":1e-21}],"tax_rate":0}),
        json!({"items":[{"description":"rust-currency-limit","quantity":1,"unit_price":9999999999.99}],"tax_rate":0}),
        json!({"items":[{"description":"rust-zero","quantity":1,"unit_price":0}],"tax_rate":100}),
    ];
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/invoice-fixture.mjs");
    let mut child = Command::new("node")
        .arg(file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&cases).unwrap())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let expected: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(expected.len(), cases.len());
    for (case, expected) in cases.into_iter().zip(expected) {
        let items: Vec<LineItem> = serde_json::from_value(case["items"].clone()).unwrap();
        let computed = compute_totals(&items, case["tax_rate"].as_f64().unwrap()).unwrap();
        assert_eq!(Some(computed.subtotal), expected["subtotal"].as_f64());
        assert_eq!(Some(computed.tax_amount), expected["tax_amount"].as_f64());
        assert_eq!(Some(computed.total), expected["total"].as_f64());
    }
}

#[tokio::test]
async fn sqlite_invoices_scope_records_and_accumulate_payments_without_lost_updates() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(db), Dialect::Sqlite, "rust-invoice-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_invoices_scope_records_and_accumulate_payments_without_lost_updates() {
    let target = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated invoice database");
    assert!(
        target
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let db: Arc<dyn Database> = Arc::new(
        Postgres::open(&target, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-invoice-{}", Uuid::new_v4().simple());
    let check = {
        let db = db.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(db, Dialect::Postgres, &prefix).await }).await
    };
    let prefix = format!("{prefix}%");
    db.query(
        "DELETE FROM invoices WHERE client_id LIKE $1",
        &[Parameter::Text(&prefix)],
    )
    .await
    .unwrap();
    db.query(
        "DELETE FROM users WHERE username LIKE $1",
        &[Parameter::Text(&prefix)],
    )
    .await
    .unwrap();
    check.unwrap();
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect, prefix: &str) {
    let auth_id = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &auth_id, AuthConfig::default())
        .await
        .unwrap();
    let store = InvoiceStore::open(database.clone(), dialect).await.unwrap();
    let app = auth
        .router()
        .merge(Invoices::new(store, auth, Arc::new(Registry::default())).router());
    let (owner, token) = signup(&app, &format!("{prefix}-owner")).await;
    let (other, other_token) = signup(&app, &format!("{prefix}-other")).await;
    let client = format!("{prefix}-customer");
    let payload = json!({
        "client_id":client,"items":[{"description":"rust-invoice-line","quantity":2.5,"unit_price":24}],
        "tax_rate":7.25,"due_date":"2026-12-20T07:30:00+02:00","notes":"rust-draft","user_id":other,
    });
    let denied = call(&app, "GET", "/invoices", None, Value::Null).await;
    assert_eq!(
        denied,
        (StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized."}))
    );
    let malformed = call(
        &app,
        "POST",
        "/invoices",
        Some(&token),
        json!({"client_id":client,"items":[]}),
    )
    .await;
    assert_eq!(malformed.0, StatusCode::BAD_REQUEST);
    assert_eq!(malformed.1["errors"][0]["field"], "items");
    let invalid_date = (
        StatusCode::BAD_REQUEST,
        json!({"error":"Invoice due date is invalid","errorKey":"invoice.invalidDueDate"}),
    );
    let mut invalid_payload = payload.clone();
    invalid_payload["due_date"] = json!("0000-01-01");
    assert_eq!(
        call(&app, "POST", "/invoices", Some(&token), invalid_payload).await,
        invalid_date
    );
    assert_eq!(
        call(
            &app,
            "POST",
            "/invoices",
            Some(&token),
            json!({"client_id":client,"items":[{"description":"rust-overflow","quantity":2,"unit_price":9999999999.99}]}),
        )
        .await,
        (
            StatusCode::BAD_REQUEST,
            json!({"error":"Invoice amount exceeds the supported range","errorKey":"invoice.invalidAmount"}),
        )
    );
    let (one, two) = tokio::join!(
        call(&app, "POST", "/invoices", Some(&token), payload.clone()),
        call(&app, "POST", "/invoices", Some(&token), payload),
    );
    assert_eq!(one.0, StatusCode::CREATED);
    assert_eq!(two.0, StatusCode::CREATED);
    let first = one.1;
    assert_ne!(first["number"], two.1["number"]);
    assert_eq!(first["user_id"], owner.to_string());
    assert_eq!(first["status"], "draft");
    assert_eq!(first["currency"], "USD");
    assert_eq!(first["due_date"], "2026-12-20");
    assert_eq!(first["tax_amount"].as_f64(), Some(4.35));
    assert_eq!(first["total"].as_f64(), Some(64.35));
    let path = format!("/invoices/{}", first["id"].as_str().unwrap());
    let first_id: Uuid = first["id"].as_str().unwrap().parse().unwrap();
    let second_id: Uuid = two.1["id"].as_str().unwrap().parse().unwrap();
    database
        .query(
            "UPDATE invoices SET created_at = (SELECT created_at FROM invoices WHERE id = $1) WHERE id = $2",
            &[Parameter::Uuid(first_id), Parameter::Uuid(second_id)],
        )
        .await
        .unwrap();
    let payment = format!("{path}/payment");
    let list = format!("/invoices?client_id={client}&status=draft&limit=1&page=1");
    let provided = call(&app, "GET", &list, Some(&token), Value::Null).await;
    assert_eq!(provided.1["total"], 2);
    assert_eq!(provided.1["data"][0]["id"], json!(first_id.min(second_id)));
    assert_eq!(provided.1["limit"], 1);
    assert_eq!(provided.1["data"].as_array().unwrap().len(), 1);
    let repeats = call(
        &app,
        "GET",
        "/invoices?status=sent&status=paid&limit=1&limit=2&page=1&page=2",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(repeats.0, StatusCode::OK);
    assert_eq!(repeats.1["limit"], 50);
    assert_eq!(repeats.1["page"], 1);
    assert_eq!(repeats.1["data"].as_array().unwrap().len(), 2);
    let wide = call(
        &app,
        "GET",
        "/invoices?page=0x10&limit=4294967296",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(
        wide,
        (
            StatusCode::OK,
            json!({"total":2,"page":16,"limit":2147483647_i64,"data":[]}),
        )
    );
    assert_eq!(
        call(&app, "GET", &list, Some(&other_token), Value::Null)
            .await
            .1["data"],
        json!([])
    );
    for (method, target, body) in [
        ("GET", &path, Value::Null),
        ("PUT", &path, json!({"status":"void"})),
        ("POST", &payment, json!({"amount":20})),
        ("DELETE", &path, Value::Null),
    ] {
        let result = call(&app, method, target, Some(&other_token), body).await;
        assert_eq!(
            result,
            (StatusCode::NOT_FOUND, json!({"error":"Invoice not found"}))
        );
    }
    let sent = call(
        &app,
        "PUT",
        &path,
        Some(&token),
        json!({"notes":"rust-sent","status":"sent"}),
    )
    .await;
    assert_eq!(sent.1["notes"], "rust-sent");
    assert_eq!(sent.1["status"], "sent");
    assert_eq!(
        call(
            &app,
            "PUT",
            &path,
            Some(&token),
            json!({"due_date":"2026-02-30T00:00:00Z"}),
        )
        .await,
        invalid_date
    );
    let paid_by_status = call(
        &app,
        "PUT",
        &format!("/invoices/{second_id}"),
        Some(&token),
        json!({"status":"paid","tax_rate":20,"due_date":"2028-02-29T23:59:59Z"}),
    )
    .await;
    assert_eq!(paid_by_status.0, StatusCode::OK);
    assert_eq!(paid_by_status.1["total"].as_f64(), Some(72.0));
    assert_eq!(paid_by_status.1["amount_paid"].as_f64(), Some(72.0));
    assert_eq!(paid_by_status.1["due_date"], "2028-02-29");
    for (amount, code, message) in [
        (0_i64, "too_small", "Too small: expected number to be >0"),
        (
            10_000_000_000,
            "too_big",
            "Too big: expected number to be <=9999999999.99",
        ),
    ] {
        assert_eq!(
            call(
                &app,
                "POST",
                &payment,
                Some(&token),
                json!({"amount":amount})
            )
            .await,
            (
                StatusCode::BAD_REQUEST,
                json!({"error":"Validation failed","errors":[{"field":"amount","code":code,"message":message}]}),
            )
        );
    }
    let fractional_payment = call(
        &app,
        "POST",
        &payment,
        Some(&token),
        json!({"amount":1.005}),
    )
    .await;
    assert_eq!(fractional_payment.0, StatusCode::OK);
    assert_eq!(fractional_payment.1["amount_paid"].as_f64(), Some(1.01));
    let (one, two) = tokio::join!(
        call(
            &app,
            "POST",
            &payment,
            Some(&token),
            json!({"amount":11.11})
        ),
        call(
            &app,
            "POST",
            &payment,
            Some(&token),
            json!({"amount":33.22})
        ),
    );
    assert_eq!(one.0, StatusCode::OK);
    assert_eq!(two.0, StatusCode::OK);
    let current = call(&app, "GET", &path, Some(&token), Value::Null).await;
    assert_eq!(current.1["amount_paid"].as_f64(), Some(45.34));
    assert_eq!(current.1["status"], "partial");
    assert!(current.1["paid_at"].is_null());
    let paid = call(
        &app,
        "POST",
        &payment,
        Some(&token),
        json!({"amount":19.01}),
    )
    .await;
    assert_eq!(paid.1["amount_paid"].as_f64(), Some(64.35));
    assert_eq!(paid.1["status"], "paid");
    assert!(
        paid.1["paid_at"]
            .as_str()
            .is_some_and(|date| date.ends_with('Z'))
    );
    assert_eq!(
        call(&app, "DELETE", &path, Some(&token), Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(&app, "GET", &path, Some(&token), Value::Null).await.0,
        StatusCode::NOT_FOUND
    );
}

async fn signup(app: &Router, username: &str) -> (Uuid, String) {
    let (status, payload) = call(
        app,
        "POST",
        "/users",
        None,
        json!({"username":username,"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        payload["user"]["id"].as_str().unwrap().parse().unwrap(),
        payload["accessToken"].as_str().unwrap().to_owned(),
    )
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
    let (parts, body) = response.into_parts();
    let data = to_bytes(body, 64 * 1024).await.unwrap();
    let value = if data.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&data).unwrap()
    };
    (parts.status, value)
}

#[tokio::test]
async fn invoice_store_service_api_line_item_caps_and_zero_pagination_contract() {
    assert_eq!(INVOICE_STATUSES.len(), 6);
    assert_eq!(INVOICE_STATUSES[0], InvoiceStatus::Draft);
    assert_eq!(INVOICE_STATUSES[5], InvoiceStatus::Void);
    assert_eq!(MAX_AMOUNT, 9_999_999_999.99);

    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let store = InvoiceStore::open(db.clone(), Dialect::Sqlite)
        .await
        .unwrap();
    let owner = Uuid::new_v4();
    let other = Uuid::new_v4();

    // Direct service create + default currency/tax + owner scoping.
    let created = store
        .create(
            owner,
            NewInvoice {
                client_id: "acme-co".into(),
                items: vec![LineItem {
                    description: "Consulting".into(),
                    quantity: 2.0,
                    unit_price: 50.0,
                }],
                due_date: Some("2026-12-31".into()),
                notes: None,
                tax_rate: Some(10.0),
                currency: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(created.currency, "USD");
    assert_eq!(created.subtotal, 100.0);
    assert_eq!(created.tax_amount, 10.0);
    assert_eq!(created.total, 110.0);
    assert_eq!(created.status, InvoiceStatus::Draft);
    assert!(store.get(other, created.id).await.unwrap().is_none());
    assert_eq!(
        store.get(owner, created.id).await.unwrap().unwrap().id,
        created.id
    );

    // Line-item MAX_AMOUNT bounds match TS lineItemSchema even when product <= MAX_AMOUNT.
    let qty_overflow = store
        .create(
            owner,
            NewInvoice {
                client_id: "acme-co".into(),
                items: vec![LineItem {
                    description: "Huge qty".into(),
                    quantity: MAX_AMOUNT + 1.0,
                    unit_price: 0.0,
                }],
                due_date: None,
                notes: None,
                tax_rate: None,
                currency: None,
            },
        )
        .await
        .unwrap_err();
    match qty_overflow {
        InvoiceStoreError::Invalid(err) => {
            assert_eq!(err.field, "items.0.quantity");
            assert_eq!(err.code, "too_big");
        }
        other => panic!("expected Invalid too_big, got {other:?}"),
    }

    let price_overflow = store
        .update(
            owner,
            created.id,
            InvoicePatch {
                items: Some(vec![LineItem {
                    description: "Huge unit price".into(),
                    quantity: 0.001,
                    unit_price: MAX_AMOUNT + 1.0,
                }]),
                ..InvoicePatch::default()
            },
        )
        .await
        .unwrap_err();
    match price_overflow {
        InvoiceStoreError::Invalid(err) => {
            assert_eq!(err.field, "items.0.unit_price");
            assert_eq!(err.code, "too_big");
        }
        other => panic!("expected Invalid too_big, got {other:?}"),
    }

    // Invalid direct record_payment amounts fail with InvalidAmount.
    assert_eq!(
        store.record_payment(owner, created.id, 0.0).await,
        Err(InvoiceStoreError::InvalidAmount)
    );
    assert_eq!(
        store.record_payment(owner, created.id, f64::NAN).await,
        Err(InvoiceStoreError::InvalidAmount)
    );

    // Marking status -> paid sets paid_at == updated_at, and re-marking paid preserves paid_at.
    let paid = store
        .update(
            owner,
            created.id,
            InvoicePatch {
                status: Some(InvoiceStatus::Paid),
                ..InvoicePatch::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(paid.status, InvoiceStatus::Paid);
    assert_eq!(paid.amount_paid, 110.0);
    assert_eq!(paid.paid_at, Some(paid.updated_at));
    let original_paid_at = paid.paid_at;
    let re_paid = store
        .update(
            owner,
            created.id,
            InvoicePatch {
                status: Some(InvoiceStatus::Paid),
                notes: Some("still paid".into()),
                ..InvoicePatch::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(re_paid.paid_at, original_paid_at);

    // Direct list + delete scoping.
    let listed = store
        .list(
            owner,
            Some("acme-co"),
            Some("paid"),
            0,
            NonZeroU32::new(10).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(listed.page, 1);
    assert_eq!(listed.total, 1);
    assert!(!store.delete(other, created.id).await.unwrap());
    assert!(store.delete(owner, created.id).await.unwrap());
    assert!(store.get(owner, created.id).await.unwrap().is_none());

    // HTTP query pagination: limit=0 and empty limit fall back to 50 (matching TS positivePage).
    let auth_id = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(db.clone(), &auth_id, AuthConfig::default())
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(Invoices::new(store, auth, Arc::new(Registry::default())).router());
    let (_, token) = signup(&app, "rust-invoice-page-zero").await;
    let zero_page = call(
        &app,
        "GET",
        "/invoices?page=0&limit=0",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(zero_page.0, StatusCode::OK);
    assert_eq!(zero_page.1["page"], 1);
    assert_eq!(zero_page.1["limit"], 50);

    let negative_limit = call(&app, "GET", "/invoices?limit=-5", Some(&token), Value::Null).await;
    assert_eq!(negative_limit.0, StatusCode::OK);
    assert_eq!(negative_limit.1["limit"], 1);
}
