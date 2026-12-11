use std::{
    num::NonZeroU32,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use async_trait::async_trait;
use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::any,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    payments::{
        AppOrigin, CustomerPayment, NotificationAuthentication, NotificationEntitlement,
        PaymentAccountLookup, PaymentError, PaymentProvider, SubscriptionChange,
        SubscriptionStatus,
    },
    secrets::Definitions,
};
use molecule_api_payments_paypal::{
    BillingInterval, CheckoutContext, Config, DEFAULT_BASE_URL, OrderInput, PayPal, PlanInput,
    ProductType, Subscription, subscription_status,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use uuid::Uuid;

#[derive(Clone)]
struct Fixture {
    user: Uuid,
    token_calls: Arc<AtomicUsize>,
    captures: Arc<AtomicUsize>,
    cancels: Arc<AtomicUsize>,
}

#[tokio::test]
async fn paypal_keeps_checkout_idempotent_and_binds_approval_before_capture() {
    let (fixture, endpoint, server) = start().await;
    let keyless = PayPal::new(
        None,
        None,
        Config {
            base_url: endpoint.clone(),
            ..Config::default()
        },
    )
    .unwrap();
    assert_eq!(
        keyless
            .verify_subscription("I-rust-active")
            .await
            .unwrap_err(),
        PaymentError::Unsupported
    );
    let provider = client(endpoint);
    let (product, plan) = tokio::join!(
        provider.create_product("Rust product", None, ProductType::Service),
        provider.get_plan("P-rust-current")
    );
    assert_eq!(product.unwrap(), "PROD-rust-plan");
    assert_eq!(plan.unwrap().product_id, "PROD-rust-plan");
    assert_eq!(fixture.token_calls.load(Ordering::Relaxed), 1);
    let created_plan = provider
        .create_plan(PlanInput {
            product: "PROD-rust-plan",
            name: "Rust monthly",
            interval: BillingInterval::Month,
            price: "12.00",
            currency: None,
            interval_count: None,
        })
        .await
        .unwrap();
    assert_eq!(created_plan, "P-rust-current");

    let user = fixture.user.to_string();
    let context = || CheckoutContext {
        return_url: "https://app.example.test/rust-success",
        cancel_url: "https://app.example.test/rust-canceled",
        custom_id: Some(&user),
        idempotency_key: Some("rust-sub-key"),
    };
    let subscription = provider
        .create_subscription("P-rust-current", context())
        .await
        .unwrap();
    assert_eq!(subscription.id, "I-rust-active");
    assert_eq!(
        subscription.url.as_deref(),
        Some("https://www.sandbox.paypal.com/checkoutnow?token=rust-approval")
    );
    let order = provider
        .create_order(OrderInput {
            amount: "10.00",
            currency: None,
            reference_id: Some("rust-product"),
            context: context(),
        })
        .await
        .unwrap();
    assert_eq!(order.id, "rust-approved");
    assert!(order.url.is_some());
    assert_eq!(subscription_status("APPROVED"), SubscriptionStatus::Pending);
    assert!(
        provider
            .verify_subscription_for(fixture.user, "I-rust-pending")
            .await
            .unwrap()
            .is_none()
    );
    let active = provider
        .verify_subscription_for(fixture.user, "I-rust-active")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(active.product_id, "PROD-rust-plan");
    assert_eq!(active.price_id.as_deref(), Some("P-rust-current"));
    assert_eq!(active.data["clientReferenceId"], user);
    assert_eq!(active.data["subscriptionId"], "I-rust-active");

    assert_eq!(
        provider
            .verify_subscription_for(Uuid::new_v4(), "rust-approved")
            .await
            .unwrap_err(),
        PaymentError::OwnershipMismatch
    );
    assert_eq!(
        provider
            .verify_subscription("rust-approved")
            .await
            .unwrap_err(),
        PaymentError::OwnershipMismatch
    );
    assert_eq!(fixture.captures.load(Ordering::Relaxed), 0);
    let verified = provider
        .verify_subscription_for(fixture.user, "rust-approved")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(verified.product_id, "rust-product");
    assert_eq!(verified.transaction_id.as_deref(), Some("rust-capture"));
    assert_eq!(verified.data["customerId"], "rust-payer");
    assert_eq!(verified.data["clientReferenceId"], user);
    assert_eq!(fixture.captures.load(Ordering::Relaxed), 1);
    assert_eq!(fixture.token_calls.load(Ordering::Relaxed), 1);

    let provider = provider.with_billing(
        AppOrigin::new("https://app.example.test").unwrap(),
        Arc::new(Stored { user: fixture.user }),
    );
    let billing = provider.billing();
    let checkout = billing.checkout.unwrap();
    assert!(matches!(
        checkout
            .checkout(fixture.user, "P-rust-current")
            .await
            .unwrap(),
        SubscriptionChange::Unchanged
    ));
    assert!(
        matches!(checkout.checkout(fixture.user, "P-rust-new").await.unwrap(), SubscriptionChange::Checkout { url } if url.contains("rust-approval"))
    );
    let cancellation = billing.cancellation.unwrap();
    assert!(!cancellation.cancel(Uuid::new_v4()).await.unwrap());
    assert!(cancellation.cancel(fixture.user).await.unwrap());
    assert_eq!(fixture.cancels.load(Ordering::Relaxed), 1);
    server.abort();
}

#[tokio::test]
async fn paypal_verifies_webhooks_with_the_provider_and_resolves_sale_subscription_details() {
    let (fixture, endpoint, server) = start().await;
    let provider = client(endpoint);
    let mut headers = HeaderMap::new();
    for (name, value) in [
        ("paypal-auth-algo", "SHA256withRSA"),
        (
            "paypal-cert-url",
            "https://api-m.sandbox.paypal.com/v1/notifications/certs/rust-test",
        ),
        ("paypal-transmission-id", "rust-transmission"),
        ("paypal-transmission-sig", "rust-fixture-signature"),
        ("paypal-transmission-time", "2026-12-08T00:00:00Z"),
    ] {
        headers.insert(name, HeaderValue::from_static(value));
    }
    let event = |id| {
        serde_json::to_vec(&json!({"id":id,"event_type":"PAYMENT.SALE.COMPLETED","resource":{"billing_agreement_id":"I-rust-active","subscriber":{"payer_id":"rust-ignored"}}})).unwrap()
    };
    let outcome = provider
        .handle_webhook(&headers, &event("rust-verified"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(outcome.kind, "renewed");
    let subscription = outcome.subscription.unwrap();
    assert_eq!(subscription.customer_id.as_deref(), Some("rust-payer"));
    assert_eq!(subscription.product_id.as_deref(), Some("PROD-rust-plan"));
    assert_eq!(subscription.price_id.as_deref(), Some("P-rust-current"));
    assert!(subscription.is_active);
    assert!(
        provider
            .handle_webhook(&headers, &event("rust-invalid"))
            .await
            .unwrap()
            .is_none()
    );
    headers.remove("paypal-transmission-id");
    assert_eq!(
        provider
            .handle_webhook(&headers, &event("rust-verified"))
            .await
            .unwrap_err(),
        PaymentError::InvalidSignature
    );
    assert_eq!(fixture.token_calls.load(Ordering::Relaxed), 1);
    assert_eq!(fixture.captures.load(Ordering::Relaxed), 0);
    server.abort();
}

struct EmptyLookup;

#[async_trait]
impl PaymentAccountLookup for EmptyLookup {
    async fn lookup(
        &self,
        _user: Uuid,
        _provider: &str,
    ) -> Result<Option<CustomerPayment>, PaymentError> {
        Ok(None)
    }
}

#[tokio::test]
async fn paypal_secrets_env_quantity_checkout_and_signed_notifications() {
    assert_eq!(DEFAULT_BASE_URL, "https://api-m.sandbox.paypal.com");

    let defs = Definitions::default();
    PayPal::register_secrets(&defs);
    assert!(defs.get("PAYPAL_CLIENT_ID").unwrap().required);
    assert!(defs.get("PAYPAL_CLIENT_SECRET").unwrap().required);
    let base_def = defs.get("PAYPAL_BASE_URL").unwrap();
    assert!(!base_def.required);
    assert_eq!(base_def.example.as_deref(), Some(DEFAULT_BASE_URL));
    let wh_def = defs.get("PAYPAL_WEBHOOK_ID").unwrap();
    assert!(!wh_def.required);
    assert_eq!(wh_def.example.as_deref(), Some("5WH..."));

    let live = PayPal::from_env_with(|key| match key {
        "PAYPAL_CLIENT_ID" => Some("cid".into()),
        "PAYPAL_CLIENT_SECRET" => Some("csec".into()),
        "PAYPAL_BASE_URL" => Some("https://api-m.paypal.com///".into()),
        "PAYPAL_WEBHOOK_ID" => Some("WH-ID".into()),
        _ => None,
    })
    .unwrap();
    assert_eq!(live.base_url(), "https://api-m.paypal.com");
    assert_eq!(
        live.notification_authentication(),
        NotificationAuthentication::SignedWebhook
    );

    let default_env = PayPal::from_env_with(|_| None).unwrap();
    assert_eq!(default_env.base_url(), DEFAULT_BASE_URL);

    // Status normalization + canceledAt handling.
    assert_eq!(
        subscription_status("APPROVAL_PENDING"),
        SubscriptionStatus::Pending
    );
    assert_eq!(subscription_status("ACTIVE"), SubscriptionStatus::Active);
    assert_eq!(
        subscription_status("SUSPENDED"),
        SubscriptionStatus::PastDue
    );
    assert_eq!(
        subscription_status("CANCELLED"),
        SubscriptionStatus::Canceled
    );
    assert_eq!(subscription_status("EXPIRED"), SubscriptionStatus::Expired);
    assert_eq!(
        subscription_status("NEW_STATE"),
        SubscriptionStatus::Unknown
    );
    let canceled_sub: Subscription = serde_json::from_value(json!({
        "id": "I-CANCELED",
        "status": "CANCELLED",
        "plan_id": "P-FALLBACK",
        "status_update_time": "2026-07-15T10:00:00Z"
    }))
    .unwrap();
    let norm = canceled_sub.normalize(None);
    assert_eq!(norm.product_id, "P-FALLBACK");
    assert_eq!(norm.status, SubscriptionStatus::Canceled);
    assert!(!norm.is_active);
    assert_eq!(norm.will_renew, Some(false));
    assert!(norm.canceled_at.is_some());

    // Loopback stub server testing quantity checkout, elapsed expiry, plan lookup failure, and webhook notifications.
    let user = Uuid::new_v4();
    let user_str = user.to_string();
    let app = Router::new().fallback(any(move |request: Request| {
        let user_str = user_str.clone();
        async move {
            let (parts, body) = request.into_parts();
            let path = parts.uri.path().to_owned();
            let raw = to_bytes(body, 1024 * 1024).await.unwrap();
            if path == "/v1/oauth2/token" {
                return Json(json!({ "access_token": "tok-2", "expires_in": 3600 }))
                    .into_response();
            }
            let json_body: Value = if raw.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&raw).unwrap()
            };
            match (parts.method, path.as_str()) {
                (Method::POST, "/v1/billing/subscriptions") => {
                    let req_id = parts.headers["paypal-request-id"].to_str().unwrap();
                    assert_eq!(req_id.len(), 36);
                    assert_eq!(json_body["quantity"], "3");
                    assert_eq!(json_body["custom_id"], user_str);
                    Json(json!({
                        "id": "I-QTY-3",
                        "plan_id": "P-SEATS",
                        "status": "APPROVAL_PENDING",
                        "links": [{ "rel": "approve", "href": "https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-3" }]
                    }))
                    .into_response()
                }
                (Method::GET, "/v1/billing/subscriptions/I-ELAPSED") => Json(json!({
                    "id": "I-ELAPSED",
                    "plan_id": "P-SEATS",
                    "status": "ACTIVE",
                    "custom_id": user_str,
                    "billing_info": { "next_billing_time": "2020-01-01T00:00:00Z" }
                }))
                .into_response(),
                (Method::GET, "/v1/billing/subscriptions/I-NOPLAN") => Json(json!({
                    "id": "I-NOPLAN",
                    "plan_id": "P-MISSING",
                    "status": "ACTIVE",
                    "custom_id": user_str,
                    "subscriber": { "payer_id": "PAYER-2" },
                    "billing_info": { "next_billing_time": "2099-08-01T10:00:00Z" }
                }))
                .into_response(),
                (Method::GET, "/v1/billing/plans/P-MISSING") => {
                    StatusCode::INTERNAL_SERVER_ERROR.into_response()
                }
                (Method::GET, "/v2/checkout/orders/ORD-CREATED") => Json(json!({
                    "id": "ORD-CREATED",
                    "status": "CREATED",
                    "purchase_units": [{ "custom_id": user_str, "reference_id": "prod-once" }]
                }))
                .into_response(),
                (Method::POST, "/v1/notifications/verify-webhook-signature") => {
                    Json(json!({ "verification_status": "SUCCESS" })).into_response()
                }
                _ => StatusCode::NOT_FOUND.into_response(),
            }
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let provider = client(endpoint).with_billing(
        AppOrigin::new("https://app.example.test").unwrap(),
        Arc::new(EmptyLookup),
    );

    // Quantity checkout sends quantity="3" and 36-char PayPal-Request-Id.
    let checkout = provider.billing().checkout.unwrap();
    let change = checkout
        .checkout_quantity(user, "P-SEATS", NonZeroU32::new(3).unwrap())
        .await
        .unwrap();
    assert!(matches!(
        change,
        SubscriptionChange::Checkout { url } if url.contains("ba_token=BA-3")
    ));

    // Elapsed next_billing_time is rejected; CREATED order is rejected; plan lookup failure still verifies.
    assert!(
        provider
            .verify_subscription_for(user, "I-ELAPSED")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        provider
            .verify_subscription_for(user, "ORD-CREATED")
            .await
            .unwrap()
            .is_none()
    );
    let verified = provider
        .verify_subscription_for(user, "I-NOPLAN")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(verified.product_id, "P-MISSING");
    assert_eq!(verified.price_id.as_deref(), Some("P-MISSING"));
    assert_eq!(verified.data["userId"], user.to_string());

    // Signed webhook notifications: invalid billing date tolerated, transaction_id exposed, entitlement mapped.
    let mut headers = HeaderMap::new();
    for (name, value) in [
        ("paypal-auth-algo", "SHA256withRSA"),
        (
            "paypal-cert-url",
            "https://api-m.sandbox.paypal.com/v1/notifications/certs/CERT-1",
        ),
        ("paypal-transmission-id", "tx-1"),
        ("paypal-transmission-sig", "sig-1"),
        ("paypal-transmission-time", "2026-07-01T10:00:00Z"),
    ] {
        headers.insert(name, HeaderValue::from_static(value));
    }

    let activated_body = serde_json::to_vec(&json!({
        "id": "WH-ACT",
        "event_type": "BILLING.SUBSCRIPTION.ACTIVATED",
        "resource": {
            "id": "I-NOPLAN",
            "status": "ACTIVE",
            "plan_id": "P-MISSING",
            "subscriber": { "payer_id": "PAYER-2" },
            "billing_info": { "next_billing_time": "not-a-date" }
        }
    }))
    .unwrap();
    let handled = provider
        .handle_webhook(&headers, &activated_body)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(handled.kind, "created");
    let sub = handled.subscription.unwrap();
    assert_eq!(sub.transaction_id.as_deref(), Some("I-NOPLAN"));
    assert_eq!(sub.expires_at, None);
    assert!(sub.is_active);

    let payment_notif = provider
        .verify_notification(&headers, &activated_body)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(payment_notif.id, "WH-ACT");
    assert_eq!(payment_notif.event_type, "created");
    assert_eq!(payment_notif.transaction_id, "I-NOPLAN");
    assert!(matches!(
        payment_notif.entitlement,
        NotificationEntitlement::Renew {
            auto_renews: Some(true),
            ..
        }
    ));

    let canceled_body = serde_json::to_vec(&json!({
        "id": "WH-CAN",
        "event_type": "BILLING.SUBSCRIPTION.CANCELLED",
        "resource": { "id": "I-NOPLAN", "status": "CANCELLED", "plan_id": "P-MISSING" }
    }))
    .unwrap();
    let revoke = provider
        .verify_notification(&headers, &canceled_body)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(revoke.event_type, "canceled");
    assert_eq!(revoke.entitlement, NotificationEntitlement::Revoke);

    let suspended_body = serde_json::to_vec(&json!({
        "id": "WH-SUS",
        "event_type": "BILLING.SUBSCRIPTION.SUSPENDED",
        "resource": { "id": "I-NOPLAN", "status": "SUSPENDED" }
    }))
    .unwrap();
    let observe = provider
        .verify_notification(&headers, &suspended_body)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(observe.event_type, "paused");
    assert_eq!(observe.entitlement, NotificationEntitlement::Observe);

    let passthrough_body = serde_json::to_vec(&json!({
        "id": "WH-OTHER",
        "event_type": "VAULT.PAYMENT-TOKEN.CREATED",
        "resource": {}
    }))
    .unwrap();
    let other = provider
        .handle_webhook(&headers, &passthrough_body)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(other.kind, "VAULT.PAYMENT-TOKEN.CREATED");
    assert!(other.subscription.is_none());
    assert!(
        provider
            .verify_notification(&headers, &passthrough_body)
            .await
            .unwrap()
            .is_none()
    );

    // Non-PayPal cert URL is rejected before hitting the network.
    headers.insert(
        "paypal-cert-url",
        HeaderValue::from_static("https://evil.example/cert.pem"),
    );
    assert_eq!(
        provider
            .verify_notification(&headers, &activated_body)
            .await
            .unwrap_err(),
        PaymentError::InvalidSignature
    );
    server.abort();
}

struct Stored {
    user: Uuid,
}

#[async_trait]
impl PaymentAccountLookup for Stored {
    async fn lookup(
        &self,
        user: Uuid,
        provider: &str,
    ) -> Result<Option<CustomerPayment>, PaymentError> {
        assert_eq!(provider, "paypal");
        Ok((user == self.user).then(|| CustomerPayment {
            data: json!({"subscriptionId":"I-rust-active","customerId":"rust-payer"}),
            transaction: Some("I-rust-active".into()),
        }))
    }
}

fn client(base_url: String) -> PayPal {
    PayPal::new(
        Some("rust-client"),
        Some("rust-secret-fixture"),
        Config {
            base_url,
            webhook_id: Some("rust-webhook".into()),
            ..Config::default()
        },
    )
    .unwrap()
}

async fn start() -> (Fixture, String, tokio::task::JoinHandle<()>) {
    let fixture = Fixture {
        user: Uuid::new_v4(),
        token_calls: Arc::new(AtomicUsize::new(0)),
        captures: Arc::new(AtomicUsize::new(0)),
        cancels: Arc::new(AtomicUsize::new(0)),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new()
        .fallback(any(handle))
        .with_state(fixture.clone());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (fixture, endpoint, task)
}

async fn handle(State(fixture): State<Fixture>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path();
    let raw = to_bytes(body, 1024 * 1024).await.unwrap();
    if path == "/v1/oauth2/token" {
        assert_eq!(parts.method, Method::POST);
        assert_eq!(
            parts.headers[header::AUTHORIZATION],
            format!(
                "Basic {}",
                STANDARD.encode("rust-client:rust-secret-fixture")
            )
        );
        assert_eq!(&raw[..], b"grant_type=client_credentials");
        fixture.token_calls.fetch_add(1, Ordering::Relaxed);
        return Json(json!({"access_token":"rust-token","expires_in":300})).into_response();
    }
    assert_eq!(parts.headers[header::AUTHORIZATION], "Bearer rust-token");
    let body: Value = if raw.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&raw).unwrap()
    };
    let approval = json!([{"rel":"approve","href":"https://www.sandbox.paypal.com/checkoutnow?token=rust-approval"}]);
    match (parts.method, path) {
        (Method::POST, "/v1/catalogs/products") => {
            assert_eq!(body, json!({"name":"Rust product","type":"SERVICE","category":"SOFTWARE"}));
            Json(json!({"id":"PROD-rust-plan"})).into_response()
        }
        (Method::POST, "/v1/billing/plans") => {
            assert_eq!(body["billing_cycles"][0]["pricing_scheme"]["fixed_price"], json!({"value":"12.00","currency_code":"USD"}));
            assert_eq!(body["billing_cycles"][0]["frequency"], json!({"interval_unit":"MONTH","interval_count":1}));
            Json(json!({"id":"P-rust-current"})).into_response()
        }
        (Method::GET, "/v1/billing/plans/P-rust-current") => Json(json!({"id":"P-rust-current","product_id":"PROD-rust-plan"})).into_response(),
        (Method::POST, "/v1/billing/subscriptions") => {
            assert_eq!(parts.headers["paypal-request-id"], "rust-sub-key");
            assert_eq!(body["custom_id"], fixture.user.to_string());
            assert_eq!(body["application_context"]["user_action"], "SUBSCRIBE_NOW");
            Json(json!({"id":"I-rust-active","plan_id":"P-rust-current","status":"APPROVAL_PENDING","links":approval})).into_response()
        }
        (Method::GET, "/v1/billing/subscriptions/I-rust-active") => Json(json!({
            "id":"I-rust-active","plan_id":"P-rust-current","status":"ACTIVE","custom_id":fixture.user,
            "subscriber":{"payer_id":"rust-payer"},"billing_info":{"next_billing_time":"2099-01-01T00:00:00Z"},
        })).into_response(),
        (Method::GET, "/v1/billing/subscriptions/I-rust-pending") => Json(json!({"id":"I-rust-pending","plan_id":"P-rust-current","status":"APPROVED","custom_id":fixture.user})).into_response(),
        (Method::POST, "/v1/billing/subscriptions/I-rust-active/revise") => {
            assert_eq!(body, json!({"plan_id":"P-rust-new"}));
            Json(json!({"id":"I-rust-active","plan_id":"P-rust-new","status":"APPROVED","links":approval})).into_response()
        }
        (Method::POST, "/v1/billing/subscriptions/I-rust-active/cancel") => {
            assert_eq!(body["reason"], "Canceled by the subscriber");
            fixture.cancels.fetch_add(1, Ordering::Relaxed);
            StatusCode::NO_CONTENT.into_response()
        }
        (Method::POST, "/v2/checkout/orders") => {
            assert_eq!(parts.headers["paypal-request-id"], "rust-sub-key");
            assert_eq!(body["purchase_units"][0], json!({"custom_id":fixture.user,"reference_id":"rust-product","amount":{"value":"10.00","currency_code":"USD"}}));
            Json(json!({"id":"rust-approved","status":"CREATED","links":approval})).into_response()
        }
        (Method::GET, "/v2/checkout/orders/rust-approved") => Json(json!({"id":"rust-approved","status":"APPROVED","purchase_units":[{"custom_id":fixture.user,"reference_id":"rust-product"}],"payer":{"payer_id":"rust-payer"}})).into_response(),
        (Method::POST, "/v2/checkout/orders/rust-approved/capture") => {
            assert_eq!(parts.headers["paypal-request-id"], "rust-approved");
            fixture.captures.fetch_add(1, Ordering::Relaxed);
            Json(json!({"id":"rust-approved","status":"COMPLETED","purchase_units":[{"payments":{"captures":[{"id":"rust-capture","status":"COMPLETED"}]}}]})).into_response()
        }
        (Method::POST, "/v1/notifications/verify-webhook-signature") => {
            assert_eq!(body["transmission_id"], "rust-transmission");
            assert_eq!(body["webhook_id"], "rust-webhook");
            assert_eq!(body["auth_algo"], "SHA256withRSA");
            let result = if body["webhook_event"]["id"] == "rust-verified" { "SUCCESS" } else { "FAILURE" };
            Json(json!({"verification_status":result})).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}
