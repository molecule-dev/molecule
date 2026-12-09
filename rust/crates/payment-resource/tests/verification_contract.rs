use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use molecule_api::bond::Registry;
use molecule_api::database::{Database, Parameter};
use molecule_api::payments::{
    PAYMENTS, PLANS, PaymentError, PaymentProvider, Plan, VerificationFlow, VerifiedSubscription,
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_entitlements::{CacheOptions, DatabasePlanReader, PlanCache};
use molecule_api_payment_resource::{PaymentRecords, Plans, verification_router};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

struct Proof {
    user: Option<Uuid>,
    transaction: String,
}

#[derive(Default)]
struct Payments(RwLock<BTreeMap<&'static str, Proof>>);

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
    let plans = Plans::new(vec![Plan {
        plan_key: "rust-premium".to_owned(),
        platform_key: "rust-verified".to_owned(),
        platform_price_ids: vec!["rust-purchase-price".to_owned()],
        ..Plan::default()
    }]);
    let records = Arc::new(PaymentRecords::open(database.clone()).await.unwrap());
    let bonds = Arc::new(Registry::default());
    let reader = Arc::new(DatabasePlanReader::new(database.clone()));
    let cache = Arc::new(PlanCache::new(reader.clone(), CacheOptions::default()));
    let other_app_cache = Arc::new(PlanCache::new(reader, CacheOptions::default()));
    let other_bonds = Registry::default();
    other_app_cache.register_invalidator(&other_bonds).unwrap();
    cache.register_invalidator(&bonds).unwrap();
    let provider = Arc::new(Payments::default());
    bonds.bond(PLANS, Arc::new(plans));
    bonds.bond_named(
        PAYMENTS,
        "rust-verified",
        Arc::clone(&provider) as Arc<dyn PaymentProvider>,
    );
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
    let (status, body) = request(
        &app,
        "POST",
        &format!("{owner_url}?subscription_id=rust-cs-owner"),
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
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
    let response = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}
