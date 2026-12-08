use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
    payments::{
        PAYMENTS, PaymentError, PaymentMethod, PaymentProvider, SetupIntent, SetupIntentParams,
    },
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_payment_method::{
    Dialect, PaymentMethodStore, PaymentMethods, VerifiedAttachment,
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[derive(Default)]
struct Provider {
    setup: Mutex<Vec<SetupIntentParams>>,
    detached: Mutex<Vec<String>>,
}

#[async_trait]
impl PaymentProvider for Provider {
    fn provider_name(&self) -> &'static str {
        "stripe"
    }

    async fn setup_intent(&self, input: SetupIntentParams) -> Result<SetupIntent, PaymentError> {
        let customer = input
            .customer_id
            .clone()
            .unwrap_or_else(|| format!("rust-customer-{}", Uuid::new_v4()));
        self.setup.lock().unwrap().push(input);
        Ok(SetupIntent {
            id: "rust-setup-fixture".to_owned(),
            client_secret: "rust-local-setup-fixture".to_owned(),
            customer_id: customer,
        })
    }

    async fn detach_payment_method(&self, id: &str) -> Result<bool, PaymentError> {
        self.detached.lock().unwrap().push(id.to_owned());
        Ok(!id.ends_with("-detach-fails"))
    }
}

#[tokio::test]
async fn sqlite_payment_methods_keep_account_ownership_and_default_selection_atomic() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(
        Arc::new(database),
        Dialect::Sqlite,
        "rust-sqlite-saved-card",
    )
    .await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_payment_methods_keep_account_ownership_and_default_selection_atomic() {
    let target = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure isolated saved-card test database");
    assert!(
        target
            .rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&target, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-card-{}", Uuid::new_v4().simple());
    let check = {
        let database = database.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(database, Dialect::Postgres, &prefix).await }).await
    };
    let prefix = format!("{prefix}%");
    database
        .query(
            "DELETE FROM payment_methods WHERE \"providerPaymentMethodId\" LIKE $1",
            &[Parameter::Text(&prefix)],
        )
        .await
        .unwrap();
    database
        .query(
            "DELETE FROM users WHERE username LIKE $1",
            &[Parameter::Text(&prefix)],
        )
        .await
        .unwrap();
    check.unwrap();
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, HeaderMap, Value) {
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
    (parts.status, parts.headers, value)
}

async fn signup(app: &Router, user: &str) -> (Uuid, String) {
    let (status, _, payload) = call(app, "POST", "/users", None, json!({
        "username":user,"email":format!("{user}@example.test"),"password":"Rust-saved-card-test-passphrase",
    })).await;
    assert_eq!(status, StatusCode::CREATED);
    (
        payload["user"]["id"].as_str().unwrap().parse().unwrap(),
        payload["accessToken"].as_str().unwrap().to_owned(),
    )
}

fn attachment(user: Uuid, customer: &str, id: &str) -> VerifiedAttachment {
    VerifiedAttachment {
        user_id: user,
        customer_id: customer.to_owned(),
        set_default: false,
        method: PaymentMethod {
            id: id.to_owned(),
            brand: "visa".to_owned(),
            last4: "4242".to_owned(),
            exp_month: 11,
            exp_year: 2030,
        },
    }
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect, prefix: &str) {
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let store = PaymentMethodStore::open(database.clone(), dialect)
        .await
        .unwrap();
    let registry = Arc::new(Registry::default());
    let provider = Arc::new(Provider::default());
    let app = auth
        .router()
        .merge(PaymentMethods::new(store.clone(), auth, registry.clone()).router());
    let (user, token) = signup(&app, &format!("{prefix}-owner")).await;
    let (stranger, stranger_token) = signup(&app, &format!("{prefix}-other")).await;
    let list_path = "/me/payment-methods";
    let setup_path = "/me/payment-methods/setup-intent";
    let denied = call(&app, "GET", list_path, None, Value::Null).await;
    assert_eq!(denied.0, StatusCode::UNAUTHORIZED);
    assert_eq!(denied.2["errorKey"], "paymentMethod.error.unauthorized");
    let unconfigured = call(&app, "POST", setup_path, Some(&token), Value::Null).await;
    assert_eq!(unconfigured.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(unconfigured.2["errorKey"], "config.notConfigured");
    registry.bond_named(PAYMENTS, "stripe", provider.clone());
    let (status, headers, setup) = call(
        &app,
        "POST",
        setup_path,
        Some(&token),
        json!({"userId":stranger}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(setup["provider"], "stripe");
    assert!(
        setup["clientSecret"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    let customer = setup["customerId"].as_str().unwrap();
    let first = store
        .attach(attachment(user, customer, &format!("{prefix}-one")))
        .await
        .unwrap();
    let second = store
        .attach(attachment(
            user,
            customer,
            &format!("{prefix}-detach-fails"),
        ))
        .await
        .unwrap();
    assert!(first.is_default);
    assert!(!second.is_default);
    // Sequential inserts can share the same timestamp at SQLite's precision.
    // Use distinct creation times to exercise newest-first ordering independently.
    for (index, saved) in [&first, &second].into_iter().enumerate() {
        let at = chrono::DateTime::from_timestamp(1_770_000_000 + index as i64, 0).unwrap();
        database
            .query(
                "UPDATE payment_methods SET \"createdAt\" = $1 WHERE id = $2",
                &[Parameter::Timestamp(at), Parameter::Uuid(saved.id)],
            )
            .await
            .unwrap();
    }
    assert_eq!(
        store
            .attach(attachment(
                user,
                customer,
                &first.provider_payment_method_id
            ))
            .await
            .unwrap()
            .id,
        first.id
    );
    assert!(
        store
            .attach(attachment(
                stranger,
                customer,
                &first.provider_payment_method_id
            ))
            .await
            .is_err()
    );
    let repeated_setup = call(&app, "POST", setup_path, Some(&token), Value::Null).await;
    assert_eq!(repeated_setup.2["customerId"], customer);
    {
        let input = provider.setup.lock().unwrap();
        assert_eq!(input.len(), 2);
        assert_eq!(input[0].metadata.get("userId"), Some(&user.to_string()));
        assert_eq!(input[1].customer_id.as_deref(), Some(customer));
    }
    assert_eq!(
        call(&app, "GET", list_path, Some(&stranger_token), Value::Null)
            .await
            .2,
        json!([])
    );
    let first_default = format!("{list_path}/{}/default", first.id);
    let second_default = format!("{list_path}/{}/default", second.id);
    let other = call(
        &app,
        "PUT",
        &first_default,
        Some(&stranger_token),
        Value::Null,
    )
    .await;
    assert_eq!(other.0, StatusCode::NOT_FOUND);
    assert_eq!(other.2["errorKey"], "paymentMethod.error.notFound");
    let (one, two) = tokio::join!(
        call(&app, "PUT", &first_default, Some(&token), Value::Null),
        call(&app, "PUT", &second_default, Some(&token), Value::Null),
    );
    assert_eq!(one.0, StatusCode::OK);
    assert_eq!(two.0, StatusCode::OK);
    let listing = call(&app, "GET", list_path, Some(&token), Value::Null).await;
    let rows = listing.2.as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(
        rows.iter().filter(|row| row["isDefault"] == true).count(),
        1
    );
    assert_eq!(rows[0]["id"], second.id.to_string());
    let path = format!("{list_path}/{}", second.id);
    assert_eq!(
        call(&app, "DELETE", &path, Some(&stranger_token), Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert!(provider.detached.lock().unwrap().is_empty());
    assert_eq!(
        call(&app, "DELETE", &path, Some(&token), Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(&app, "DELETE", &path, Some(&token), Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        *provider.detached.lock().unwrap(),
        [second.provider_payment_method_id]
    );
    assert_eq!(store.list(user).await.unwrap().len(), 1);
}
