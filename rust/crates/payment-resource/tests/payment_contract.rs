use std::sync::Arc;

use chrono::{NaiveDate, NaiveDateTime};
use molecule_api::database::Database;
use molecule_api::payments::{
    PaymentRecordInput, PaymentRecordService, Plan, PlanPeriod, PlanService,
};
use molecule_api_payment_resource::{
    Claim, CreatePaymentProps, NewRecord, PAYMENT_RESOURCE, PaymentProps, PaymentRecords, Plans,
    RecordError, UpdatePaymentProps, apple_monthly, apple_yearly, free_plan, google_monthly,
    google_yearly, period_time_at, stripe_monthly, stripe_yearly,
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::json;
use uuid::Uuid;

#[test]
fn plans_resolve_provider_products_in_order_and_keep_leap_year_periods() {
    let catalogue = Plans::defaults(false);
    assert_eq!(catalogue.default_plan().unwrap().title, "Free");
    assert_eq!(
        catalogue
            .all()
            .iter()
            .map(|plan| plan.plan_key.as_str())
            .collect::<Vec<_>>(),
        [
            "",
            "stripeMonthly",
            "stripeYearly",
            "appleMonthly",
            "appleYearly",
            "googleMonthly",
            "googleYearly"
        ]
    );
    assert!(catalogue.find_by_product("").is_none());
    assert_eq!(
        catalogue.find_by_product("price_test_id").unwrap().plan_key,
        "stripeMonthly"
    );
    assert!(
        catalogue
            .find_by_provider_product("google", "price_test_id")
            .is_none()
    );
    let stripe = Plan {
        plan_key: "stripeMonthly".to_owned(),
        platform_key: "stripe".to_owned(),
        platform_product_id: "prod_rust_main".to_owned(),
        platform_price_ids: vec!["price_rust_bridge".to_owned()],
        ..Plan::default()
    };
    catalogue.register(vec![stripe.clone()]);
    assert_eq!(
        catalogue.find_by_provider_product("stripe", "price_rust_bridge"),
        Some(stripe)
    );
    assert_eq!(catalogue.all().len(), 7);
    assert_eq!(
        Plans::defaults(true)
            .find_by_product("price_prod_id")
            .unwrap()
            .plan_key,
        "stripeMonthly"
    );
    let valid_date = |year, month, day| -> NaiveDateTime {
        NaiveDate::from_ymd_opt(year, month, day)
            .unwrap()
            .and_hms_opt(6, 0, 0)
            .unwrap()
    };
    let before_leap_year = valid_date(2023, 3, 1);
    let leap_day = valid_date(2024, 2, 29);
    let day = 86_400_000;
    assert_eq!(
        period_time_at(PlanPeriod::Year, before_leap_year),
        Some(366 * day)
    );
    assert_eq!(period_time_at(PlanPeriod::Year, leap_day), Some(366 * day));
    assert_eq!(
        period_time_at(PlanPeriod::Month, leap_day),
        Some(30 * day + day / 2)
    );
    assert_eq!(period_time_at(PlanPeriod::None, leap_day), Some(0));
}

#[tokio::test]
async fn sqlite_payment_claims_are_atomic_and_account_scoped() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    record_contract(database).await;
}

#[tokio::test]
#[ignore = "requires an isolated rust-* PostgreSQL database"]
async fn postgres_payment_claims_are_atomic_and_account_scoped() {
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
    record_contract(database).await;
}

async fn record_contract(database: Arc<dyn Database>) {
    let records = PaymentRecords::open(database.clone()).await.unwrap();
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let stripe = "rust-stripe-fixture";
    let transaction = format!("rust-pay-{}", Uuid::new_v4());
    let customer = format!("rust-customer-{}", Uuid::new_v4());
    let data = json!({"customerId": customer});
    let propose = |user| NewRecord {
        user,
        platform: stripe,
        transaction: &transaction,
        product: "rust-verified-product",
        data: Some(&data),
        receipt: Some("rust-receipt"),
    };
    let (a, b) = tokio::join!(
        records.claim(propose(first)),
        records.claim(propose(second))
    );
    let (winner, other) = match (a, b) {
        (Ok(Claim::Created), Err(RecordError::AlreadyClaimed)) => (first, second),
        (Err(RecordError::AlreadyClaimed), Ok(Claim::Created)) => (second, first),
        _ => panic!("expected one winner and one ownership conflict"),
    };
    assert_eq!(
        records.claim(propose(winner)).await.unwrap(),
        Claim::AlreadyOwned
    );
    assert_eq!(
        records
            .find_by_transaction(stripe, &transaction)
            .await
            .unwrap(),
        Some(winner)
    );
    assert_eq!(
        records
            .find_by_customer_data(stripe, "customerId", &customer)
            .await
            .unwrap(),
        Some(winner)
    );
    assert!(records.find_by_user(other, stripe).await.unwrap().is_none());
    let stored = records.find_by_user(winner, stripe).await.unwrap().unwrap();
    assert_eq!(stored.transaction.as_deref(), Some(transaction.as_str()));
    assert_eq!(stored.data, data);
    let extra_transaction = format!("rust-pay-{}", Uuid::new_v4());
    let mut rolled_back = database.begin().await.unwrap();
    assert_eq!(
        records
            .claim_in(
                rolled_back.as_mut(),
                NewRecord {
                    transaction: &extra_transaction,
                    ..propose(winner)
                }
            )
            .await
            .unwrap(),
        Claim::Created
    );
    rolled_back.rollback().await.unwrap();
    assert_eq!(
        records
            .find_by_transaction(stripe, &extra_transaction)
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        records
            .claim(NewRecord {
                transaction: &extra_transaction,
                ..propose(other)
            })
            .await
            .unwrap(),
        Claim::Created
    );
    assert!(matches!(
        records
            .find_by_customer_data(stripe, "customerId", &customer)
            .await,
        Err(RecordError::AlreadyClaimed)
    ));
    assert_eq!(records.delete_by_user(winner).await.unwrap(), 1);
    assert!(
        records
            .find_by_user(winner, stripe)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        records
            .find_by_customer_data(stripe, "customerId", &customer)
            .await
            .unwrap(),
        Some(other)
    );
    assert_eq!(records.delete_by_user(other).await.unwrap(), 1);
}

#[tokio::test]
async fn payment_resource_exposes_individual_default_plans_and_record_service_contract() {
    assert_eq!(PAYMENT_RESOURCE, ("Payment", "payments"));
    assert_eq!(free_plan().plan_key, "");
    assert_eq!(stripe_monthly(false).platform_product_id, "price_test_id");
    assert_eq!(stripe_monthly(true).platform_product_id, "price_prod_id");
    assert_eq!(stripe_yearly(false).price, "$55");
    assert_eq!(
        apple_monthly().platform_product_id,
        "molecule_monthly_early_adopter"
    );
    assert_eq!(
        apple_yearly().platform_product_id,
        "molecule_yearly_early_adopter"
    );
    assert_eq!(
        google_monthly().platform_product_id,
        "monthly_early_adopter"
    );
    assert_eq!(google_yearly().platform_product_id, "yearly_early_adopter");
    assert_eq!(Plans::from_env().all().len(), 7);

    let props = PaymentProps {
        id: Uuid::new_v4().to_string(),
        created_at: "2026-01-01T00:00:00.000Z".to_owned(),
        updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
        user_id: Uuid::new_v4().to_string(),
        transaction_id: Some("tx_1".to_owned()),
        product_id: "prod_1".to_owned(),
        platform_key: "stripe".to_owned(),
        data: Some(json!({"customerId": "cus_1"})),
        receipt: None,
    };
    let wire = serde_json::to_value(&props).unwrap();
    assert_eq!(wire["transactionId"], "tx_1");
    assert_eq!(serde_json::from_value::<PaymentProps>(wire).unwrap(), props);
    let _create = CreatePaymentProps::default();
    let _update = UpdatePaymentProps::default();

    // PaymentRecords implements swappable PaymentRecordService
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let records = PaymentRecords::open(database).await.unwrap();
    let service: &dyn PaymentRecordService = &records;
    let user = Uuid::new_v4();
    service
        .store(PaymentRecordInput {
            user_id: user,
            platform_key: "revenuecat".to_owned(),
            product_id: "pro_monthly".to_owned(),
            transaction_id: Some("rc_tx_1".to_owned()),
            receipt: Some(user.to_string()),
            data: json!({"customerId": "rc_orig_1"}),
        })
        .await
        .unwrap();
    assert_eq!(
        service
            .find_by_transaction("revenuecat", "rc_tx_1")
            .await
            .unwrap(),
        Some(user)
    );
    assert_eq!(
        service
            .find_by_customer_data("revenuecat", "customerId", "rc_orig_1")
            .await
            .unwrap(),
        Some(user)
    );
    service.delete_by_user(user).await.unwrap();
    assert_eq!(
        service
            .find_by_transaction("revenuecat", "rc_tx_1")
            .await
            .unwrap(),
        None
    );
}
