use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use async_trait::async_trait;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header, request::Parts};
use axum::{Extension, Router};
use molecule_api::bond::Registry;
use molecule_api::database::{DATABASE, Database, Parameter};
use molecule_api::payments::{
    AppOrigin, BillingCancellation, BillingCheckout, BillingOperations, BillingPortal, PAYMENTS,
    PLANS, PaymentError, PaymentProvider, PlanService, PortalSession, SubscriptionChange,
    UpdatedSubscription,
};
use molecule_api::secrets::{ConfigNotConfigured, Definitions};
use molecule_api_auth::{Auth, AuthConfig, AuthenticationError};
use molecule_api_billing_routes::{
    BillingStatus, Options, Period, ResolveStatusError, StatusResolver, TierError, Tiers,
    UserResolver, register_secrets, router, router_with_user_resolver,
};
use molecule_api_payment_resource::Plans;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[derive(Default)]
struct Provider {
    calls: Mutex<Vec<(Uuid, String)>>,
    missing_configuration: AtomicBool,
}

impl Provider {
    fn ensure_configured(&self) -> Result<(), PaymentError> {
        if self.missing_configuration.load(Ordering::Relaxed) {
            return Err(ConfigNotConfigured::new("STRIPE_SECRET_KEY", Some("billing")).into());
        }
        Ok(())
    }
}

#[async_trait]
impl BillingCheckout for Provider {
    async fn checkout(
        &self,
        user: Uuid,
        product: &str,
    ) -> Result<SubscriptionChange, PaymentError> {
        self.ensure_configured()?;
        self.calls.lock().unwrap().push((user, product.to_owned()));
        Ok(SubscriptionChange::Checkout {
            url: "https://checkout.example/rust-checkout".to_owned(),
        })
    }
}

#[async_trait]
impl BillingCancellation for Provider {
    async fn cancel(&self, user: Uuid) -> Result<bool, PaymentError> {
        self.ensure_configured()?;
        self.calls
            .lock()
            .unwrap()
            .push((user, "rust-cancel".to_owned()));
        Ok(true)
    }
}

#[async_trait]
impl BillingPortal for Provider {
    async fn portal(
        &self,
        user: Uuid,
        return_url: &str,
    ) -> Result<Option<PortalSession>, PaymentError> {
        self.ensure_configured()?;
        self.calls
            .lock()
            .unwrap()
            .push((user, return_url.to_owned()));
        Ok(Some(PortalSession {
            id: "rust-portal".to_owned(),
            url: "https://portal.example/rust-portal".to_owned(),
        }))
    }
}

impl PaymentProvider for Provider {
    fn provider_name(&self) -> &'static str {
        "stripe"
    }

    fn billing(&self) -> BillingOperations<'_> {
        BillingOperations {
            checkout: Some(self),
            cancellation: Some(self),
            portal: Some(self),
        }
    }
}

struct ReceiptOnly;

impl PaymentProvider for ReceiptOnly {
    fn provider_name(&self) -> &'static str {
        "receipt"
    }
}

fn tiers() -> Tiers {
    Tiers::new(serde_json::from_value(json!([
        {"id":"free", "name":"Free", "features": []},
        {"id":"rust-pro", "name":"Pro", "features": ["rust-feature"], "priceYearly": 12_050, "stripePriceId":"price_rust_pro", "limits":{"seats":5}}
    ])).unwrap()).unwrap()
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

#[test]
fn tier_validation_and_upgrade_order_match_declared_catalog() {
    let tiers = tiers();
    let paid = tiers.require_tier("rust-pro").unwrap();
    assert_eq!(paid.price_yearly, Some(12_050));
    assert!(
        matches!(Tiers::new(vec![paid.clone(), paid.clone()]), Err(TierError::Duplicate(id)) if id == "rust-pro")
    );
    assert!(matches!(
        Tiers::<()>::new(Vec::new()),
        Err(TierError::Empty)
    ));
    assert!(matches!(
        tiers.require_tier("rust-unknown"),
        Err(TierError::Unknown(_))
    ));
    assert!(tiers.tier_at_least("rust-pro", "free"));
    assert!(!tiers.tier_at_least("free", "rust-pro"));
    assert!(!tiers.tier_at_least("rust-pro", "rust-unknown"));
}

#[tokio::test]
async fn billing_authentication_can_use_trusted_application_identity_and_public_secret_metadata() {
    #[derive(Clone)]
    struct TrustedIdentity(Uuid);

    struct ResolveUser;

    #[async_trait]
    impl UserResolver for ResolveUser {
        async fn resolve(&self, request: &Parts) -> Result<Option<Uuid>, AuthenticationError> {
            Ok(request
                .extensions
                .get::<TrustedIdentity>()
                .map(|identity| identity.0))
        }
    }

    struct ResolveStatus;

    #[async_trait]
    impl StatusResolver<serde_json::Map<String, Value>> for ResolveStatus {
        async fn status(&self, _: Uuid) -> Result<Option<BillingStatus>, ResolveStatusError> {
            Ok(None)
        }

        async fn status_for_request(
            &self,
            user: Uuid,
            request: &Parts,
        ) -> Result<Option<BillingStatus>, ResolveStatusError> {
            assert_eq!(request.extensions.get::<TrustedIdentity>().unwrap().0, user);
            Ok(Some(BillingStatus {
                plan_key: "rust-custom".into(),
                category: "rust-custom".into(),
                name: "Application plan".into(),
                limits: serde_json::Map::new(),
                is_free: false,
            }))
        }
    }

    let definitions = Definitions::default();
    register_secrets(&definitions);
    let stripe = definitions.get("STRIPE_SECRET_KEY").unwrap();
    assert!(stripe.required);
    assert_eq!(
        stripe.help_url.as_deref(),
        Some("https://dashboard.stripe.com/apikeys")
    );
    assert!(stripe.default.is_none());

    let bonds = Arc::new(Registry::default());
    let provider = Arc::new(Provider::default());
    bonds.bond_named(PAYMENTS, "stripe", provider.clone());
    let mut options = Options::new(tiers(), AppOrigin::new("https://app.example").unwrap());
    let prefix = "rust-display-".to_owned();
    options.format_price = Arc::new(move |minor, period| {
        let suffix = match period {
            Period::Month => "mo",
            Period::Year => "yr",
        };
        format!("{prefix}{minor}/{suffix}")
    });
    options.resolve_status = Some(Arc::new(ResolveStatus));
    let api = router_with_user_resolver(Arc::new(ResolveUser), bonds, options);
    let (status, catalogue) = request(&api, "GET", "/tiers", None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        catalogue["data"][1]["prices"][0]["price"],
        "rust-display-12050/yr"
    );
    let checkout = json!({"priceId":"price_rust_pro"});
    let (status, refusal) = request(
        &api,
        "POST",
        "/checkout",
        Some("rust-untrusted"),
        checkout.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        refusal,
        json!({"code":"auth.unauthorized","message":"Authentication required."})
    );
    assert!(provider.calls.lock().unwrap().is_empty());

    let id = Uuid::new_v4();
    let trusted = api.layer(Extension(TrustedIdentity(id)));
    assert_eq!(
        request(&trusted, "GET", "/status", None, Value::Null).await,
        (
            StatusCode::OK,
            json!({"planKey":"rust-custom","category":"rust-custom","name":"Application plan","limits":{},"isFree":false})
        )
    );
    let (status, reply) = request(&trusted, "POST", "/checkout", None, checkout).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        reply,
        json!({"checkoutUrl":"https://checkout.example/rust-checkout"})
    );
    assert_eq!(
        *provider.calls.lock().unwrap(),
        [(id, "price_rust_pro".to_owned())]
    );

    provider
        .missing_configuration
        .store(true, Ordering::Relaxed);
    for (path, payload) in [
        ("/checkout", json!({"priceId":"price_rust_pro"})),
        ("/cancel", Value::Null),
        ("/portal", json!({"returnPath":"/rust-billing"})),
    ] {
        let (status, refusal) = request(&trusted, "POST", path, None, payload).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            refusal,
            json!({
                "code":"config.notConfigured",
                "message":"STRIPE_SECRET_KEY is not set — billing is disabled. Stripe secret key — Stripe Dashboard → Developers → API keys; use the sk_test_ key in test mode, sk_live_ in production. Get it at https://dashboard.stripe.com/apikeys and add it to api/.env."
            })
        );
    }
    assert_eq!(provider.calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn billing_routes_sqlite_match_pricing_status_and_payment_contracts() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    billing_contract(database, false).await;
}

#[tokio::test]
#[ignore = "requires an isolated rust-* PostgreSQL database"]
async fn billing_routes_postgresql_match_pricing_status_and_payment_contracts() {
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
    billing_contract(database, true).await;
}

#[tokio::test]
async fn billing_preserves_provider_outcomes_and_public_catalogue_shapes() {
    #[derive(Clone, Copy)]
    enum Reply {
        Updated,
        Empty,
        Failure,
    }

    #[async_trait]
    impl BillingCheckout for Reply {
        async fn checkout(&self, _: Uuid, _: &str) -> Result<SubscriptionChange, PaymentError> {
            match self {
                Self::Updated => Ok(SubscriptionChange::Updated {
                    subscription: Some(UpdatedSubscription {
                        expires_at: Some("2099-01-01T00:00:00.000Z".into()),
                        auto_renews: Some(true),
                    }),
                }),
                Self::Empty => Ok(SubscriptionChange::Unchanged),
                Self::Failure => Err(PaymentError::RecordsUnavailable),
            }
        }
    }

    #[async_trait]
    impl BillingCancellation for Reply {
        async fn cancel(&self, _: Uuid) -> Result<bool, PaymentError> {
            match self {
                Self::Updated => Ok(true),
                Self::Empty => Ok(false),
                Self::Failure => Err(PaymentError::RecordsUnavailable),
            }
        }
    }

    #[async_trait]
    impl BillingPortal for Reply {
        async fn portal(&self, _: Uuid, _: &str) -> Result<Option<PortalSession>, PaymentError> {
            match self {
                Self::Updated | Self::Empty => Ok(None),
                Self::Failure => Err(PaymentError::RecordsUnavailable),
            }
        }
    }

    impl PaymentProvider for Reply {
        fn provider_name(&self) -> &'static str {
            "rust-fixture"
        }
        fn billing(&self) -> BillingOperations<'_> {
            BillingOperations {
                checkout: Some(self),
                cancellation: Some(self),
                portal: Some(self),
            }
        }
    }

    struct User(Uuid);
    #[async_trait]
    impl UserResolver for User {
        async fn resolve(&self, _: &Parts) -> Result<Option<Uuid>, AuthenticationError> {
            Ok(Some(self.0))
        }
    }

    struct UnavailableStatus;
    #[async_trait]
    impl StatusResolver<serde_json::Map<String, Value>> for UnavailableStatus {
        async fn status(&self, _: Uuid) -> Result<Option<BillingStatus>, ResolveStatusError> {
            Err(ResolveStatusError)
        }
    }

    let user = Arc::new(User(Uuid::new_v4()));
    let bonds = Arc::new(Registry::default());
    bonds.bond_named(PAYMENTS, "stripe", Arc::new(Reply::Failure));
    bonds.bond_named(PAYMENTS, "rust-selected", Arc::new(Reply::Updated));
    bonds.bond_named(PAYMENTS, "rust-empty", Arc::new(Reply::Empty));
    let create = |provider_name| {
        let mut options = Options::new(tiers(), AppOrigin::new("https://app.example").unwrap());
        options.provider_name = provider_name;
        options.resolve_status = Some(Arc::new(UnavailableStatus));
        options.public_pricing = Some(Arc::new(|| {
            serde_json::from_value(json!([
            {"key":"rust-pro","name":"Pro","perSeat":true,"limits":{"seats":5},"prices":[
                {"period":"month","price":"$10/mo","stripePriceId":"price_rust_monthly"},
                {"period":"year","price":"$100/yr","stripePriceId":"price_rust_yearly","savings":"2 months free"}
            ]}
        ])).unwrap()
        }));
        router_with_user_resolver(user.clone(), bonds.clone(), options)
    };
    let checkout_body = json!({"priceId":"price_rust_pro"});
    let active = create(Some("rust-selected".into()));
    assert_eq!(
        request(&active, "POST", "/checkout", None, checkout_body.clone()).await,
        (
            StatusCode::OK,
            json!({"updated":true,"subscription":{"expiresAt":"2099-01-01T00:00:00.000Z","autoRenews":true}})
        )
    );
    let (status, pricing) = request(&active, "GET", "/tiers", None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pricing["data"][0]["perSeat"], true);
    assert_eq!(pricing["data"][0]["prices"][1]["savings"], "2 months free");
    assert_eq!(
        pricing["data"][0]["prices"][1]["stripePriceId"],
        "price_rust_yearly"
    );

    let empty = create(Some("rust-empty".into()));
    let failed = create(None);
    for (app, path, body, status, code, message) in [
        (
            &empty,
            "/checkout",
            checkout_body.clone(),
            StatusCode::BAD_GATEWAY,
            "billing.checkoutFailed",
            "Could not start checkout. Try again later.",
        ),
        (
            &empty,
            "/cancel",
            Value::Null,
            StatusCode::BAD_REQUEST,
            "billing.cancelFailed",
            "No active subscription to cancel.",
        ),
        (
            &empty,
            "/portal",
            Value::Null,
            StatusCode::BAD_GATEWAY,
            "billing.portalFailed",
            "Could not create customer-portal session. Try again later.",
        ),
        (
            &failed,
            "/checkout",
            checkout_body,
            StatusCode::BAD_GATEWAY,
            "billing.checkoutFailed",
            "Could not start checkout. Try again later.",
        ),
        (
            &failed,
            "/cancel",
            Value::Null,
            StatusCode::BAD_GATEWAY,
            "billing.cancelFailed",
            "No active subscription to cancel.",
        ),
        (
            &failed,
            "/portal",
            Value::Null,
            StatusCode::BAD_GATEWAY,
            "billing.portalFailed",
            "Could not create customer-portal session. Try again later.",
        ),
    ] {
        assert_eq!(
            request(app, "POST", path, None, body).await,
            (status, json!({"code":code,"message":message}))
        );
    }
    assert_eq!(
        request(&failed, "GET", "/status", None, Value::Null).await,
        (
            StatusCode::BAD_GATEWAY,
            json!({"code":"billing.statusFailed","message":"Could not load billing status. Try again later."})
        )
    );
    let unavailable = create(Some("rust-not-configured".into()));
    let (status, pricing) = request(&unavailable, "GET", "/tiers", None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        pricing["data"][0]["prices"][1]["stripePriceId"],
        Value::Null
    );
    assert_eq!(pricing["data"][0]["prices"][1]["savings"], "2 months free");
}

#[tokio::test]
#[ignore = "requires an isolated rust-* PostgreSQL database"]
async fn postgres_billing_status_reads_existing_typescript_users_with_native_uuid_keys() {
    struct ResolveUser(Uuid);

    #[async_trait]
    impl UserResolver for ResolveUser {
        async fn resolve(&self, _: &Parts) -> Result<Option<Uuid>, AuthenticationError> {
            Ok(Some(self.0))
        }
    }

    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the PostgreSQL fixture URL");
    let mut target =
        url::Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL fixture URL is invalid"));
    assert!(
        target.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let admin = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let name = format!("rust-billing-uuid-{}", Uuid::new_v4());
    target.set_path(&format!("/{name}"));

    let outcome = tokio::spawn(async move {
        let database = Arc::new(Postgres::open_for_migrations(target.as_str(), FailureReporter::default()).await.unwrap());
        database.query(r#"CREATE TABLE users (id UUID PRIMARY KEY, "planKey" TEXT, "planExpiresAt" TIMESTAMPTZ)"#, &[]).await.unwrap();
        let user = Uuid::new_v4();
        let bonds = Arc::new(Registry::default());
        bonds.bond(DATABASE, database.clone());
        let app = router_with_user_resolver(
            Arc::new(ResolveUser(user)), bonds,
            Options::new(tiers(), AppOrigin::new("https://app.example").unwrap()),
        );
        let free = json!({"planKey":"free", "category":"free", "name":"Free", "limits":{}, "isFree":true});
        assert_eq!(request(&app, "GET", "/status", None, Value::Null).await, (StatusCode::OK, free.clone()));
        database.query(r#"INSERT INTO users (id, "planKey", "planExpiresAt") VALUES ($1, 'rust-pro', '2099-01-01T00:00:00Z')"#, &[Parameter::Uuid(user)]).await.unwrap();
        assert_eq!(request(&app, "GET", "/status", None, Value::Null).await, (
            StatusCode::OK, json!({"planKey":"rust-pro", "category":"rust-pro", "name":"Pro", "limits":{"seats":5}, "isFree":false})
        ));
        database.query(r#"UPDATE users SET "planExpiresAt" = '2000-01-01T00:00:00Z' WHERE id = $1"#, &[Parameter::Uuid(user)]).await.unwrap();
        assert_eq!(request(&app, "GET", "/status", None, Value::Null).await, (StatusCode::OK, free));
        database.close().await;
    }).await;

    admin
        .query(&format!("DROP DATABASE IF EXISTS \"{name}\""), &[])
        .await
        .unwrap();
    admin.close().await;
    outcome.unwrap();
}

async fn billing_contract(database: Arc<dyn Database>, postgres: bool) {
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    if postgres {
        // The reused contract database may have an older Rust auth schema.
        database.query(r#"ALTER TABLE users ADD COLUMN IF NOT EXISTS "planKey" TEXT, ADD COLUMN IF NOT EXISTS "planExpiresAt" TEXT"#, &[]).await.unwrap();
    }
    let bonds = Arc::new(Registry::default());
    bonds.bond(DATABASE, database.clone());
    let plans = Arc::new(Plans::defaults(false));
    bonds.bond(PLANS, Arc::clone(&plans) as Arc<dyn PlanService>);
    let app = auth.router().nest(
        "/billing",
        router(
            auth,
            bonds.clone(),
            Options::new(tiers(), AppOrigin::new("https://app.example").unwrap()),
        ),
    );
    let (status, pricing) = request(&app, "GET", "/billing/tiers", None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let bridged = plans
        .find_by_provider_product("stripe", "price_rust_pro")
        .unwrap();
    assert_eq!(bridged.plan_key, "rust-pro");
    assert_eq!(json!(bridged.alias), "rust-pro");
    assert_eq!(bridged.price, "$120.5");
    assert!(bridged.capabilities.premium);
    assert_eq!(
        pricing,
        json!({"data":[
            {"key":"free", "name":"Free", "limits":{}, "prices":[{"period":"month", "price":"$0", "stripePriceId":null}]},
            {"key":"rust-pro", "name":"Pro", "limits":{"seats":5}, "prices":[{"period":"year", "price":"$120.50/yr", "stripePriceId":null}]}
        ]})
    );
    for (method, path) in [
        ("GET", "status"),
        ("POST", "checkout"),
        ("POST", "cancel"),
        ("POST", "portal"),
    ] {
        assert_eq!(
            request(&app, method, &format!("/billing/{path}"), None, Value::Null).await,
            (
                StatusCode::UNAUTHORIZED,
                json!({"code":"auth.unauthorized","message":"Authentication required."})
            )
        );
    }
    let (status, account) = request(&app, "POST", "/users", None, json!({"username":format!("rust-{}", Uuid::new_v4()), "password":Uuid::new_v4().to_string()})).await;
    assert_eq!(status, StatusCode::CREATED);
    let token = account["accessToken"].as_str().unwrap();
    let user = account["user"]["id"].as_str().unwrap();
    let authenticated = Some(token);
    assert_eq!(
        request(&app, "GET", "/billing/status", authenticated, Value::Null)
            .await
            .1,
        json!({"planKey":"free","category":"free","name":"Free","limits":{},"isFree":true})
    );
    for (key, expected, expiry) in [
        ("rust-pro", "rust-pro", "2099-01-01T00:00:00Z"),
        ("rust-pro", "free", "2000-01-01T00:00:00Z"),
        ("stripeMonthly", "stripeMonthly", "2099-01-01T00:00:00Z"),
    ] {
        database
            .query(
                r#"UPDATE users SET "planKey" = $1, "planExpiresAt" = $2 WHERE id = $3"#,
                &[
                    Parameter::Text(key),
                    Parameter::Text(expiry),
                    Parameter::Text(user),
                ],
            )
            .await
            .unwrap();
        assert_eq!(
            request(&app, "GET", "/billing/status", authenticated, Value::Null)
                .await
                .1["planKey"],
            expected
        );
    }
    let (status, missing) = request(
        &app,
        "POST",
        "/billing/checkout",
        authenticated,
        json!({"priceId":45}),
    )
    .await;
    assert_eq!(
        (status, missing["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("billing.invalidPriceId"))
    );
    let (status, unknown) = request(
        &app,
        "POST",
        "/billing/checkout",
        authenticated,
        json!({"priceId":"rust-unknown"}),
    )
    .await;
    assert_eq!(
        (status, unknown["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("billing.unknownPriceId"))
    );
    bonds.bond_named(PAYMENTS, "receipt", Arc::new(ReceiptOnly));
    for (route, expected) in [
        ("checkout", StatusCode::SERVICE_UNAVAILABLE),
        ("cancel", StatusCode::SERVICE_UNAVAILABLE),
        ("portal", StatusCode::NOT_IMPLEMENTED),
    ] {
        assert_eq!(
            request(
                &app,
                "POST",
                &format!("/billing/{route}"),
                authenticated,
                json!({"priceId":"price_rust_pro"})
            )
            .await
            .0,
            expected
        );
    }
    let provider = Arc::new(Provider::default());
    bonds.bond_named(
        PAYMENTS,
        "stripe",
        Arc::clone(&provider) as Arc<dyn PaymentProvider>,
    );
    assert_eq!(
        request(&app, "GET", "/billing/tiers", None, Value::Null)
            .await
            .1["data"][1]["prices"][0]["stripePriceId"],
        "price_rust_pro"
    );
    assert_eq!(
        request(
            &app,
            "POST",
            "/billing/checkout",
            authenticated,
            json!({"priceId":"price_rust_pro", "userId":"rust-not-the-session-owner"})
        )
        .await,
        (
            StatusCode::OK,
            json!({"checkoutUrl":"https://checkout.example/rust-checkout"})
        )
    );
    assert_eq!(
        request(&app, "POST", "/billing/cancel", authenticated, Value::Null).await,
        (StatusCode::OK, json!({"canceled":true}))
    );
    for body in [
        json!({"returnPath":"//rust-off-origin.example"}),
        json!({"returnUrl":"https://app.example/billing"}),
    ] {
        assert_eq!(
            request(&app, "POST", "/billing/portal", authenticated, body).await,
            (
                StatusCode::OK,
                json!({"url":"https://portal.example/rust-portal"})
            )
        );
    }
    let owner = Uuid::parse_str(user).unwrap();
    assert_eq!(
        provider.calls.lock().unwrap().as_slice(),
        [
            (owner, "price_rust_pro".to_owned()),
            (owner, "rust-cancel".to_owned()),
            (owner, "https://app.example".to_owned()),
            (owner, "https://app.example/billing".to_owned())
        ]
    );
    database
        .query("DELETE FROM users WHERE id = $1", &[Parameter::Text(user)])
        .await
        .unwrap();
}
