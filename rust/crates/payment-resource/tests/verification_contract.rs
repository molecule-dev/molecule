use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use molecule_api::bond::Registry;
use molecule_api::database::{Database, Parameter};
use molecule_api::payments::{
    PAYMENTS, PLANS, PaymentError, PaymentProvider, Plan, VerifiedSubscription,
};
use molecule_api_auth::{Auth, AuthConfig};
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
