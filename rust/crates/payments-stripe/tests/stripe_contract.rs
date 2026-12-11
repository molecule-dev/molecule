use std::collections::BTreeMap;
use std::io::Write;
use std::num::{NonZeroU32, NonZeroU64};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use axum::body::to_bytes;
use axum::extract::{Request, State};
use axum::http::{Method, StatusCode, header};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use molecule_api::http::HttpError;
use molecule_api::payments::{
    AppOrigin, CustomerPayment, PaymentAccountLookup, PaymentError, PaymentProvider,
    SetupIntentParams, SubscriptionChange, SubscriptionStatus,
};
use molecule_api_payments_stripe::{
    AccountLinkType, BusinessProfile, CheckoutOptions, ConnectedAccountType, CreateAccountLink,
    CreateConnectedAccount, CreatePayout, CreateTransfer, OffSessionCharge, PayoutMethod,
    ProrationBehavior, Stripe, Subscription, SubscriptionPaymentBehavior, SubscriptionUpdate,
    UpdatedItem, UsageOverage, status, verify_connect_webhook, verify_subscription_webhook,
    verify_webhook,
};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use url::Url;
use uuid::Uuid;

#[derive(Debug, Eq, PartialEq)]
struct Recorded {
    method: Method,
    path: String,
    key: Option<String>,
    account: Option<String>,
    fields: BTreeMap<String, String>,
}

#[tokio::test]
#[ignore = "requires the published Stripe package"]
async fn stripe_subscription_updates_match_published_seat_and_proration_options() {
    let module = std::env::var("MOLECULE_TEST_STRIPE_JS_MODULE")
        .expect("configure the published Stripe provider");
    let (observed, mut requests) = mpsc::unbounded_channel::<Recorded>();
    let app = Router::new().fallback(serve).with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let endpoint = format!("http://{address}");
    let stripe = Stripe::with_endpoint("sk_test_rust_fixture", &endpoint).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let updated = stripe
        .update_subscription(
            "sub_rust_fixture",
            SubscriptionUpdate {
                items: vec![
                    UpdatedItem {
                        id: "si_rust_fixture".to_owned(),
                        price_id: "price_rust_subsequent".to_owned(),
                        quantity: Some(7),
                    },
                    UpdatedItem {
                        id: "si_rust_seats".to_owned(),
                        price_id: "price_rust_seats".to_owned(),
                        quantity: None,
                    },
                ],
                cancel_at_period_end: Some(false),
                proration: Some(ProrationBehavior::CreateProrations),
                payment: Some(SubscriptionPaymentBehavior::PendingIfIncomplete),
                idempotency_key: Some("rust-subscription-seats".to_owned()),
            },
        )
        .await
        .unwrap();
    let reference =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/subscription-update-reference.mjs");
    let result = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_remove("STRIPE_SECRET_KEY")
            .arg(reference)
            .arg(module)
            .arg(address.port().to_string())
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    server.abort();
    assert!(
        result.status.success(),
        "published Stripe subscription update failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    let published: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(json!(updated.id), published["id"]);
    assert_eq!(json!(updated.customer_id()), published["customer"]);
    assert_eq!(json!(updated.status), published["status"]);
    assert_eq!(
        json!(updated.cancel_at_period_end),
        published["cancel_at_period_end"]
    );
    assert_eq!(
        json!(updated.items.data[0].quantity),
        published["items"]["data"][0]["quantity"]
    );
    let mut native = requests.try_recv().unwrap();
    let mut javascript = requests.try_recv().unwrap();
    assert_eq!(native.key.as_deref(), Some("rust-subscription-seats"));
    javascript.key = None;
    native.key = None;
    assert_eq!(native, javascript);
    assert_eq!(native.fields["items[0][quantity]"], "7");
    assert!(!native.fields.contains_key("items[1][quantity]"));
    assert_eq!(native.fields["cancel_at_period_end"], "false");
    assert!(requests.try_recv().is_err());
}

#[tokio::test]
#[ignore = "requires the published Stripe package"]
async fn stripe_off_session_charge_matches_published_settlement_and_declines() {
    let module = std::env::var("MOLECULE_TEST_STRIPE_JS_MODULE")
        .expect("configure the published Stripe provider");
    let (observed, mut requests) = mpsc::unbounded_channel::<Recorded>();
    let app = Router::new().fallback(serve).with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let endpoint = format!("http://{address}");
    let stripe = Stripe::with_endpoint("sk_test_rust_fixture", &endpoint).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut native = Vec::new();
    for (customer_id, method, label) in [
        ("cus_rust_fixture", Some("pm_rust_settled"), "rust-settled"),
        ("cus_rust_default", None, "rust-default"),
        ("cus_rust_fallback", None, "rust-fallback"),
        ("cus_rust_no_card", None, "rust-no-card"),
    ] {
        let charge = stripe
            .charge_off_session(OffSessionCharge {
                customer_id: customer_id.to_owned(),
                amount_cents: NonZeroU64::new(650).unwrap(),
                currency: None,
                payment_method_id: method.map(str::to_owned),
                description: Some("Rust fixture payment".to_owned()),
                metadata: BTreeMap::from([("rust-scope".to_owned(), label.to_owned())]),
                idempotency_key: label.to_owned(),
            })
            .await
            .unwrap();
        native.push(json!(charge));
    }
    let reference = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/off-session-reference.mjs");
    let result = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_remove("STRIPE_SECRET_KEY")
            .arg(reference)
            .arg(module)
            .arg(address.port().to_string())
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    server.abort();
    assert!(
        result.status.success(),
        "published Stripe payment fixture failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        native,
        serde_json::from_slice::<Vec<Value>>(&result.stdout).unwrap()
    );
    assert_eq!(native[0]["amountCents"], 630);
    assert_eq!(native[1]["status"], "requires_action");
    assert_eq!(native[2]["declineCode"], "insufficient_funds");
    assert_eq!(native[3]["id"], Value::Null);
    let observed: Vec<_> = std::iter::from_fn(|| requests.try_recv().ok()).collect();
    assert_eq!(observed.len(), 16);
    assert_eq!(observed[..8], observed[8..]);
    assert_eq!(
        observed[..8]
            .iter()
            .filter(|request| request.method == Method::POST)
            .count(),
        3
    );
    assert_eq!(observed[0].fields["off_session"], "true");
    assert_eq!(
        observed[0].fields["automatic_payment_methods[allow_redirects]"],
        "never"
    );
}

#[tokio::test]
#[ignore = "requires the published Stripe package"]
async fn stripe_connect_money_requests_match_published_account_scoping() {
    let module = std::env::var("MOLECULE_TEST_STRIPE_JS_MODULE")
        .expect("configure the published Stripe provider");
    let (observed, mut requests) = mpsc::unbounded_channel::<Recorded>();
    let app = Router::new().fallback(serve).with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let endpoint = format!("http://{address}");
    let stripe = Stripe::with_endpoint("sk_test_rust_fixture", &endpoint).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let metadata = || {
        BTreeMap::from([(
            "rust-scope".to_owned(),
            "rust-connect-money-fixture".to_owned(),
        )])
    };
    let mut native = Vec::new();
    for source in [None, Some("ch_rust_source")] {
        let transfer = stripe
            .create_transfer(CreateTransfer {
                amount: NonZeroU64::new(1540).unwrap(),
                currency: "usd".to_owned(),
                destination: "acct_rust_fixture".to_owned(),
                source_transaction: source.map(str::to_owned),
                transfer_group: source.map(|_| "rust-transfer-group".to_owned()),
                metadata: metadata(),
                idempotency_key: Some(
                    if source.is_some() {
                        "rust-transfer-charge"
                    } else {
                        "rust-transfer"
                    }
                    .to_owned(),
                ),
            })
            .await
            .unwrap();
        native.push(json!(transfer));
    }
    for (method, key) in [
        (None, "rust-payout"),
        (Some(PayoutMethod::Instant), "rust-payout-instant"),
    ] {
        let payout = stripe
            .create_payout(CreatePayout {
                account_id: "acct_rust_fixture".to_owned(),
                amount: NonZeroU64::new(1320).unwrap(),
                currency: "usd".to_owned(),
                method,
                metadata: metadata(),
                idempotency_key: Some(key.to_owned()),
            })
            .await
            .unwrap();
        native.push(json!(payout));
    }
    let reference = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/connect-money-reference.mjs");
    let result = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_remove("STRIPE_SECRET_KEY")
            .arg(reference)
            .arg(module)
            .arg(address.port().to_string())
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    server.abort();
    assert!(
        result.status.success(),
        "published Stripe money fixture failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        native,
        serde_json::from_slice::<Vec<Value>>(&result.stdout).unwrap()
    );
    let observed: Vec<_> = std::iter::from_fn(|| requests.try_recv().ok()).collect();
    assert_eq!(observed.len(), 8);
    assert_eq!(observed[..4], observed[4..]);
    assert!(
        observed[..2]
            .iter()
            .all(|request| request.account.is_none())
    );
    assert!(
        observed[2..4]
            .iter()
            .all(|request| request.account.as_deref() == Some("acct_rust_fixture"))
    );
    assert_eq!(observed[1].fields["source_transaction"], "ch_rust_source");
    assert!(!observed[2].fields.contains_key("method"));
    assert_eq!(observed[3].fields["method"], "instant");
}

#[tokio::test]
#[ignore = "requires the published Stripe package"]
async fn stripe_connect_onboarding_matches_published_http_payloads() {
    let module = std::env::var("MOLECULE_TEST_STRIPE_JS_MODULE")
        .expect("configure the published Stripe provider");
    let (observed, mut requests) = mpsc::unbounded_channel::<Recorded>();
    let app = Router::new().fallback(serve).with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let endpoint = format!("http://{address}");
    let stripe = Stripe::with_endpoint("sk_test_rust_fixture", &endpoint).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let account = stripe
        .create_connected_account(CreateConnectedAccount {
            account_type: ConnectedAccountType::Express,
            country: "US".to_owned(),
            email: "rust-seller@example.test".to_owned(),
            business_profile: Some(BusinessProfile {
                name: Some("Rust fixture shop".to_owned()),
                url: Some(Url::parse("https://rust-fixture.example.test/").unwrap()),
                product_description: Some("Sample books & prints".to_owned()),
                support_email: Some("rust-support@example.test".to_owned()),
                support_phone: None,
                mcc: Some("5942".to_owned()),
            }),
            metadata: BTreeMap::from([("rust-scope".to_owned(), "rust-onboarding".to_owned())]),
            idempotency_key: Some("rust-account-fixture".to_owned()),
        })
        .await
        .unwrap();
    let mut native = vec![json!(account)];
    for (link_type, suffix) in [
        (AccountLinkType::Onboarding, "onboarding"),
        (AccountLinkType::Update, "update"),
    ] {
        let link = stripe
            .create_account_link(CreateAccountLink {
                account_id: account.id.clone(),
                return_url: Url::parse("https://rust-fixture.example.test/return?ref=rust")
                    .unwrap(),
                refresh_url: Url::parse("https://rust-fixture.example.test/refresh").unwrap(),
                link_type,
                idempotency_key: Some(format!("rust-link-{suffix}")),
            })
            .await
            .unwrap();
        native.push(json!(link));
    }
    let reference =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/connect-onboarding-reference.mjs");
    let result = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_remove("STRIPE_SECRET_KEY")
            .arg(reference)
            .arg(module)
            .arg(address.port().to_string())
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    server.abort();
    assert!(
        result.status.success(),
        "published Stripe onboarding failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        native,
        serde_json::from_slice::<Vec<Value>>(&result.stdout).unwrap()
    );
    let observed: Vec<_> = std::iter::from_fn(|| requests.try_recv().ok()).collect();
    assert_eq!(observed.len(), 6);
    assert_eq!(observed[..3], observed[3..]);
    assert_eq!(
        observed[0].fields["metadata[rust-scope]"],
        "rust-onboarding"
    );
    assert!(
        !observed[0]
            .fields
            .contains_key("business_profile[support_phone]")
    );
    assert_eq!(observed[1].fields["type"], "account_onboarding");
    assert_eq!(observed[2].fields["type"], "account_update");
}

struct Accounts {
    active: Uuid,
    unpaid: Uuid,
    mismatched: Uuid,
}

#[tokio::test]
#[ignore = "requires the published Stripe package"]
async fn stripe_usage_overage_matches_published_idempotent_invoice_items() {
    let module = std::env::var("MOLECULE_TEST_STRIPE_JS_MODULE")
        .expect("configure the published Stripe provider");
    let (observed, mut requests) = mpsc::unbounded_channel::<Recorded>();
    let app = Router::new().fallback(serve).with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let endpoint = format!("http://{address}");
    let stripe = Stripe::with_endpoint("sk_test_rust_fixture", &endpoint).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut native = Vec::new();
    for attached in [false, true] {
        let invoice = stripe
            .report_usage_overage(UsageOverage {
                customer_id: "cus_rust_fixture".to_owned(),
                amount_cents: NonZeroU64::new(424).unwrap(),
                currency: attached.then(|| "eur".to_owned()),
                price_id: "price_rust_overage".to_owned(),
                subscription_id: attached.then(|| "sub_rust_fixture".to_owned()),
                description: attached.then(|| "Rust fixture usage".to_owned()),
                metadata: BTreeMap::from([
                    ("rust-period".to_owned(), "rust-2026-12".to_owned()),
                    ("overagePriceId".to_owned(), "rust-ignored".to_owned()),
                ]),
                idempotency_key: if attached {
                    "rust-period-subscription"
                } else {
                    "rust-period-customer"
                }
                .to_owned(),
            })
            .await
            .unwrap();
        native.push(json!(invoice));
    }
    let reference = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/usage-overage-reference.mjs");
    let result = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_remove("STRIPE_SECRET_KEY")
            .arg(reference)
            .arg(module)
            .arg(address.port().to_string())
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    server.abort();
    assert!(
        result.status.success(),
        "published Stripe invoice fixture failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        native,
        serde_json::from_slice::<Vec<Value>>(&result.stdout).unwrap()
    );
    let observed: Vec<_> = std::iter::from_fn(|| requests.try_recv().ok()).collect();
    assert_eq!(observed.len(), 4);
    assert_eq!(observed[..2], observed[2..]);
    assert_eq!(observed[0].fields["currency"], "usd");
    assert!(!observed[0].fields.contains_key("subscription"));
    assert_eq!(observed[1].fields["subscription"], "sub_rust_fixture");
    assert_eq!(
        observed[1].fields["metadata[overagePriceId]"],
        "price_rust_overage"
    );
}

#[tokio::test]
#[ignore = "requires the published Stripe package"]
async fn stripe_connect_account_status_matches_the_published_provider() {
    let module = std::env::var("MOLECULE_TEST_STRIPE_JS_MODULE")
        .expect("configure the published Stripe provider");
    let gateway = Router::new().fallback(|request: Request| async move {
        assert_eq!(request.method(), Method::GET);
        let id = request
            .uri()
            .path()
            .strip_prefix("/v1/accounts/")
            .expect("Stripe Connect account status request");
        let result = match id {
            "acct_rust_ready" => {
                json!({"id":id,"charges_enabled":true,"payouts_enabled":true,"type":"standard","requirements":{"currently_due":[]}})
            }
            "acct_rust_pending" => {
                json!({"id":id,"charges_enabled":false,"payouts_enabled":true,"type":"express","requirements":{"currently_due":["business_profile.url","external_account"]}})
            }
            "acct_rust_legacy" => {
                json!({"id":id,"charges_enabled":null,"requirements":null})
            }
            "acct_rust_mismatch" => json!({"id":"acct_rust_other"}),
            _ => json!({"id":id,"requirements":{"currently_due":null}}),
        };
        Json(result)
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let origin = format!("http://{address}");
    let server = tokio::spawn(async move { axum::serve(listener, gateway).await.unwrap() });
    let provider = Stripe::with_endpoint("sk_test_rust_fixture", &origin).unwrap();
    let ids = [
        "acct_rust_ready",
        "acct_rust_pending",
        "acct_rust_legacy",
        "acct_rust_unreported",
    ];
    let mut native = Vec::new();
    for id in ids {
        native.push(json!(provider.get_account_status(id).await.unwrap()));
    }
    assert_eq!(native[0]["requirementsCurrent"], true);
    assert_eq!(native[1]["requirementsCurrent"], false);
    assert_eq!(native[2]["chargesEnabled"], false);
    assert!(native[2].get("type").is_none());
    assert!(matches!(
        provider.get_account_status("acct_rust_mismatch").await,
        Err(PaymentError::OwnershipMismatch)
    ));
    let reference =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/connect-status-reference.mjs");
    let result = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_remove("STRIPE_SECRET_KEY")
            .arg(reference)
            .arg(module)
            .arg(address.port().to_string())
            .args(ids)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    server.abort();
    assert!(
        result.status.success(),
        "published Stripe Connect comparison failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        native,
        serde_json::from_slice::<Vec<Value>>(&result.stdout).unwrap()
    );
}

#[tokio::test]
#[ignore = "requires a configured Stripe sandbox key and reads only its account"]
async fn stripe_connect_reads_the_configured_sandbox_account_without_mutations() {
    let key = std::env::var("STRIPE_SECRET_KEY").expect("Stripe sandbox secret key is missing");
    assert!(
        key.starts_with("sk_test_") || key.starts_with("rk_test_"),
        "Stripe credential must be test mode"
    );
    let provider = Stripe::new(&key).unwrap();
    let platform = provider.get_platform_account_status().await.unwrap();
    let account = provider.get_account_status(&platform.id).await.unwrap();
    assert!(
        platform == account,
        "Stripe account scope or requirements diverged"
    );
    assert_eq!(
        account.requirements_current,
        account.currently_due.is_empty()
    );
}

#[async_trait]
impl PaymentAccountLookup for Accounts {
    async fn lookup(
        &self,
        user: Uuid,
        provider: &str,
    ) -> Result<Option<CustomerPayment>, PaymentError> {
        assert_eq!(provider, "stripe");
        let (customer, subscription) = if user == self.active {
            ("cus_rust_fixture", "sub_rust_fixture")
        } else if user == self.unpaid {
            ("cus_rust_fixture", "sub_rust_unpaid")
        } else if user == self.mismatched {
            ("cus_rust_other_tenant", "sub_rust_fixture")
        } else {
            return Ok(None);
        };
        Ok(Some(CustomerPayment {
            data: json!({"customerId": customer}),
            transaction: Some(subscription.to_owned()),
        }))
    }
}

#[tokio::test]
async fn stripe_billing_changes_only_owned_paid_subscriptions_and_uses_same_origin_links() {
    let (observed, mut requests) = mpsc::unbounded_channel::<Recorded>();
    let app = Router::new().fallback(serve).with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let provider = Stripe::with_endpoint(
        "sk_test_rust_fixture",
        &format!("http://{}", listener.local_addr().unwrap()),
    )
    .unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    assert!(provider.billing().checkout.is_none());
    let accounts = Accounts {
        active: Uuid::new_v4(),
        unpaid: Uuid::new_v4(),
        mismatched: Uuid::new_v4(),
    };
    let (active, unpaid, mismatched) = (accounts.active, accounts.unpaid, accounts.mismatched);
    let provider = provider
        .with_payment_records(
            Arc::new(accounts),
            AppOrigin::new("https://app.example").unwrap(),
            None,
            Some("billing"),
        )
        .unwrap();
    let operations = provider.billing();
    let checkout = operations.checkout.unwrap();
    let new_user = Uuid::new_v4();
    let price = "price_rust_fixture";
    assert!(matches!(
        checkout.checkout(new_user, price).await.unwrap(),
        SubscriptionChange::Checkout { .. }
    ));
    let new = requests.try_recv().unwrap();
    assert_eq!(
        new.fields["success_url"],
        "https://app.example/plan-updated?provider=stripe&sessionId={CHECKOUT_SESSION_ID}"
    );
    assert_eq!(new.fields["cancel_url"], "https://app.example/billing");
    assert_eq!(new.fields["client_reference_id"], new_user.to_string());
    assert_eq!(new.key.as_ref().map(String::len), Some(64));
    assert!(matches!(
        checkout
            .checkout_quantity(new_user, price, NonZeroU32::new(4).unwrap())
            .await
            .unwrap(),
        SubscriptionChange::Checkout { .. }
    ));
    let seats = requests.try_recv().unwrap();
    assert_eq!(seats.fields["line_items[0][quantity]"], "4");
    assert_ne!(seats.key, new.key);
    assert!(
        matches!(checkout.checkout(active, price).await.unwrap(), SubscriptionChange::Updated { subscription: Some(update) } if update.auto_renews == Some(true) && update.expires_at.is_some())
    );
    assert_eq!(requests.try_recv().unwrap().method, Method::GET);
    let changed = requests.try_recv().unwrap();
    assert_eq!(changed.method, Method::POST);
    assert_eq!(changed.fields["proration_behavior"], "always_invoice");
    assert_eq!(changed.fields["payment_behavior"], "error_if_incomplete");
    assert_eq!(changed.fields["items[0][price]"], price);
    assert_eq!(changed.fields["items[0][quantity]"], "1");
    assert!(matches!(
        checkout
            .checkout_quantity(active, price, NonZeroU32::new(3).unwrap())
            .await
            .unwrap(),
        SubscriptionChange::Updated { .. }
    ));
    assert_eq!(requests.try_recv().unwrap().method, Method::GET);
    assert_eq!(
        requests.try_recv().unwrap().fields["items[0][quantity]"],
        "3"
    );
    assert!(matches!(
        checkout.checkout(unpaid, price).await.unwrap(),
        SubscriptionChange::Unchanged
    ));
    assert_eq!(requests.try_recv().unwrap().method, Method::GET);
    assert!(matches!(
        checkout.checkout(mismatched, price).await,
        Err(PaymentError::InvalidInput)
    ));
    assert_eq!(requests.try_recv().unwrap().method, Method::GET);
    assert!(
        operations
            .cancellation
            .unwrap()
            .cancel(active)
            .await
            .unwrap()
    );
    assert_eq!(requests.try_recv().unwrap().method, Method::GET);
    assert_eq!(
        requests.try_recv().unwrap().fields["cancel_at_period_end"],
        "true"
    );
    let portal = operations.portal.unwrap();
    assert!(
        portal
            .portal(new_user, "https://app.example/billing")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        portal
            .portal(active, "https://elsewhere.example/billing")
            .await
            .unwrap()
            .is_some()
    );
    let request = requests.try_recv().unwrap();
    assert_eq!(request.fields["customer"], "cus_rust_fixture");
    assert_eq!(request.fields["return_url"], "https://app.example/");
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[tokio::test]
async fn stripe_checkout_subscription_and_card_protocol() {
    let (observed, mut requests) = mpsc::unbounded_channel::<Recorded>();
    let app = Router::new().fallback(serve).with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Stripe::with_endpoint("sk_test_rust_fixture", &endpoint).unwrap();
    let metadata = BTreeMap::from([("rust-resource".to_owned(), "rust-fixture".to_owned())]);
    let checkout = provider
        .checkout(CheckoutOptions {
            price_id: "price_rust_fixture".to_owned(),
            quantity: NonZeroU32::new(4).unwrap(),
            success_url: Url::parse("https://example.test/plan-updated").unwrap(),
            cancel_url: Url::parse("https://example.test/plan-canceled").unwrap(),
            customer_id: None,
            client_reference_id: "rust-viewer".to_owned(),
            metadata: metadata.clone(),
            idempotency_key: Some("rust-checkout".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(checkout.id, "cs_test_rust_fixture");
    let outgoing = requests.try_recv().unwrap();
    assert_eq!(outgoing.method, Method::POST);
    assert_eq!(outgoing.path, "/v1/checkout/sessions");
    assert_eq!(outgoing.key.as_deref(), Some("rust-checkout"));
    assert_eq!(outgoing.fields["line_items[0][quantity]"], "4");
    assert_eq!(
        outgoing.fields["line_items[0][price]"],
        "price_rust_fixture"
    );
    assert_eq!(outgoing.fields["client_reference_id"], "rust-viewer");
    assert_eq!(outgoing.fields["metadata[rust-resource]"], "rust-fixture");
    assert_eq!(
        outgoing.fields["subscription_data[metadata][rust-resource]"],
        "rust-fixture"
    );

    let verified = provider
        .verify_subscription("cs_test_rust_fixture")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(verified.product_id, "prod_rust_fixture");
    assert_eq!(verified.price_id.as_deref(), Some("price_rust_fixture"));
    assert_eq!(verified.transaction_id.as_deref(), Some("sub_rust_fixture"));
    assert_eq!(verified.data["customerId"], "cus_rust_fixture");
    assert_eq!(verified.data["clientReferenceId"], "rust-viewer");
    assert_eq!(verified.data["viaCheckoutSession"], true);
    assert_eq!(requests.try_recv().unwrap().method, Method::GET);
    assert_eq!(
        requests.try_recv().unwrap().fields["expand[]"],
        "items.data"
    );
    assert!(
        provider
            .verify_subscription("sub_rust_unpaid")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        requests.try_recv().unwrap().path,
        "/v1/subscriptions/sub_rust_unpaid"
    );
    assert_eq!(
        provider
            .cancel_subscription("sub_rust_fixture")
            .await
            .unwrap()
            .status,
        "canceled"
    );
    assert_eq!(requests.try_recv().unwrap().method, Method::DELETE);

    let setup = provider
        .setup_intent(SetupIntentParams {
            customer_id: None,
            metadata,
            idempotency_key: Some("rust-setup".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(setup.id, "seti_rust_fixture");
    assert_eq!(setup.customer_id, "cus_rust_fixture");
    assert!(!setup.client_secret.is_empty());
    let customer = requests.try_recv().unwrap();
    assert_eq!(customer.key.as_deref(), Some("rust-setup:customer"));
    assert_eq!(customer.fields["metadata[rust-resource]"], "rust-fixture");
    let intent = requests.try_recv().unwrap();
    assert_eq!(intent.key.as_deref(), Some("rust-setup"));
    assert_eq!(intent.fields["usage"], "off_session");
    assert_eq!(intent.fields["customer"], "cus_rust_fixture");
    assert_eq!(intent.fields["metadata[rust-resource]"], "rust-fixture");
    let card = provider
        .payment_method("pm_rust_fixture")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (
            card.brand.as_str(),
            card.last4.as_str(),
            card.exp_month,
            card.exp_year
        ),
        ("visa", "4242", 12, 2031)
    );
    assert!(
        provider
            .detach_payment_method("pm_rust_fixture")
            .await
            .unwrap()
    );
    assert_eq!(requests.try_recv().unwrap().method, Method::GET);
    assert_eq!(
        requests.try_recv().unwrap().path,
        "/v1/payment_methods/pm_rust_fixture/detach"
    );
    assert_eq!(
        provider.portal("cus_rust_fixture", None).await.unwrap().id,
        "bps_rust_fixture"
    );
    assert_eq!(
        requests.try_recv().unwrap().path,
        "/v1/billing_portal/sessions"
    );
    assert!(matches!(
        provider.get_subscription("../rust-invalid").await,
        Err(PaymentError::InvalidInput)
    ));
    assert!(requests.try_recv().is_err());
    server.abort();
}

fn subscription(state: &str, period_end: i64) -> Value {
    json!({
        "id":"sub_rust_fixture","status":state,"customer":{"id":"cus_rust_fixture"},
        "items":{"data":[{"id":"si_rust_fixture","quantity":4,"price":{"id":"price_rust_fixture","product":"prod_rust_fixture"},"current_period_start":1700000000,"current_period_end":period_end}]},
        "cancel_at_period_end":false,"canceled_at":null,
    })
}

async fn serve(
    State(sender): State<mpsc::UnboundedSender<Recorded>>,
    request: Request,
) -> (StatusCode, Json<Value>) {
    let (parts, body) = request.into_parts();
    assert_eq!(
        parts.headers[header::AUTHORIZATION],
        "Bearer sk_test_rust_fixture"
    );
    let body = to_bytes(body, 16 * 1024).await.unwrap();
    let encoded = if parts.method == Method::GET {
        parts.uri.query().unwrap_or_default().as_bytes()
    } else {
        &body
    };
    let fields: BTreeMap<_, _> = url::form_urlencoded::parse(encoded).into_owned().collect();
    let path = parts.uri.path();
    let mut status = StatusCode::OK;
    let reply = match (parts.method.clone(), path) {
        (Method::POST, "/v1/checkout/sessions") => {
            json!({"id":"cs_test_rust_fixture","url":"https://example.test/checkout"})
        }
        (Method::GET, "/v1/checkout/sessions/cs_test_rust_fixture") => {
            json!({"id":"cs_test_rust_fixture","subscription":{"id":"sub_rust_fixture"},"client_reference_id":"rust-viewer"})
        }
        (Method::GET, "/v1/subscriptions/sub_rust_fixture") => {
            subscription("active", 2_500_000_000)
        }
        (Method::GET, "/v1/subscriptions/sub_rust_unpaid") => {
            let mut item = subscription("unpaid", 2_500_000_000);
            item["id"] = json!("sub_rust_unpaid");
            item
        }
        (Method::POST, "/v1/subscriptions/sub_rust_fixture") => {
            let mut item = subscription("active", 2_500_000_000);
            if let Some(quantity) = fields.get("items[0][quantity]") {
                item["items"]["data"][0]["quantity"] = json!(quantity.parse::<u32>().unwrap());
            }
            if fields
                .get("cancel_at_period_end")
                .is_some_and(|value| value == "true")
            {
                item["cancel_at_period_end"] = json!(true);
            }
            item
        }
        (Method::DELETE, "/v1/subscriptions/sub_rust_fixture") => {
            subscription("canceled", 2_500_000_000)
        }
        (Method::POST, "/v1/customers") => json!({"id":"cus_rust_fixture"}),
        (Method::POST, "/v1/accounts") => json!({"id":"acct_rust_fixture","object":"account"}),
        (Method::POST, "/v1/account_links") => {
            json!({"object":"account_link","url":"https://connect.stripe.com/setup/rust-local-fixture","expires_at":2_000_000_000})
        }
        (Method::POST, "/v1/transfers") => {
            let group = fields.get("transfer_group");
            let destination = if group.is_some() {
                json!({"id":"acct_rust_fixture","object":"account"})
            } else {
                json!("acct_rust_fixture")
            };
            json!({"id":"tr_rust_fixture","object":"transfer","amount":1540,"currency":"usd","destination":destination,"transfer_group":group})
        }
        (Method::POST, "/v1/payouts") => {
            json!({"id":"po_rust_fixture","object":"payout","amount":1320,"currency":"usd","status":"pending","arrival_date":2_000_000_000})
        }
        (Method::POST, "/v1/invoiceitems") => {
            json!({"id":"ii_rust_fixture","object":"invoiceitem","amount":424})
        }
        (Method::GET, "/v1/customers/cus_rust_default") => {
            json!({"id":"cus_rust_default","invoice_settings":{"default_payment_method":{"id":"pm_rust_action"}}})
        }
        (Method::GET, "/v1/customers/cus_rust_fallback") => json!({"id":"cus_rust_fallback"}),
        (Method::GET, "/v1/customers/cus_rust_no_card") => json!({"id":"cus_rust_no_card"}),
        (Method::GET, "/v1/payment_methods") => {
            if fields["customer"] == "cus_rust_fallback" {
                json!({"object":"list","data":[{"id":"pm_rust_decline"}]})
            } else {
                json!({"object":"list","data":[]})
            }
        }
        (Method::POST, "/v1/payment_intents") => match fields["payment_method"].as_str() {
            "pm_rust_settled" => {
                json!({"id":"pi_rust_settled","status":"succeeded","amount_received":630})
            }
            "pm_rust_action" => {
                json!({"id":"pi_rust_action","status":"requires_action","last_payment_error":{"message":"Rust fixture action needed"}})
            }
            "pm_rust_decline" => {
                status = StatusCode::PAYMENT_REQUIRED;
                json!({"error":{"type":"card_error","code":"card_declined","decline_code":"insufficient_funds","message":"Rust fixture card declined","payment_intent":{"id":"pi_rust_decline","status":"requires_payment_method"}}})
            }
            _ => return (StatusCode::NOT_FOUND, Json(json!({}))),
        },
        (Method::POST, "/v1/setup_intents") => {
            json!({"id":"seti_rust_fixture","client_secret":"rust-fixture-value","customer":"cus_rust_fixture"})
        }
        (Method::GET, "/v1/payment_methods/pm_rust_fixture") => {
            json!({"id":"pm_rust_fixture","card":{"brand":"visa","last4":"4242","exp_month":12,"exp_year":2031}})
        }
        (Method::POST, "/v1/payment_methods/pm_rust_fixture/detach") => {
            json!({"id":"pm_rust_fixture"})
        }
        (Method::POST, "/v1/billing_portal/sessions") => {
            json!({"id":"bps_rust_fixture","url":"https://example.test/portal"})
        }
        _ => return (StatusCode::NOT_FOUND, Json(json!({}))),
    };
    sender
        .send(Recorded {
            method: parts.method,
            path: path.to_owned(),
            key: parts
                .headers
                .get("idempotency-key")
                .map(|value| value.to_str().unwrap().to_owned()),
            account: parts
                .headers
                .get("stripe-account")
                .map(|value| value.to_str().unwrap().to_owned()),
            fields,
        })
        .unwrap();
    (status, Json(reply))
}

#[test]
fn stripe_status_and_webhook_contract() {
    assert_eq!(status("incomplete"), SubscriptionStatus::Pending);
    assert_eq!(status("incomplete_expired"), SubscriptionStatus::Expired);
    assert_eq!(status("unpaid"), SubscriptionStatus::PastDue);
    assert!(status("trialing").is_active());
    assert!(!status("rust-unknown").is_active());
    let expired: Subscription =
        serde_json::from_value(subscription("active", 1_700_000_001)).unwrap();
    let now = DateTime::from_timestamp(1_700_000_002, 0).unwrap();
    assert!(expired.verify(now).is_none());
    let normalized = expired.normalized();
    assert_eq!(normalized.current_period_end, Some(1_700_000_001_000));
    assert_eq!(normalized.product_id, "prod_rust_fixture");

    let secret = b"rust-webhook-fixture";
    let payload = br#"{"id":"rust-webhook-event","type":"customer.subscription.created","data":{"object":{"id":"rust-webhook-record"}}}"#;
    let timestamp = now.with_timezone(&Utc).timestamp();
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).unwrap();
    mac.update(format!("{timestamp}.").as_bytes());
    mac.update(payload);
    let digest = hex::encode(mac.finalize().into_bytes());
    let signature = format!(
        "t={timestamp},v0={digest},v1={},v1={digest}",
        "0".repeat(64)
    );
    let tolerance = Duration::from_secs(300);
    let event = verify_webhook(secret, payload, &signature, timestamp, tolerance).unwrap();
    assert_eq!(event.kind, "customer.subscription.created");
    assert_eq!(event.data.object["id"], "rust-webhook-record");
    assert!(matches!(
        verify_webhook(secret, b"rust-tampered", &signature, timestamp, tolerance),
        Err(PaymentError::InvalidSignature)
    ));
    assert!(matches!(
        verify_webhook(secret, payload, &signature, timestamp + 301, tolerance),
        Err(PaymentError::ExpiredSignature)
    ));
    assert!(matches!(
        verify_webhook(
            secret,
            payload,
            &format!("t={timestamp},{signature}"),
            timestamp,
            tolerance
        ),
        Err(PaymentError::InvalidSignature)
    ));
}

#[test]
#[ignore = "requires the published Stripe package"]
fn stripe_connect_signed_event_normalization_matches_the_published_provider() {
    let secret = b"rust-connect-event-fixture-signing-key";
    let now = 1_767_225_624;
    let tolerance = Duration::from_secs(300);
    let mut inputs = Vec::new();
    let mut native = Vec::new();
    for (kind, object, routing) in [
        (
            "account.updated",
            json!({"id":"rust-account-fixture","details_submitted":true}),
            None,
        ),
        (
            "payout.created",
            json!({"id":"rust-payout-fixture","account":"acct_rust_source","amount":500}),
            None,
        ),
        (
            "transfer.created",
            json!({"id":"rust-transfer-fixture","account":"acct_rust_source"}),
            Some("acct_rust_route"),
        ),
        (
            "application_fee.refunded",
            json!({"id":"rust-fee-fixture","refunded":true}),
            None,
        ),
        ("customer.subscription.updated", json!({"account":42}), None),
        ("balance.available", json!(null), None),
    ] {
        let raw =
            json!({"id":"rust-event-fixture","type":kind,"data":{"object":object}}).to_string();
        let mut mac = Hmac::<Sha256>::new_from_slice(secret).unwrap();
        mac.update(format!("{now}.").as_bytes());
        mac.update(raw.as_bytes());
        let signature = format!("t={now},v1={}", hex::encode(mac.finalize().into_bytes()));
        native.push(json!(
            verify_connect_webhook(secret, raw.as_bytes(), &signature, routing, now, tolerance)
                .unwrap()
        ));
        inputs.push(json!({"body":raw,"signature":signature,"routing":routing}));
    }
    assert_eq!(
        native,
        published_webhook_fixtures(secret, now, inputs, false)
    );
}

#[test]
#[ignore = "requires the published Stripe package"]
fn stripe_subscription_webhooks_match_published_entitlement_projection() {
    let secret = b"rust-subscription-event-fixture-signing-key";
    let now = 1_767_225_624;
    let tolerance = Duration::from_secs(300);
    let mut active = subscription("active", 2_500_000_000);
    active["customer"] = json!("cus_rust_fixture");
    let mut unpaid = active.clone();
    unpaid["status"] = json!("past_due");
    unpaid["items"]["data"][0]
        .as_object_mut()
        .unwrap()
        .remove("current_period_end");
    unpaid["current_period_end"] = json!(2_510_000_000_i64);
    let mut canceled = active.clone();
    canceled["status"] = json!("canceled");
    canceled["canceled_at"] = json!(now);
    let mut paused = active.clone();
    paused["status"] = json!("paused");
    paused["cancel_at_period_end"] = json!(true);
    let mut inputs = Vec::new();
    let mut native = Vec::new();
    for (kind, object) in [
        ("customer.subscription.created", active),
        ("customer.subscription.updated", unpaid),
        ("customer.subscription.deleted", canceled),
        ("customer.subscription.paused", paused),
        (
            "checkout.session.completed",
            json!({"id":"rust-checkout-fixture"}),
        ),
    ] {
        let body = json!({"id":"rust-subscription-fixture","type":kind,"data":{"object":object}})
            .to_string();
        let mut mac = Hmac::<Sha256>::new_from_slice(secret).unwrap();
        mac.update(format!("{now}.").as_bytes());
        mac.update(body.as_bytes());
        let signature = format!("t={now},v1={}", hex::encode(mac.finalize().into_bytes()));
        native.push(json!(
            verify_subscription_webhook(secret, body.as_bytes(), &signature, now, tolerance)
                .unwrap()
        ));
        inputs.push(json!({"body":body,"signature":signature}));
    }
    assert_eq!(
        native,
        published_webhook_fixtures(secret, now, inputs, true)
    );
    assert_eq!(native[0]["subscription"]["isActive"], true);
    assert_eq!(native[1]["subscription"]["isActive"], false);
    assert_eq!(native[1]["subscription"]["status"], "past_due");
    assert_eq!(native[2]["subscription"]["autoRenews"], false);
    assert!(native[4].get("subscription").is_none());
}

fn published_webhook_fixtures(
    secret: &[u8],
    now: i64,
    inputs: Vec<Value>,
    subscription: bool,
) -> Vec<Value> {
    let module = std::env::var("MOLECULE_TEST_STRIPE_JS_MODULE")
        .expect("configure the published Stripe provider");
    let reference =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/connect-events-reference.mjs");
    let mut process = Command::new("node")
        .env_remove("STRIPE_SECRET_KEY")
        .env_remove("STRIPE_WEBHOOK_SECRET")
        .arg(reference)
        .arg(module)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let input = json!({"secret":std::str::from_utf8(secret).unwrap(),"now":now,"cases":inputs,"subscription":subscription});
    process
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    let result = process.wait_with_output().unwrap();
    assert!(
        result.status.success(),
        "published Stripe event fixture failed"
    );
    serde_json::from_slice(&result.stdout).unwrap()
}

#[tokio::test]
#[ignore = "requires a configured Stripe test-mode key and creates isolated rust-* metadata"]
async fn stripe_live_rust_setup_intent_idempotence_and_cleanup() {
    let key = std::env::var("STRIPE_SECRET_KEY").expect("Stripe sandbox secret key is missing");
    assert!(
        key.starts_with("sk_test_") || key.starts_with("rk_test_"),
        "Stripe credential must be test mode"
    );
    let provider = Stripe::new(&key).unwrap();
    let scope = format!("rust-{}", Uuid::new_v4());
    let metadata = BTreeMap::from([("rust-conformance".to_owned(), scope.clone())]);
    let customer = provider
        .create_customer(&metadata, Some(&format!("{scope}:customer")))
        .await
        .unwrap();
    let options = || SetupIntentParams {
        customer_id: Some(customer.clone()),
        metadata: metadata.clone(),
        idempotency_key: Some(format!("{scope}:setup")),
    };
    let first = provider.setup_intent(options()).await;
    let duplicate = if first.is_ok() {
        Some(provider.setup_intent(options()).await)
    } else {
        None
    };
    let cancelled = match &first {
        Ok(intent) => provider.cancel_setup_intent(&intent.id).await,
        Err(_) => Ok(()),
    };
    let deleted = provider.delete_customer(&customer).await;
    assert!(deleted.unwrap(), "sandbox customer cleanup did not succeed");
    cancelled.unwrap();
    let first = first.unwrap();
    let duplicate = duplicate.unwrap().unwrap();
    assert_eq!(first.id, duplicate.id);
    assert_eq!(first.customer_id, customer);
    assert!(!first.client_secret.is_empty());
    assert!(matches!(
        Stripe::new(""),
        Err(PaymentError::Transport(HttpError::InvalidConfiguration))
    ));
}

#[test]
#[ignore = "requires configured Stripe webhook signing credentials"]
fn stripe_configured_webhook_secrets_sign_and_validate_isolated_fixtures() {
    let configured: Vec<_> = std::env::vars()
        .filter(|(name, value)| {
            name.contains("STRIPE")
                && name.contains("WEBHOOK")
                && name.contains("SECRET")
                && !value.is_empty()
        })
        .map(|(_, value)| value)
        .collect();
    assert!(
        !configured.is_empty(),
        "configure Stripe webhook signing credentials"
    );
    let now = Utc::now().timestamp();
    let tolerance = Duration::from_secs(300);
    let payload = br#"{"id":"rust-configured-webhook-fixture","type":"customer.subscription.updated","data":{"object":{"id":"rust-webhook-subscription","metadata":{"rust-conformance":"rust-signature-fixture"}}}}"#;

    for key in configured {
        assert!(
            key.starts_with("whsec_"),
            "expected a webhook signing credential"
        );
        let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
        mac.update(format!("{now}.").as_bytes());
        mac.update(payload);
        let signed = format!("t={now},v1={}", hex::encode(mac.finalize().into_bytes()));
        let result = verify_webhook(key.as_bytes(), payload, &signed, now, tolerance)
            .expect("configured webhook credential could not verify the isolated event");
        assert_eq!(result.kind, "customer.subscription.updated");
        assert_eq!(
            result.data.object["metadata"]["rust-conformance"],
            "rust-signature-fixture"
        );
        assert!(matches!(
            verify_webhook(
                key.as_bytes(),
                b"rust-tampered-event",
                &signed,
                now,
                tolerance
            ),
            Err(PaymentError::InvalidSignature)
        ));
        assert!(matches!(
            verify_webhook(key.as_bytes(), payload, &signed, now + 301, tolerance),
            Err(PaymentError::ExpiredSignature)
        ));
    }
}

#[tokio::test]
async fn stripe_connect_overage_off_session_and_saved_card_stub_server_contract() {
    use molecule_api_payments_stripe::ChargeStatus;

    let (observed, mut requests) = mpsc::unbounded_channel::<Recorded>();
    let extra = Router::new()
        .fallback(
            |State(sender): State<mpsc::UnboundedSender<Recorded>>, request: Request| async move {
                let path = request.uri().path().to_owned();
                let method = request.method().clone();
                if method == Method::GET && path == "/v1/account" {
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "id": "acct_rust_platform",
                            "charges_enabled": true,
                            "payouts_enabled": true,
                            "type": "standard",
                            "requirements": {"currently_due": []}
                        })),
                    );
                }
                if method == Method::GET && path.starts_with("/v1/accounts/") {
                    let id = path.strip_prefix("/v1/accounts/").unwrap();
                    let body = match id {
                        "acct_rust_ready" => json!({
                            "id": id,
                            "charges_enabled": true,
                            "payouts_enabled": true,
                            "type": "express",
                            "requirements": {"currently_due": []}
                        }),
                        "acct_rust_pending" => json!({
                            "id": id,
                            "charges_enabled": false,
                            "payouts_enabled": false,
                            "type": "standard",
                            "requirements": {"currently_due": ["business_profile.url"]}
                        }),
                        "acct_rust_mismatch" => json!({"id": "acct_rust_other"}),
                        _ => return (StatusCode::NOT_FOUND, Json(json!({}))),
                    };
                    return (StatusCode::OK, Json(body));
                }
                if method == Method::GET && path == "/v1/payment_methods/pm_rust_with_customer" {
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "id": "pm_rust_with_customer",
                            "customer": {"id": "cus_rust_owner"},
                            "card": {"brand": "mastercard", "last4": "5555", "exp_month": 6, "exp_year": 2030}
                        })),
                    );
                }
                if method == Method::GET && path == "/v1/payment_methods/pm_rust_noncard" {
                    return (
                        StatusCode::OK,
                        Json(json!({"id": "pm_rust_noncard", "type": "sepa_debit"})),
                    );
                }
                if method == Method::DELETE && path == "/v1/customers/cus_rust_fixture" {
                    return (
                        StatusCode::OK,
                        Json(json!({"id": "cus_rust_fixture", "deleted": true})),
                    );
                }
                if method == Method::POST && path == "/v1/setup_intents/seti_rust_fixture/cancel" {
                    return (
                        StatusCode::OK,
                        Json(json!({"id": "seti_rust_fixture", "status": "canceled"})),
                    );
                }
                serve(State(sender), request).await
            },
        )
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, extra).await.unwrap() });
    let stripe = Stripe::with_endpoint("sk_test_rust_fixture", &endpoint).unwrap();

    // Multi-item subscription update with seat quantity, proration, and payment behavior.
    let updated = stripe
        .update_subscription(
            "sub_rust_fixture",
            SubscriptionUpdate {
                items: vec![
                    UpdatedItem {
                        id: "si_rust_fixture".into(),
                        price_id: "price_rust_pro".into(),
                        quantity: Some(5),
                    },
                    UpdatedItem {
                        id: "si_rust_addon".into(),
                        price_id: "price_rust_addon".into(),
                        quantity: None,
                    },
                ],
                cancel_at_period_end: Some(true),
                proration: Some(ProrationBehavior::AlwaysInvoice),
                payment: Some(SubscriptionPaymentBehavior::ErrorIfIncomplete),
                idempotency_key: Some("idem-sub-update".into()),
            },
        )
        .await
        .unwrap();
    assert_eq!(updated.items.data[0].quantity, Some(5));
    assert!(updated.cancel_at_period_end);
    let rec = requests.try_recv().unwrap();
    assert_eq!(rec.key.as_deref(), Some("idem-sub-update"));
    assert_eq!(rec.fields["items[0][quantity]"], "5");
    assert!(!rec.fields.contains_key("items[1][quantity]"));
    assert_eq!(rec.fields["proration_behavior"], "always_invoice");
    assert_eq!(rec.fields["payment_behavior"], "error_if_incomplete");

    // report_usage_overage: default USD + omitted subscription, then EUR + attached subscription + overagePriceId.
    let item_usd = stripe
        .report_usage_overage(UsageOverage {
            customer_id: "cus_rust_fixture".into(),
            amount_cents: NonZeroU64::new(424).unwrap(),
            currency: None,
            price_id: "price_rust_overage".into(),
            subscription_id: None,
            description: None,
            metadata: BTreeMap::from([("overagePriceId".into(), "ignored".into())]),
            idempotency_key: "idem-overage-usd".into(),
        })
        .await
        .unwrap();
    assert_eq!(item_usd.id, "ii_rust_fixture");
    assert_eq!(item_usd.amount_cents, 424);
    let rec = requests.try_recv().unwrap();
    assert_eq!(rec.fields["currency"], "usd");
    assert!(!rec.fields.contains_key("subscription"));
    assert_eq!(rec.fields["metadata[overagePriceId]"], "price_rust_overage");
    assert_eq!(rec.key.as_deref(), Some("idem-overage-usd"));

    let _ = stripe
        .report_usage_overage(UsageOverage {
            customer_id: "cus_rust_fixture".into(),
            amount_cents: NonZeroU64::new(424).unwrap(),
            currency: Some("eur".into()),
            price_id: "price_rust_overage".into(),
            subscription_id: Some("sub_rust_fixture".into()),
            description: Some("Monthly overage".into()),
            metadata: BTreeMap::from([("period".into(), "2026-12".into())]),
            idempotency_key: "idem-overage-eur".into(),
        })
        .await
        .unwrap();
    let rec = requests.try_recv().unwrap();
    assert_eq!(rec.fields["currency"], "eur");
    assert_eq!(rec.fields["subscription"], "sub_rust_fixture");
    assert_eq!(rec.fields["description"], "Monthly overage");

    // charge_off_session: settled, requires_action via default PM, 402 card_error via fallback card list, and no card.
    let settled = stripe
        .charge_off_session(OffSessionCharge {
            customer_id: "cus_rust_fixture".into(),
            amount_cents: NonZeroU64::new(650).unwrap(),
            currency: None,
            payment_method_id: Some("pm_rust_settled".into()),
            description: Some("Top-up".into()),
            metadata: BTreeMap::new(),
            idempotency_key: "idem-charge-1".into(),
        })
        .await
        .unwrap();
    assert_eq!(settled.status, ChargeStatus::Succeeded);
    assert_eq!(settled.id.as_deref(), Some("pi_rust_settled"));
    assert_eq!(settled.amount_cents, 630);

    let action = stripe
        .charge_off_session(OffSessionCharge {
            customer_id: "cus_rust_default".into(),
            amount_cents: NonZeroU64::new(650).unwrap(),
            currency: None,
            payment_method_id: None,
            description: None,
            metadata: BTreeMap::new(),
            idempotency_key: "idem-charge-2".into(),
        })
        .await
        .unwrap();
    assert_eq!(action.status, ChargeStatus::RequiresAction);
    assert_eq!(action.amount_cents, 0);
    assert_eq!(
        action.failure_message.as_deref(),
        Some("Rust fixture action needed")
    );

    let declined = stripe
        .charge_off_session(OffSessionCharge {
            customer_id: "cus_rust_fallback".into(),
            amount_cents: NonZeroU64::new(650).unwrap(),
            currency: None,
            payment_method_id: None,
            description: None,
            metadata: BTreeMap::new(),
            idempotency_key: "idem-charge-3".into(),
        })
        .await
        .unwrap();
    assert_eq!(declined.status, ChargeStatus::Failed);
    assert_eq!(declined.id.as_deref(), Some("pi_rust_decline"));
    assert_eq!(declined.decline_code.as_deref(), Some("insufficient_funds"));
    assert_eq!(declined.amount_cents, 0);

    let no_card = stripe
        .charge_off_session(OffSessionCharge {
            customer_id: "cus_rust_no_card".into(),
            amount_cents: NonZeroU64::new(650).unwrap(),
            currency: None,
            payment_method_id: None,
            description: None,
            metadata: BTreeMap::new(),
            idempotency_key: "idem-charge-4".into(),
        })
        .await
        .unwrap();
    assert_eq!(no_card.status, ChargeStatus::Failed);
    assert!(no_card.id.is_none());
    assert_eq!(
        no_card.failure_message.as_deref(),
        Some("No saved card on file for this customer.")
    );
    while requests.try_recv().is_ok() {}

    // Stripe Connect: create_connected_account, create_account_link, create_transfer, create_payout, status.
    let acct = stripe
        .create_connected_account(CreateConnectedAccount {
            account_type: ConnectedAccountType::Express,
            country: "US".into(),
            email: "seller@example.test".into(),
            business_profile: Some(BusinessProfile {
                name: Some("Acme".into()),
                url: Some(Url::parse("https://acme.example").unwrap()),
                product_description: Some("Goods".into()),
                support_email: Some("help@acme.example".into()),
                support_phone: None,
                mcc: Some("5734".into()),
            }),
            metadata: BTreeMap::from([("tier".into(), "gold".into())]),
            idempotency_key: Some("idem-acct".into()),
        })
        .await
        .unwrap();
    assert_eq!(acct.id, "acct_rust_fixture");
    let rec = requests.try_recv().unwrap();
    assert_eq!(rec.fields["type"], "express");
    assert_eq!(rec.fields["business_profile[mcc]"], "5734");
    assert!(!rec.fields.contains_key("business_profile[support_phone]"));

    let link = stripe
        .create_account_link(CreateAccountLink {
            account_id: "acct_rust_fixture".into(),
            return_url: Url::parse("https://app.example/return").unwrap(),
            refresh_url: Url::parse("https://app.example/refresh").unwrap(),
            link_type: AccountLinkType::Onboarding,
            idempotency_key: Some("idem-link".into()),
        })
        .await
        .unwrap();
    assert_eq!(link.expires_at, 2_000_000_000);
    let rec = requests.try_recv().unwrap();
    assert_eq!(rec.fields["type"], "account_onboarding");

    let transfer = stripe
        .create_transfer(CreateTransfer {
            amount: NonZeroU64::new(1540).unwrap(),
            currency: "usd".into(),
            destination: "acct_rust_fixture".into(),
            source_transaction: Some("ch_rust_source".into()),
            transfer_group: Some("order_42".into()),
            metadata: BTreeMap::new(),
            idempotency_key: Some("idem-transfer".into()),
        })
        .await
        .unwrap();
    assert_eq!(transfer.id, "tr_rust_fixture");
    assert_eq!(transfer.destination, "acct_rust_fixture");
    assert_eq!(transfer.transfer_group.as_deref(), Some("order_42"));
    let rec = requests.try_recv().unwrap();
    assert!(rec.account.is_none());
    assert_eq!(rec.fields["source_transaction"], "ch_rust_source");

    let payout = stripe
        .create_payout(CreatePayout {
            account_id: "acct_rust_fixture".into(),
            amount: NonZeroU64::new(1320).unwrap(),
            currency: "usd".into(),
            method: Some(PayoutMethod::Instant),
            metadata: BTreeMap::new(),
            idempotency_key: Some("idem-payout".into()),
        })
        .await
        .unwrap();
    assert_eq!(payout.id, "po_rust_fixture");
    assert_eq!(payout.status, "pending");
    let rec = requests.try_recv().unwrap();
    assert_eq!(rec.account.as_deref(), Some("acct_rust_fixture"));
    assert_eq!(rec.fields["method"], "instant");

    let ready = stripe.get_account_status("acct_rust_ready").await.unwrap();
    assert!(ready.charges_enabled && ready.payouts_enabled && ready.requirements_current);
    let pending = stripe
        .get_account_status("acct_rust_pending")
        .await
        .unwrap();
    assert!(!pending.requirements_current);
    assert_eq!(pending.currently_due, vec!["business_profile.url"]);
    assert_eq!(
        stripe.get_account_status("acct_rust_mismatch").await,
        Err(PaymentError::OwnershipMismatch)
    );
    let platform = stripe.get_platform_account_status().await.unwrap();
    assert_eq!(platform.id, "acct_rust_platform");

    // retrieve_payment_method returns customer_id, None for non-card or 404, plus delete_customer / cancel_setup_intent.
    let card = stripe
        .retrieve_payment_method("pm_rust_with_customer")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(card.customer_id.as_deref(), Some("cus_rust_owner"));
    assert_eq!(card.brand, "mastercard");
    assert_eq!(card.last4, "5555");
    assert!(
        stripe
            .retrieve_payment_method("pm_rust_noncard")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        stripe
            .retrieve_payment_method("pm_rust_missing")
            .await
            .unwrap()
            .is_none()
    );
    assert!(stripe.delete_customer("cus_rust_fixture").await.unwrap());
    stripe
        .cancel_setup_intent("seti_rust_fixture")
        .await
        .unwrap();

    server.abort();
}

#[tokio::test]
async fn stripe_webhooks_connect_secrets_and_not_configured_contract() {
    use http::{HeaderMap, HeaderValue};
    use molecule_api::payments::NotificationEntitlement;
    use molecule_api::secrets::{Definitions, SecretValue};
    use molecule_api_payments_stripe::{ConnectEventType, DEFAULT_ORIGIN};

    assert_eq!(DEFAULT_ORIGIN, "https://api.stripe.com");

    // Secret registration matches packages/api/bonds/payments/stripe/src/secrets.ts.
    let definitions = Definitions::default();
    Stripe::register_secrets(&definitions);
    let secret_key = definitions.get("STRIPE_SECRET_KEY").unwrap();
    let webhook_key = definitions.get("STRIPE_WEBHOOK_SECRET").unwrap();
    assert!(secret_key.required);
    assert!(webhook_key.required);
    assert_eq!(
        secret_key.help_url.as_deref(),
        Some("https://dashboard.stripe.com/apikeys")
    );
    assert_eq!(
        webhook_key.help_url.as_deref(),
        Some("https://dashboard.stripe.com/webhooks")
    );

    let sign = |secret: &[u8], ts: i64, body: &[u8]| -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret).unwrap();
        mac.update(format!("{ts}.").as_bytes());
        mac.update(body);
        format!("t={ts},v1={}", hex::encode(mac.finalize().into_bytes()))
    };

    let now = Utc::now().timestamp();
    let tolerance = Duration::from_secs(300);
    let wh_secret = b"whsec_standard_fixture";
    let connect_secret = b"whsec_connect_fixture";

    // Missing webhook secret returns PaymentError::NotConfigured (503 config.notConfigured parity).
    let bare = Stripe::with_endpoint("sk_test_rust_fixture", "http://127.0.0.1:9").unwrap();
    let mut hdrs = HeaderMap::new();
    hdrs.insert("stripe-signature", HeaderValue::from_static("t=1,v1=00"));
    assert!(matches!(
        bare.verify_notification(&hdrs, b"{}").await,
        Err(PaymentError::NotConfigured(ref err)) if err.key() == "STRIPE_WEBHOOK_SECRET"
    ));
    assert!(matches!(
        bare.process_connect_webhook(&hdrs, b"{}"),
        Err(PaymentError::NotConfigured(ref err)) if err.key() == "STRIPE_WEBHOOK_SECRET"
    ));

    // All 8 subscription webhook event mappings + legacy top-level current_period_end + omitted price.id + non-subscription passthrough.
    for (raw_type, expected_kind) in [
        ("customer.subscription.created", "created"),
        ("customer.subscription.updated", "renewed"),
        ("customer.subscription.deleted", "canceled"),
        ("customer.subscription.paused", "paused"),
        ("customer.subscription.resumed", "renewed"),
        ("customer.subscription.pending_update_applied", "renewed"),
        ("customer.subscription.pending_update_expired", "expired"),
        ("customer.subscription.trial_will_end", "trial_ending"),
    ] {
        let payload = json!({
            "id": "evt_sub_1",
            "created": now,
            "type": raw_type,
            "data": {
                "object": {
                    "id": "sub_123",
                    "customer": "cus_123",
                    "status": "active",
                    "current_period_end": 2_500_000_000_i64,
                    "cancel_at_period_end": false,
                    "canceled_at": null,
                    "items": {"data": [{"id": "si_1", "price": {"product": "prod_legacy_only"}}]}
                }
            }
        })
        .to_string();
        let sig = sign(wh_secret, now, payload.as_bytes());
        let event =
            verify_subscription_webhook(wh_secret, payload.as_bytes(), &sig, now, tolerance)
                .unwrap();
        assert_eq!(event.kind, expected_kind);
        let details = event.subscription.unwrap();
        assert_eq!(details.product_id.as_deref(), Some("prod_legacy_only"));
        assert!(details.price_id.is_none());
        assert!(details.expires_at.is_some());
        assert_eq!(
            details.auto_renews,
            raw_type != "customer.subscription.deleted"
        );
    }

    // PaymentProvider::verify_notification: active -> Renew, deleted -> Revoke, past_due -> Observe, unrelated -> None.
    let provider = Stripe::with_endpoint("sk_test_rust_fixture", "http://127.0.0.1:9")
        .unwrap()
        .with_webhook_secret(SecretValue::new("whsec_standard_fixture"))
        .unwrap()
        .with_connect_webhook_secret(SecretValue::new("whsec_connect_fixture"))
        .unwrap();

    for (raw_type, sub_status, expected) in [
        ("customer.subscription.created", "active", "renew"),
        ("customer.subscription.deleted", "canceled", "revoke"),
        ("customer.subscription.updated", "past_due", "observe"),
    ] {
        let body = json!({
            "id": "evt_notify_1",
            "created": now,
            "type": raw_type,
            "data": {
                "object": {
                    "id": "sub_notify_1",
                    "customer": "cus_notify_1",
                    "status": sub_status,
                    "cancel_at_period_end": false,
                    "items": {"data": [{"id": "si_1", "price": {"id": "price_1", "product": "prod_1"}, "current_period_end": 2_500_000_000_i64}]}
                }
            }
        })
        .to_string();
        let mut h = HeaderMap::new();
        h.insert(
            "stripe-signature",
            HeaderValue::from_str(&sign(wh_secret, now, body.as_bytes())).unwrap(),
        );
        let note = provider
            .verify_notification(&h, body.as_bytes())
            .await
            .unwrap()
            .unwrap();
        match expected {
            "renew" => assert!(matches!(
                note.entitlement,
                NotificationEntitlement::Renew { .. }
            )),
            "revoke" => assert!(matches!(note.entitlement, NotificationEntitlement::Revoke)),
            "observe" => assert!(matches!(note.entitlement, NotificationEntitlement::Observe)),
            _ => unreachable!(),
        }
    }

    // process_connect_webhook prefers connect_webhook_secret, falls back on empty stripe-account to data.account, and handles all 5 ConnectEventType variants.
    for (raw_type, expected_kind, hdr_acct, expected_acct) in [
        (
            "account.updated",
            ConnectEventType::AccountUpdated,
            Some(""),
            Some("acct_from_body"),
        ),
        (
            "payout.created",
            ConnectEventType::PayoutCreated,
            Some("acct_from_hdr"),
            Some("acct_from_hdr"),
        ),
        (
            "transfer.created",
            ConnectEventType::TransferCreated,
            None,
            Some("acct_from_body"),
        ),
        (
            "application_fee.refunded",
            ConnectEventType::ApplicationFeeRefunded,
            None,
            Some("acct_from_body"),
        ),
        (
            "balance.available",
            ConnectEventType::Unknown,
            None,
            Some("acct_from_body"),
        ),
    ] {
        let body = json!({
            "id": "evt_connect_1",
            "type": raw_type,
            "data": {"object": {"id": "obj_1", "account": "acct_from_body"}}
        })
        .to_string();
        let mut h = HeaderMap::new();
        h.insert(
            "Stripe-Signature",
            HeaderValue::from_str(&sign(connect_secret, now, body.as_bytes())).unwrap(),
        );
        if let Some(acct) = hdr_acct {
            h.insert("Stripe-Account", HeaderValue::from_str(acct).unwrap());
        }
        let event = provider
            .process_connect_webhook(&h, body.as_bytes())
            .unwrap();
        assert_eq!(event.kind, expected_kind);
        assert_eq!(event.raw_type, raw_type);
        assert_eq!(event.resource_id.as_deref(), Some("obj_1"));
        assert_eq!(event.account_id.as_deref(), expected_acct);
    }

    // When only standard webhook_secret is set, process_connect_webhook falls back to it.
    let fallback_provider = Stripe::with_endpoint("sk_test_rust_fixture", "http://127.0.0.1:9")
        .unwrap()
        .with_webhook_secret(SecretValue::new("whsec_standard_fixture"))
        .unwrap();
    let body = json!({
        "id": "evt_connect_fallback",
        "type": "account.updated",
        "data": {"object": {"id": "acct_123"}}
    })
    .to_string();
    let mut h = HeaderMap::new();
    h.insert(
        "stripe-signature",
        HeaderValue::from_str(&sign(wh_secret, now, body.as_bytes())).unwrap(),
    );
    let fallback_event = fallback_provider
        .process_connect_webhook(&h, body.as_bytes())
        .unwrap();
    assert_eq!(fallback_event.kind, ConnectEventType::AccountUpdated);
    assert_eq!(fallback_event.resource_id.as_deref(), Some("acct_123"));
}

#[tokio::test]
async fn stripe_payment_provider_payment_method_populates_customer_id() {
    let app = Router::new().fallback(|request: Request| async move {
        assert_eq!(request.method(), Method::GET);
        match request.uri().path() {
            "/v1/payment_methods/pm_rust_expanded" => (
                StatusCode::OK,
                Json(json!({
                    "id": "pm_rust_expanded",
                    "customer": {"id": "cus_rust_owner"},
                    "card": {"brand": "mastercard", "last4": "5555", "exp_month": 6, "exp_year": 2030}
                })),
            ),
            "/v1/payment_methods/pm_rust_string" => (
                StatusCode::OK,
                Json(json!({
                    "id": "pm_rust_string",
                    "customer": "cus_rust_string",
                    "card": {"brand": "visa", "last4": "4242", "exp_month": 12, "exp_year": 2031}
                })),
            ),
            "/v1/payment_methods/pm_rust_detached" => (
                StatusCode::OK,
                Json(json!({
                    "id": "pm_rust_detached",
                    "customer": null,
                    "card": {"brand": "amex", "last4": "0005", "exp_month": 3, "exp_year": 2029}
                })),
            ),
            "/v1/payment_methods/pm_rust_empty_customer" => (
                StatusCode::OK,
                Json(json!({
                    "id": "pm_rust_empty_customer",
                    "customer": "",
                    "card": {"brand": "visa", "last4": "1111", "exp_month": 4, "exp_year": 2028}
                })),
            ),
            "/v1/payment_methods/pm_rust_noncard" => (
                StatusCode::OK,
                Json(json!({"id": "pm_rust_noncard", "type": "sepa_debit"})),
            ),
            _ => (StatusCode::NOT_FOUND, Json(json!({}))),
        }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Stripe::with_endpoint("sk_test_rust_fixture", &endpoint).unwrap();

    let expanded = PaymentProvider::payment_method(&provider, "pm_rust_expanded")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(expanded.id, "pm_rust_expanded");
    assert_eq!(expanded.customer_id.as_deref(), Some("cus_rust_owner"));
    assert_eq!(expanded.brand, "mastercard");
    assert_eq!(expanded.last4, "5555");
    assert_eq!((expanded.exp_month, expanded.exp_year), (6, 2030));

    let string_customer = PaymentProvider::payment_method(&provider, "pm_rust_string")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        string_customer.customer_id.as_deref(),
        Some("cus_rust_string")
    );

    let detached = PaymentProvider::payment_method(&provider, "pm_rust_detached")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(detached.customer_id, None);

    let empty = PaymentProvider::payment_method(&provider, "pm_rust_empty_customer")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(empty.customer_id, None);

    assert!(
        PaymentProvider::payment_method(&provider, "pm_rust_noncard")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        PaymentProvider::payment_method(&provider, "pm_rust_missing")
            .await
            .unwrap()
            .is_none()
    );

    server.abort();
}
