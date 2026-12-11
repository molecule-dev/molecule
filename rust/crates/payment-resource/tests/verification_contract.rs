use std::collections::BTreeMap;
use std::num::NonZeroU32;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request, StatusCode, header};
use chrono::Utc;
use molecule_api::bond::Registry;
use molecule_api::config::{CONFIG, ConfigProvider, Values};
use molecule_api::database::{Cell, Database, Parameter};
use molecule_api::http::HttpError;
use molecule_api::payments::{
    BillingCancellation, BillingCheckout, BillingOperations, NotificationEntitlement, PAYMENTS,
    PLANS, PaymentError, PaymentNotification, PaymentProvider, Plan, RecurringReceipt,
    SubscriptionChange, UpdatedSubscription, VerificationFlow, VerifiedSubscription,
    sign_stripe_signature,
};
use molecule_api::secrets::SecretValue;
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_entitlements::{CacheOptions, DatabasePlanReader, PlanCache};
use molecule_api_payment_resource::{NewRecord, PaymentRecords, Plans, verification_router};
use molecule_api_payments_stripe::Stripe;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_signed_payment_notifications_are_ordered_and_account_scoped() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    signed_notification_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires an isolated rust-* PostgreSQL database"]
async fn postgres_signed_payment_notifications_are_ordered_and_account_scoped() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the PostgreSQL fixture URL");
    assert!(url.split('?').next().is_some_and(|url| {
        url.rsplit('/')
            .next()
            .is_some_and(|db| db.starts_with("rust-"))
    }));
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap_or_else(|_| panic!("could not open PostgreSQL fixture"));
    signed_notification_contract(Arc::new(database)).await;
}

async fn signed_notification_contract(database: Arc<dyn Database>) {
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let records = Arc::new(PaymentRecords::open(database.clone()).await.unwrap());
    let bonds = Arc::new(Registry::default());
    let cache = Arc::new(PlanCache::new(
        Arc::new(DatabasePlanReader::new(database.clone())),
        CacheOptions::default(),
    ));
    cache.register_invalidator(&bonds).unwrap();
    let shared_secret = "rust-notification-fixture-only";
    let config = BTreeMap::from([(
        "PAYMENT_NOTIFICATION_SECRET".to_owned(),
        SecretValue::new(shared_secret),
    )]);
    bonds.bond(CONFIG, Arc::new(NotificationConfig(config)));
    bonds.bond(
        PLANS,
        Arc::new(Plans::new(vec![
            Plan {
                plan_key: "rust-webhook-plan".to_owned(),
                platform_key: "stripe".to_owned(),
                platform_product_id: "price_rust_plan".to_owned(),
                ..Plan::default()
            },
            Plan {
                plan_key: "rust-server-plan".to_owned(),
                platform_key: "rust-receipt-notification".to_owned(),
                platform_product_id: "rust-store-product".to_owned(),
                ..Plan::default()
            },
            Plan {
                plan_key: "rust-webhook-upgrade".to_owned(),
                platform_key: "stripe".to_owned(),
                platform_product_id: "price_rust_upgrade".to_owned(),
                ..Plan::default()
            },
        ])),
    );
    let secret = "rust-signing-fixture-only";
    bonds.bond_named(
        PAYMENTS,
        "stripe",
        Arc::new(
            Stripe::with_endpoint("sk_test_rust_fixture", "http://127.0.0.1:1")
                .unwrap()
                .with_webhook_secret(SecretValue::new(secret))
                .unwrap(),
        ),
    );
    let store_transaction = format!("rust-store-{}", Uuid::new_v4().simple());
    bonds.bond_named(
        PAYMENTS,
        "rust-receipt-notification",
        Arc::new(NotificationPayments(store_transaction.clone())),
    );
    let app = auth.router().merge(
        verification_router(auth, bonds, records.clone())
            .await
            .unwrap(),
    );
    let notification = "/users/payment-notification/rust-unconfigured";
    let with_query = format!("{notification}?secret={shared_secret}");
    for (path, supplied_secret, expected) in [
        (notification, None, StatusCode::UNAUTHORIZED),
        (notification, Some(shared_secret), StatusCode::OK),
        (with_query.as_str(), None, StatusCode::OK),
        (
            with_query.as_str(),
            Some("rust-wrong-fixture"),
            StatusCode::UNAUTHORIZED,
        ),
    ] {
        let mut request = Request::post(path);
        if let Some(secret) = supplied_secret {
            request = request.header("x-payment-notification-secret", secret);
        }
        let response = app
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
        if expected == StatusCode::UNAUTHORIZED {
            let body = to_bytes(response.into_body(), 512).await.unwrap();
            let body = serde_json::from_slice::<Value>(&body).unwrap();
            assert_eq!(body["errorKey"], "user.error.webhookUnauthorized");
        }
    }
    let (owner, owner_token) = account(&app).await;
    let (outsider, outsider_token) = account(&app).await;
    let owner_id = owner.to_string();
    assert_eq!(cache.get_key(&owner_id).await.unwrap(), None);
    let owner_before = read_notification_plan(database.as_ref(), owner).await;
    let outsider_before = read_notification_plan(database.as_ref(), outsider).await;
    let transaction = format!("sub_rust_{}", Uuid::new_v4().simple());
    let customer = format!("cus_rust_{}", Uuid::new_v4().simple());
    records
        .claim(NewRecord {
            user: owner,
            platform: "stripe",
            transaction: &transaction,
            product: "price_rust_plan",
            data: Some(&json!({ "customerId": customer })),
            receipt: None,
        })
        .await
        .unwrap();
    let now = Utc::now().timestamp();
    let cutoff = now + 86_400;
    let send = |body: Value, signed: bool| {
        let app = app.clone();
        async move {
            let body = body.to_string();
            let signature = sign_stripe_signature(
                if signed {
                    secret.as_bytes()
                } else {
                    b"rust-other-fixture"
                },
                body.as_bytes(),
                now,
            )
            .unwrap();
            app.oneshot(
                Request::post("/users/payment-notification/stripe")
                    .header("stripe-signature", signature)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap()
        }
    };
    let event = |id, kind, subscription_status, created, expiry| {
        json!({
            "id":id,"created":created,"type":kind,
            "data":{"object":{
                "id":transaction,"customer":customer,"status":subscription_status,
                "items":{"data":[{"id":"si_rust_fixture",
                    "current_period_end":expiry,
                    "price":{"id":"price_rust_plan","product":"prod_rust_alias"}}]},
            }}
        })
    };
    let updated = "customer.subscription.updated";
    let active = event("rust-active", updated, "active", now - 5, cutoff);
    let forged = send(active.clone(), false).await;
    assert_eq!(forged.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        serde_json::from_slice::<Value>(&to_bytes(forged.into_body(), 512).await.unwrap()).unwrap(),
        json!({"error":"Invalid webhook event"})
    );
    let mut wrong_owner = active.clone();
    wrong_owner["data"]["object"]["customer"] = json!("cus_rust_outsider");
    assert_eq!(send(wrong_owner, true).await.status(), StatusCode::OK);
    assert_eq!(
        read_notification_plan(database.as_ref(), owner).await,
        owner_before
    );
    let grant = send(active.clone(), true).await;
    assert_eq!(grant.status(), StatusCode::OK);
    assert_eq!(&to_bytes(grant.into_body(), 16).await.unwrap()[..], b"OK");
    let granted = read_notification_plan(database.as_ref(), owner).await;
    assert_eq!(granted.0.as_deref(), Some("rust-webhook-plan"));
    assert!(granted.1.is_some());
    assert_eq!(
        cache.get_key(&owner_id).await.unwrap().as_deref(),
        Some("rust-webhook-plan")
    );
    assert_eq!(send(active.clone(), true).await.status(), StatusCode::OK);
    let inactive = event("rust-inactive", updated, "past_due", now - 4, cutoff + 20);
    assert_eq!(send(inactive, true).await.status(), StatusCode::OK);
    assert_eq!(
        read_notification_plan(database.as_ref(), owner).await,
        granted
    );
    let canceled = event(
        "rust-canceled",
        "customer.subscription.deleted",
        "canceled",
        now - 3,
        cutoff,
    );
    let tied = event("rust-tied", updated, "active", now - 3, cutoff + 20);
    let (first, second) = tokio::join!(send(canceled, true), send(tied, true));
    assert_eq!(
        (first.status(), second.status()),
        (StatusCode::OK, StatusCode::OK)
    );
    assert_eq!(send(active, true).await.status(), StatusCode::OK);
    assert_eq!(
        read_notification_plan(database.as_ref(), owner)
            .await
            .0
            .as_deref(),
        Some("")
    );
    assert_eq!(cache.get_key(&owner_id).await.unwrap().as_deref(), Some(""));
    assert_eq!(
        read_notification_plan(database.as_ref(), outsider).await,
        outsider_before
    );
    let resumed = event("rust-resumed", updated, "trialing", now - 2, cutoff + 30);
    assert_eq!(send(resumed, true).await.status(), StatusCode::OK);
    let restored = read_notification_plan(database.as_ref(), owner).await;
    assert_eq!(restored.0.as_deref(), Some("rust-webhook-plan"));
    assert_ne!(restored.1, granted.1);
    let mut upgrade = event("rust-upgrade", updated, "active", now - 1, cutoff + 40);
    upgrade["data"]["object"]["items"]["data"][0]["price"]["id"] = json!("price_rust_upgrade");
    assert_eq!(send(upgrade, true).await.status(), StatusCode::OK);
    assert_eq!(
        read_notification_plan(database.as_ref(), owner)
            .await
            .0
            .as_deref(),
        Some("rust-webhook-upgrade")
    );
    let canceled = event(
        "rust-canceled-upgrade",
        "customer.subscription.deleted",
        "canceled",
        now,
        cutoff + 40,
    );
    assert_eq!(send(canceled, true).await.status(), StatusCode::OK);
    assert_eq!(
        read_notification_plan(database.as_ref(), owner)
            .await
            .0
            .as_deref(),
        Some("")
    );
    let mut concurrent_upgrade =
        event("rust-late-upgrade", updated, "active", now + 1, cutoff + 50);
    concurrent_upgrade["data"]["object"]["items"]["data"][0]["price"]["id"] =
        json!("price_rust_plan");
    let later_cancel = event(
        "rust-later-cancel",
        "customer.subscription.deleted",
        "canceled",
        now + 2,
        cutoff + 50,
    );
    let (first, second) = tokio::join!(send(concurrent_upgrade, true), send(later_cancel, true));
    assert_eq!(
        (first.status(), second.status()),
        (StatusCode::OK, StatusCode::OK)
    );
    assert_eq!(cache.get_key(&owner_id).await.unwrap().as_deref(), Some(""));
    let store_first_order = format!("{store_transaction}..0");
    records
        .claim(NewRecord {
            user: outsider,
            platform: "rust-receipt-notification",
            transaction: &store_first_order,
            product: "rust-store-product",
            data: None,
            receipt: Some(RECURRING_FIXTURE),
        })
        .await
        .unwrap();
    for (body, expected) in [
        ("invalid", StatusCode::OK),
        ("unavailable", StatusCode::SERVICE_UNAVAILABLE),
        ("wrong-fingerprint", StatusCode::OK),
        ("renew", StatusCode::OK),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::post("/users/payment-notification/rust-receipt-notification")
                    .header("x-payment-notification-secret", shared_secret)
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
        let plan = read_notification_plan(database.as_ref(), outsider).await;
        if body == "renew" {
            assert_eq!(plan.0.as_deref(), Some("rust-server-plan"));
        } else {
            assert_eq!(plan, outsider_before);
        }
    }
    let submit = |user| format!("/users/{user}/verify-payment/rust-receipt-notification");
    let body = json!({"receipt":RECURRING_FIXTURE,"planKey":"rust-server-plan"});
    let (status, failure) = request(
        &app,
        "POST",
        &submit(owner),
        Some(&owner_token),
        body.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        failure["errorKey"],
        "user.payment.transactionAlreadyClaimed"
    );
    let (status, success) =
        request(&app, "POST", &submit(outsider), Some(&outsider_token), body).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(success["props"]["planKey"], "rust-server-plan");
    assert_eq!(
        records
            .find_by_transaction(
                "rust-receipt-notification",
                &format!("{store_transaction}..1")
            )
            .await
            .unwrap(),
        Some(outsider)
    );
    assert_eq!(records.delete_by_user(outsider).await.unwrap(), 2);
    let ownership = database
        .query(
            r#"SELECT COUNT(*) AS total FROM "paymentReceiptOwners" WHERE "reference" = $1"#,
            &[Parameter::Text(&store_transaction)],
        )
        .await
        .unwrap();
    assert_eq!(ownership.rows[0].get("total"), Some(&Cell::Integer(0)));
    let outsider_id = outsider.to_string();
    database
        .query(
            "DELETE FROM users WHERE id IN ($1, $2)",
            &[Parameter::Text(&owner_id), Parameter::Text(&outsider_id)],
        )
        .await
        .unwrap();
}

struct NotificationConfig(Values);

impl ConfigProvider for NotificationConfig {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.get(key).cloned()
    }

    fn get_all(&self) -> Values {
        self.0.clone()
    }
}

struct NotificationPayments(String);

const RECURRING_FIXTURE: &str = "rust-recurring-receipt-fixture";

impl NotificationPayments {
    fn identity(&self, receipt: &str) -> RecurringReceipt {
        RecurringReceipt {
            reference: self.0.clone(),
            fingerprint: format!("{:x}", Sha256::digest(receipt.as_bytes())),
        }
    }
}

#[async_trait]
impl PaymentProvider for NotificationPayments {
    fn provider_name(&self) -> &'static str {
        "rust-receipt-notification"
    }

    fn verification_flow(&self) -> VerificationFlow {
        VerificationFlow::Receipt
    }

    fn recurring_receipt(
        &self,
        receipt: &str,
        _verified: &VerifiedSubscription,
    ) -> Option<RecurringReceipt> {
        Some(self.identity(receipt))
    }

    async fn verify_receipt(
        &self,
        receipt: &str,
        product: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        assert_eq!(receipt, RECURRING_FIXTURE);
        Ok(Some(VerifiedSubscription {
            product_id: product.to_owned(),
            price_id: None,
            transaction_id: Some(format!("{}..1", self.0)),
            expires_at: Some("2099-01-01T00:00:00.000Z".to_owned()),
            auto_renews: Some(true),
            data: json!({"customerId":self.identity(receipt).fingerprint}),
        }))
    }

    async fn verify_notification(
        &self,
        _headers: &HeaderMap,
        body: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        match body {
            b"unavailable" => Err(HttpError::Unavailable.into()),
            b"renew" | b"wrong-fingerprint" => Ok(Some(PaymentNotification {
                id: "rust-server-event".to_owned(),
                created_at: Utc::now().timestamp_millis(),
                event_type: "renewed".to_owned(),
                transaction_id: format!("{}..1", self.0),
                customer_id: None,
                recurring_receipt: Some(self.identity(if body == b"renew" {
                    RECURRING_FIXTURE
                } else {
                    "rust-forged-receipt-fixture"
                })),
                entitlement: NotificationEntitlement::Renew {
                    product_id: Some("rust-store-product".to_owned()),
                    price_id: None,
                    expires_at: Some("2099-01-01T00:00:00.000Z".to_owned()),
                    auto_renews: Some(true),
                },
            })),
            _ => Err(PaymentError::InvalidEvent),
        }
    }
}

async fn read_notification_plan(
    database: &dyn Database,
    user: Uuid,
) -> (Option<String>, Option<String>) {
    let user = user.to_string();
    let row = database
        .query(
            r#"SELECT "planKey", "planExpiresAt" FROM users WHERE id = $1"#,
            &[Parameter::Text(&user)],
        )
        .await
        .unwrap();
    let row = &row.rows[0];
    let read = |column| match row.get(column) {
        Some(Cell::Text(value)) => Some(value.clone()),
        Some(Cell::Null) | None => None,
        other => panic!("unexpected plan field {other:?}"),
    };
    (read("planKey"), read("planExpiresAt"))
}

struct Proof {
    user: Option<Uuid>,
    transaction: String,
}

#[derive(Default)]
struct Payments(RwLock<BTreeMap<&'static str, Proof>>);

#[derive(Default)]
struct PlanPayments(RwLock<Vec<(Uuid, String, u32)>>);

#[async_trait]
impl PaymentProvider for PlanPayments {
    fn provider_name(&self) -> &'static str {
        "rust-plans"
    }

    fn billing(&self) -> BillingOperations<'_> {
        BillingOperations {
            checkout: Some(self),
            cancellation: Some(self),
            portal: None,
        }
    }
}

#[async_trait]
impl BillingCheckout for PlanPayments {
    async fn checkout(
        &self,
        user: Uuid,
        product: &str,
    ) -> Result<SubscriptionChange, PaymentError> {
        self.checkout_quantity(user, product, NonZeroU32::MIN).await
    }

    async fn checkout_quantity(
        &self,
        user: Uuid,
        product: &str,
        quantity: NonZeroU32,
    ) -> Result<SubscriptionChange, PaymentError> {
        self.0
            .write()
            .unwrap()
            .push((user, product.to_owned(), quantity.get()));
        Ok(match product {
            "rust-plan-checkout" => SubscriptionChange::Checkout {
                url: "https://example.test/rust-plan-checkout".to_owned(),
            },
            "rust-plan-updated" => SubscriptionChange::Updated {
                subscription: Some(UpdatedSubscription {
                    expires_at: Some("2099-02-01T00:00:00.000Z".to_owned()),
                    auto_renews: Some(true),
                }),
            },
            _ => SubscriptionChange::Unchanged,
        })
    }
}

#[async_trait]
impl BillingCancellation for PlanPayments {
    async fn cancel(&self, user: Uuid) -> Result<bool, PaymentError> {
        self.0
            .write()
            .unwrap()
            .push((user, "rust-plan-canceled".to_owned(), 0));
        Ok(true)
    }
}

struct ReceiptPayments(String);
struct AccountReceiptPayments(String);

#[async_trait]
impl PaymentProvider for AccountReceiptPayments {
    fn provider_name(&self) -> &'static str {
        "rust-account-receipts"
    }

    fn verification_flow(&self) -> VerificationFlow {
        VerificationFlow::Receipt
    }

    async fn verify_receipt_for(
        &self,
        user: Uuid,
        receipt: &str,
        product: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        if receipt != user.to_string() {
            return Err(PaymentError::OwnershipMismatch);
        }
        assert_eq!(product, "rust-entitlement");
        Ok(Some(VerifiedSubscription {
            product_id: "rust-shop-product".to_owned(),
            price_id: Some(product.into()),
            transaction_id: Some(self.0.clone()),
            expires_at: Some("2099-01-01T00:00:00.000Z".to_owned()),
            auto_renews: Some(false),
            data: json!({"customerId":"rust-purchase-alias"}),
        }))
    }
}

#[async_trait]
impl PaymentProvider for ReceiptPayments {
    fn provider_name(&self) -> &'static str {
        "rust-receipts"
    }

    fn verification_flow(&self) -> VerificationFlow {
        VerificationFlow::Receipt
    }

    async fn verify_receipt(
        &self,
        receipt: &str,
        product: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        assert_eq!(product, "rust-receipt-product");
        let verified_product = match receipt {
            "rust-valid-receipt" => product,
            "rust-wrong-product" => "rust-different-product",
            _ => return Ok(None),
        };
        Ok(Some(VerifiedSubscription {
            product_id: verified_product.to_owned(),
            price_id: None,
            transaction_id: Some(self.0.clone()),
            expires_at: Some("2099-01-01T00:00:00.000Z".to_owned()),
            auto_renews: Some(false),
            data: Value::Null,
        }))
    }
}

#[async_trait]
impl PaymentProvider for Payments {
    fn provider_name(&self) -> &'static str {
        "rust-verified"
    }

    async fn verify_subscription(
        &self,
        id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        Ok(self
            .0
            .read()
            .unwrap()
            .get(id)
            .map(|proof| VerifiedSubscription {
                product_id: "rust-legacy-product".to_owned(),
                price_id: Some("rust-purchase-price".to_owned()),
                transaction_id: Some(proof.transaction.clone()),
                expires_at: Some("2099-01-01T00:00:00.000Z".to_owned()),
                auto_renews: Some(true),
                data: json!({
                    "customerId":"rust-verified-customer",
                    "viaCheckoutSession":proof.user.is_some(),
                    "clientReferenceId":proof.user,
                }),
            }))
    }
}

#[tokio::test]
async fn sqlite_verification_binds_customer_and_grants_verified_prices() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    verification_contract(database).await;
}

#[tokio::test]
#[ignore = "requires an isolated rust-* PostgreSQL database"]
async fn postgres_verification_binds_customer_and_grants_verified_prices() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the PostgreSQL fixture URL");
    assert!(url.split('?').next().is_some_and(|url| {
        url.rsplit('/')
            .next()
            .is_some_and(|db| db.starts_with("rust-"))
    }));
    let database = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap_or_else(|_| panic!("could not open PostgreSQL fixture")),
    );
    verification_contract(database).await;
}

#[tokio::test]
async fn sqlite_receipt_verification_grants_one_account() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .expect("SQLite"),
    );
    receipt_contract(database).await;
}

#[tokio::test]
#[ignore = "requires an isolated rust-* PostgreSQL database"]
async fn postgres_receipt_verification_grants_one_account() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("PostgreSQL fixture URL");
    assert!(
        url.split('?')
            .next()
            .and_then(|url| url.rsplit('/').next())
            .is_some_and(|database| database.starts_with("rust-"))
    );
    let database = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap_or_else(|_| panic!("could not open PostgreSQL fixture")),
    );
    receipt_contract(database).await;
}

async fn receipt_contract(database: Arc<dyn Database>) {
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .expect("auth");
    let records = Arc::new(
        PaymentRecords::open(database.clone())
            .await
            .expect("payment records"),
    );
    let bonds = Arc::new(Registry::default());
    bonds.bond(
        PLANS,
        Arc::new(Plans::new(vec![
            Plan {
                plan_key: "rust-receipt-plan".to_owned(),
                platform_key: "rust-receipts".to_owned(),
                platform_product_id: "rust-receipt-product".to_owned(),
                ..Plan::default()
            },
            Plan {
                plan_key: "rust-entitlement-plan".to_owned(),
                platform_key: "rust-account-receipts".to_owned(),
                platform_product_id: "rust-entitlement".to_owned(),
                ..Plan::default()
            },
        ])),
    );
    let transaction = format!("rust-receipt-{}", Uuid::new_v4());
    bonds.bond_named(
        PAYMENTS,
        "rust-receipts",
        Arc::new(ReceiptPayments(transaction.clone())),
    );
    let account_transaction = format!("rust-account-receipt-{}", Uuid::new_v4());
    bonds.bond_named(
        PAYMENTS,
        "rust-account-receipts",
        Arc::new(AccountReceiptPayments(account_transaction.clone())),
    );
    let app = auth.router().merge(
        verification_router(auth, bonds, records.clone())
            .await
            .expect("verification routes"),
    );
    let (first, first_token) = account(&app).await;
    let (second, second_token) = account(&app).await;
    let first_url = format!("/users/{first}/verify-payment/rust-receipts");
    let second_url = format!("/users/{second}/verify-payment/rust-receipts");
    for (body, expected) in [
        (
            json!({"receipt":"rust-valid-receipt"}),
            "user.payment.receiptAndPlanRequired",
        ),
        (
            json!({"receipt":"rust-valid-receipt","planKey":"rust-missing-plan"}),
            "user.payment.invalidPlan",
        ),
        (
            json!({"receipt":"rust-wrong-product","planKey":"rust-receipt-plan"}),
            "user.payment.verificationFailed",
        ),
    ] {
        let (status, error) = request(&app, "POST", &first_url, Some(&first_token), body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error["errorKey"], expected);
    }
    let body = json!({"receipt":"rust-valid-receipt", "planKey":"rust-receipt-plan"});
    let (first_result, second_result) = tokio::join!(
        request(&app, "POST", &first_url, Some(&first_token), body.clone()),
        request(&app, "POST", &second_url, Some(&second_token), body),
    );
    let (owner, result, blocked) = if first_result.0 == StatusCode::OK {
        (first, first_result, second_result)
    } else {
        (second, second_result, first_result)
    };
    assert_eq!(result.0, StatusCode::OK);
    assert_eq!(result.1["props"]["planKey"], "rust-receipt-plan");
    assert_eq!(blocked.0, StatusCode::FORBIDDEN);
    assert_eq!(
        blocked.1["errorKey"],
        "user.payment.transactionAlreadyClaimed"
    );
    assert_eq!(
        records
            .find_by_transaction("rust-receipts", &transaction)
            .await
            .expect("stored claimant"),
        Some(owner)
    );
    let verify_account = format!("/users/{first}/verify-payment/rust-account-receipts");
    let (status, denied) = request(
        &app,
        "POST",
        &verify_account,
        Some(&first_token),
        json!({"receipt":second,"planKey":"rust-entitlement-plan"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        denied["errorKey"],
        "user.payment.subscriptionOwnershipMismatch"
    );
    assert!(
        records
            .find_by_transaction("rust-account-receipts", &account_transaction)
            .await
            .unwrap()
            .is_none()
    );
    let (status, granted) = request(
        &app,
        "POST",
        &verify_account,
        Some(&first_token),
        json!({"receipt":first,"planKey":"rust-entitlement-plan"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(granted["props"]["planKey"], "rust-entitlement-plan");
    assert_eq!(
        records
            .find_by_transaction("rust-account-receipts", &account_transaction)
            .await
            .unwrap(),
        Some(first)
    );
    records
        .delete_by_user(owner)
        .await
        .expect("delete fixture record");
    if owner != first {
        records
            .delete_by_user(first)
            .await
            .expect("delete account receipt record");
    }
    for user in [first, second] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .expect("delete fixture account");
    }
}

async fn verification_contract(database: Arc<dyn Database>) {
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let plans = Plans::new(vec![
        Plan::default(),
        Plan {
            plan_key: "rust-premium".to_owned(),
            platform_key: "rust-verified".to_owned(),
            platform_price_ids: vec!["rust-purchase-price".to_owned()],
            ..Plan::default()
        },
        Plan {
            plan_key: "rust-paid-checkout".to_owned(),
            platform_key: "rust-plans".to_owned(),
            platform_product_id: "rust-plan-checkout".to_owned(),
            ..Plan::default()
        },
        Plan {
            plan_key: "rust-paid-update".to_owned(),
            platform_key: "rust-plans".to_owned(),
            platform_product_id: "rust-plan-updated".to_owned(),
            ..Plan::default()
        },
        Plan {
            plan_key: "rust-unattached".to_owned(),
            ..Plan::default()
        },
    ]);
    let records = Arc::new(PaymentRecords::open(database.clone()).await.unwrap());
    let bonds = Arc::new(Registry::default());
    let reader = Arc::new(DatabasePlanReader::new(database.clone()));
    let cache = Arc::new(PlanCache::new(reader.clone(), CacheOptions::default()));
    let other_app_cache = Arc::new(PlanCache::new(reader, CacheOptions::default()));
    let other_bonds = Registry::default();
    other_app_cache.register_invalidator(&other_bonds).unwrap();
    cache.register_invalidator(&bonds).unwrap();
    let provider = Arc::new(Payments::default());
    let plan_payments = Arc::new(PlanPayments::default());
    bonds.bond(PLANS, Arc::new(plans));
    bonds.bond_named(
        PAYMENTS,
        "rust-verified",
        Arc::clone(&provider) as Arc<dyn PaymentProvider>,
    );
    bonds.bond_named(PAYMENTS, "rust-plans", plan_payments.clone());
    let app = auth.router().merge(
        verification_router(auth, bonds, records.clone())
            .await
            .unwrap(),
    );
    let (owner, owner_token) = account(&app).await;
    let (other, other_token) = account(&app).await;
    let owner_id = owner.to_string();
    let other_id = other.to_string();
    assert_eq!(cache.get_key(&owner_id).await.unwrap(), None);
    assert_eq!(cache.get_key(&other_id).await.unwrap(), None);
    assert_eq!(other_app_cache.get_key(&owner_id).await.unwrap(), None);
    let transaction = format!("rust-pay-{}", Uuid::new_v4());
    let owner_url = format!("/users/{owner}/verify-payment/rust-verified");
    let other_url = format!("/users/{other}/verify-payment/rust-verified");
    for (id, user) in [
        ("rust-cs-owner", Some(owner)),
        ("rust-cs-other", Some(other)),
        ("rust-sub-only", None),
    ] {
        provider.0.write().unwrap().insert(
            id,
            Proof {
                user,
                transaction: transaction.clone(),
            },
        );
    }
    let (status, error) = request(
        &app,
        "POST",
        &owner_url,
        Some(&owner_token),
        json!({"subscriptionId":"rust-sub-only"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        error["errorKey"],
        "user.payment.subscriptionOwnershipMismatch"
    );
    assert_eq!(
        records
            .find_by_transaction("rust-verified", &transaction)
            .await
            .unwrap(),
        None
    );
    let (status, error) = request(
        &app,
        "POST",
        &other_url,
        Some(&other_token),
        json!({"subscriptionId":"rust-cs-owner"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        error["errorKey"],
        "user.payment.subscriptionOwnershipMismatch"
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &owner_url,
            Some(&other_token),
            json!({"subscriptionId":"rust-cs-owner"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(cache.len(), 2);
    let checkout_return = format!("{owner_url}?subscription_id=rust-cs-owner");
    for (credential, expected) in [
        (None, StatusCode::UNAUTHORIZED),
        (Some(other_token.as_str()), StatusCode::NOT_FOUND),
    ] {
        assert_eq!(
            request(&app, "GET", &checkout_return, credential, Value::Null)
                .await
                .0,
            expected
        );
    }
    let response = app
        .clone()
        .oneshot(
            Request::get(checkout_return.as_str())
                .header(header::COOKIE, format!("__Host-token={owner_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let raw = to_bytes(response.into_body(), 32 * 1024).await.unwrap();
    let body: Value = serde_json::from_slice(&raw).unwrap();
    assert_eq!(body["props"]["planKey"], "rust-premium");
    assert_eq!(body["props"]["planExpiresAt"], "2099-01-01T00:00:00.000Z");
    assert_eq!(body["props"]["planAutoRenews"], true);
    assert!(body["props"]["updatedAt"].is_string());
    assert_eq!(cache.len(), 1);
    assert_eq!(
        cache.get_key(&owner_id).await.unwrap().as_deref(),
        Some("rust-premium")
    );
    assert_eq!(other_app_cache.get_key(&owner_id).await.unwrap(), None);
    assert_eq!(
        records
            .find_by_transaction("rust-verified", &transaction)
            .await
            .unwrap(),
        Some(owner)
    );
    let (status, error) = request(
        &app,
        "POST",
        &other_url,
        Some(&other_token),
        json!({"subscriptionId":"rust-cs-other"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(error["errorKey"], "user.payment.transactionAlreadyClaimed");
    assert_eq!(cache.len(), 2);
    assert_eq!(cache.get_key(&other_id).await.unwrap(), None);
    assert_eq!(
        request(
            &app,
            "POST",
            &owner_url,
            Some(&owner_token),
            json!({"subscriptionId":"rust-sub-only"})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(&app, "GET", "/users/me", Some(&owner_token), Value::Null)
            .await
            .1["user"]["planKey"],
        "rust-premium"
    );
    assert!(
        request(&app, "GET", "/users/me", Some(&other_token), Value::Null)
            .await
            .1["user"]["planKey"]
            .is_null()
    );
    let plan_url = format!("/users/{other}/plan");
    for (credential, body, expected, key) in [
        (
            None,
            json!({"planKey":"rust-paid-update"}),
            StatusCode::UNAUTHORIZED,
            "resource.error.unauthorized",
        ),
        (
            Some(owner_token.as_str()),
            json!({"planKey":"rust-paid-update"}),
            StatusCode::NOT_FOUND,
            "resource.error.notFound",
        ),
        (
            Some(other_token.as_str()),
            json!({}),
            StatusCode::BAD_REQUEST,
            "user.error.planKeyRequired",
        ),
        (
            Some(other_token.as_str()),
            json!({"planKey":"rust-missing-plan"}),
            StatusCode::BAD_REQUEST,
            "user.error.invalidPlan",
        ),
        (
            Some(other_token.as_str()),
            json!({"planKey":"rust-unattached"}),
            StatusCode::BAD_REQUEST,
            "user.error.subscriptionActivationRequiresVerification",
        ),
    ] {
        let (status, error) = request(&app, "PATCH", &plan_url, credential, body).await;
        assert_eq!(status, expected);
        assert_eq!(error["errorKey"], key);
    }
    assert!(plan_payments.0.read().unwrap().is_empty());
    let (status, checkout) = request(
        &app,
        "PATCH",
        &plan_url,
        Some(&other_token),
        json!({"planKey":"rust-paid-checkout","quantity":10000}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        checkout,
        json!({"checkoutUrl":"https://example.test/rust-plan-checkout"})
    );
    assert_eq!(
        read_notification_plan(database.as_ref(), other).await.0,
        None
    );
    let (status, updated) = request(
        &app,
        "PATCH",
        &plan_url,
        Some(&other_token),
        json!({"planKey":"rust-paid-update","quantity":"3.75"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["props"]["planKey"], "rust-paid-update");
    assert_eq!(
        updated["props"]["planExpiresAt"],
        "2099-02-01T00:00:00.000Z"
    );
    assert_eq!(
        cache.get_key(&other_id).await.unwrap().as_deref(),
        Some("rust-paid-update")
    );
    let (status, cancelled) = request(
        &app,
        "PATCH",
        &plan_url,
        Some(&other_token),
        json!({"planKey":""}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cancelled["props"]["planKey"], "rust-paid-update");
    assert_eq!(cancelled["props"]["planAutoRenews"], false);
    assert_eq!(
        plan_payments.0.read().unwrap().as_slice(),
        &[
            (other, "rust-plan-checkout".to_owned(), 1000),
            (other, "rust-plan-updated".to_owned(), 3),
            (other, "rust-plan-canceled".to_owned(), 0),
        ],
    );
    records.delete_by_user(owner).await.unwrap();
    for user in [owner, other] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
    }
}

async fn account(app: &Router) -> (Uuid, String) {
    let (status, body) = request(app, "POST", "/users", None, json!({"username":format!("rust-{}", Uuid::new_v4()), "password":Uuid::new_v4().to_string()})).await;
    assert_eq!(status, StatusCode::CREATED);
    (
        Uuid::parse_str(body["user"]["id"].as_str().unwrap()).unwrap(),
        body["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn request(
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
    let body = if method == "GET" && body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let response = app
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn sqlite_billing_portal_not_configured_customer_webhooks_and_price_id_revocation() {
    use molecule_api::{
        payments::{
            BillingOperations, BillingPortal, NotificationAuthentication, NotificationEntitlement,
            PAYMENTS, PLANS, PaymentError, PaymentNotification, PaymentProvider, PortalSession,
            SubscriptionChange, VerificationFlow, VerifiedSubscription,
        },
        secrets::ConfigNotConfigured,
    };

    struct PortalAndWebhookProvider {
        has_account: std::sync::atomic::AtomicBool,
        configured: std::sync::atomic::AtomicBool,
        last_return_url: std::sync::Mutex<Option<String>>,
    }

    #[async_trait::async_trait]
    impl BillingPortal for PortalAndWebhookProvider {
        async fn portal(
            &self,
            _user: Uuid,
            return_url: &str,
        ) -> Result<Option<PortalSession>, PaymentError> {
            *self.last_return_url.lock().unwrap() = Some(return_url.to_owned());
            if !self.configured.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(PaymentError::NotConfigured(ConfigNotConfigured::new(
                    "STRIPE_SECRET_KEY",
                    Some("billing portal"),
                )));
            }
            if !self.has_account.load(std::sync::atomic::Ordering::SeqCst) {
                return Ok(None);
            }
            Ok(Some(PortalSession {
                id: "bps_123".to_owned(),
                url: "https://billing.stripe.test/session/bps_123".to_owned(),
            }))
        }
    }

    #[async_trait::async_trait]
    impl molecule_api::payments::BillingCheckout for PortalAndWebhookProvider {
        async fn checkout(
            &self,
            _user: Uuid,
            _product: &str,
        ) -> Result<SubscriptionChange, PaymentError> {
            if !self.configured.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(PaymentError::NotConfigured(ConfigNotConfigured::new(
                    "STRIPE_SECRET_KEY",
                    Some("payments"),
                )));
            }
            Ok(SubscriptionChange::Unchanged)
        }
    }

    #[async_trait::async_trait]
    impl PaymentProvider for PortalAndWebhookProvider {
        fn provider_name(&self) -> &'static str {
            "portal-test"
        }

        fn verification_flow(&self) -> VerificationFlow {
            VerificationFlow::Receipt
        }

        fn billing(&self) -> BillingOperations<'_> {
            BillingOperations {
                checkout: Some(self),
                cancellation: None,
                portal: Some(self),
            }
        }

        fn notification_authentication(&self) -> NotificationAuthentication {
            NotificationAuthentication::SignedWebhook
        }

        async fn verify_receipt_for(
            &self,
            user: Uuid,
            _receipt: &str,
            _product_id: &str,
        ) -> Result<Option<VerifiedSubscription>, PaymentError> {
            if !self.configured.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(PaymentError::NotConfigured(ConfigNotConfigured::new(
                    "REVENUECAT_SECRET_API_KEY",
                    Some("payments"),
                )));
            }
            Ok(Some(VerifiedSubscription {
                product_id: "store_sku_pro".to_owned(),
                price_id: Some("entitlement_pro".to_owned()),
                transaction_id: Some("tx_initial_1".to_owned()),
                expires_at: Some("2099-01-01T00:00:00.000Z".to_owned()),
                auto_renews: Some(true),
                data: json!({
                    "customerId": format!("rc_cust_{user}"),
                    "entitlementId": "entitlement_pro"
                }),
            }))
        }

        async fn verify_notification(
            &self,
            _headers: &axum::http::HeaderMap,
            body: &[u8],
        ) -> Result<Option<PaymentNotification>, PaymentError> {
            if !self.configured.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(PaymentError::NotConfigured(ConfigNotConfigured::new(
                    "REVENUECAT_WEBHOOK_SIGNING_SECRET",
                    Some("RevenueCat webhook authentication"),
                )));
            }
            let payload: Value = serde_json::from_slice(body).unwrap();
            let kind = payload["kind"].as_str().unwrap();
            let cust = payload["customerId"].as_str().unwrap().to_owned();
            let entitlement = match kind {
                "lifetime" => NotificationEntitlement::Renew {
                    product_id: None,
                    price_id: Some("entitlement_pro".to_owned()),
                    expires_at: None,
                    auto_renews: Some(false),
                },
                "revoke" => NotificationEntitlement::Revoke,
                _ => NotificationEntitlement::Observe,
            };
            Ok(Some(PaymentNotification {
                id: payload["id"].as_str().unwrap().to_owned(),
                created_at: payload["ts"].as_i64().unwrap(),
                event_type: kind.to_owned(),
                // Different / empty transaction ID forces customer-ID-only lookup!
                transaction_id: String::new(),
                customer_id: Some(cust),
                recurring_receipt: None,
                entitlement,
            }))
        }
    }

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let mut secret = [0u8; 32];
    secret[0] = 7;
    let auth = Auth::new(database.clone(), &secret, AuthConfig::default())
        .await
        .unwrap();
    let records = Arc::new(PaymentRecords::open(database.clone()).await.unwrap());
    let bonds = Arc::new(Registry::default());
    let provider = Arc::new(PortalAndWebhookProvider {
        has_account: std::sync::atomic::AtomicBool::new(true),
        configured: std::sync::atomic::AtomicBool::new(true),
        last_return_url: std::sync::Mutex::new(None),
    });
    bonds.bond_named(PAYMENTS, "portal-test", provider.clone());
    // Register plan ONLY by platform_price_ids (entitlement_pro), with empty platform_product_id!
    bonds.bond(
        PLANS,
        Arc::new(Plans::new(vec![
            Plan {
                plan_key: String::new(),
                title: "Free".to_owned(),
                ..Plan::default()
            },
            Plan {
                plan_key: "pro-entitlement".to_owned(),
                platform_key: "portal-test".to_owned(),
                platform_product_id: String::new(),
                platform_price_ids: vec!["entitlement_pro".to_owned()],
                ..Plan::default()
            },
        ])),
    );

    let app = auth.router().merge(
        verification_router(auth.clone(), bonds.clone(), records.clone())
            .await
            .unwrap(),
    );
    let (user, token) = account(&app).await;
    let (_other, other_token) = account(&app).await;

    // Billing portal: 401 unauth, 404 wrong user, 400 unsupported provider, 200 with open-redirect guard
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("/users/{user}/billing-portal/portal-test"),
            None,
            json!({})
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("/users/{user}/billing-portal/portal-test"),
            Some(&other_token),
            json!({})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let (status, body) = request(
        &app,
        "POST",
        "/users/me/billing-portal/unknown",
        Some(&token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["errorKey"], "user.payment.portalNotSupported");

    let (status, body) = request(
        &app,
        "POST",
        "/users/me/billing-portal/portal-test",
        Some(&token),
        json!({ "returnPath": "//evil.example/steal" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["id"], "bps_123");
    assert_eq!(body["url"], "https://billing.stripe.test/session/bps_123");
    assert!(
        !provider
            .last_return_url
            .lock()
            .unwrap()
            .as_deref()
            .unwrap()
            .contains("evil.example")
    );

    // No billing account -> 404 user.payment.noBillingAccount
    provider
        .has_account
        .store(false, std::sync::atomic::Ordering::SeqCst);
    let (status, body) = request(
        &app,
        "POST",
        "/users/me/billing-portal/portal-test",
        Some(&token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["errorKey"], "user.payment.noBillingAccount");

    // Verify receipt with price_id-only plan via /users/me/verify-payment/portal-test
    let (status, verified_body) = request(
        &app,
        "POST",
        "/users/me/verify-payment/portal-test",
        Some(&token),
        json!({ "receipt": user.to_string(), "planKey": "pro-entitlement" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(verified_body["props"]["planKey"], "pro-entitlement");

    // Customer-ID-only lifetime webhook (expires_at: None) updates autoRenews=false without dropping to Observe
    let cust = format!("rc_cust_{user}");
    let lifetime_resp = app
        .clone()
        .oneshot(
            Request::post("/users/payment-notification/portal-test")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "id": "evt-1", "ts": 100, "kind": "lifetime", "customerId": cust })
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(lifetime_resp.status(), StatusCode::OK);
    let (_, me_after_life) = request(&app, "GET", "/users/me", Some(&token), Value::Null).await;
    assert_eq!(me_after_life["user"]["planKey"], "pro-entitlement");
    assert_eq!(me_after_life["user"]["planAutoRenews"], false);

    // Customer-ID-only Revoke webhook revokes entitlement-ID / price_id-only plan!
    let revoke_resp = app
        .clone()
        .oneshot(
            Request::post("/users/payment-notification/portal-test")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "id": "evt-2", "ts": 200, "kind": "revoke", "customerId": cust })
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(revoke_resp.status(), StatusCode::OK);
    let (_, me_after_revoke) = request(&app, "GET", "/users/me", Some(&token), Value::Null).await;
    assert_eq!(me_after_revoke["user"]["planKey"], "");

    // SubscriptionChange::Unchanged -> 400 user.error.failedToUpdateSubscription
    let (status, body) = request(
        &app,
        "PATCH",
        "/users/me/plan",
        Some(&token),
        json!({ "planKey": "pro-entitlement" }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["errorKey"], "user.error.failedToUpdateSubscription");

    // PaymentError::NotConfigured -> 503 config.notConfigured on verify, portal, and plan, and 400 on signed webhook
    provider
        .configured
        .store(false, std::sync::atomic::Ordering::SeqCst);
    for (method, path, payload) in [
        (
            "POST",
            "/users/me/verify-payment/portal-test",
            json!({ "receipt": user.to_string(), "planKey": "pro-entitlement" }),
        ),
        ("POST", "/users/me/billing-portal/portal-test", json!({})),
        (
            "PATCH",
            "/users/me/plan",
            json!({ "planKey": "pro-entitlement" }),
        ),
    ] {
        let (status, body) = request(&app, method, path, Some(&token), payload).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{method} {path}");
        assert_eq!(body["errorKey"], "config.notConfigured", "{method} {path}");
    }
    let webhook_err = app
        .clone()
        .oneshot(
            Request::post("/users/payment-notification/portal-test")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(webhook_err.status(), StatusCode::BAD_REQUEST);
}
