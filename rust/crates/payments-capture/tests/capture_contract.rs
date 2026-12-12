use std::{
    num::NonZeroU32,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use chrono::{DateTime, Utc};
use molecule_api::{
    bond::Registry,
    payments::{
        AppOrigin, PAYMENTS, PaymentError, PaymentMethod, PaymentProvider, SetupIntentParams,
        SubscriptionChange, SubscriptionStatus,
    },
};
use molecule_api_payments_capture::{Capture, Card, CheckoutState, Config, Interval, Price};
use uuid::Uuid;

fn fixture(automatically_complete: bool) -> (Capture, Arc<AtomicI64>) {
    let clock = Arc::new(AtomicI64::new(time("2024-01-31T12:00:00Z").timestamp()));
    let mut config = Config::new(AppOrigin::new("https://rust-payments.example.test").unwrap());
    config.strict_catalog = true;
    config.auto_complete_checkout = automatically_complete;
    config.clock = {
        let clock = clock.clone();
        Arc::new(move || DateTime::from_timestamp(clock.load(Ordering::Relaxed), 0).unwrap())
    };
    for (id, product, amount) in [
        ("rust-basic", "rust-base-product", 1000),
        ("rust-pro", "rust-pro-product", 2000),
    ] {
        config.catalog.insert(
            id.to_owned(),
            Price {
                product_id: product.to_owned(),
                interval: Interval::Month,
                unit_amount: Some(amount),
                currency: "usd".to_owned(),
            },
        );
    }
    (Capture::new(config), clock)
}

fn time(value: &str) -> DateTime<Utc> {
    value.parse().unwrap()
}

fn url(change: SubscriptionChange) -> String {
    match change {
        SubscriptionChange::Checkout { url } => url,
        _ => panic!("expected hosted checkout"),
    }
}

#[tokio::test]
async fn capture_card_setup_is_idempotent_and_preserves_only_safe_display_fields() {
    let (capture, _) = fixture(true);
    let user = Uuid::new_v4();
    let options = || SetupIntentParams {
        metadata: [("userId".to_owned(), user.to_string())].into(),
        idempotency_key: Some("rust-capture-setup".to_owned()),
        ..SetupIntentParams::default()
    };
    let first = capture.setup_intent(options()).await.unwrap();
    let repeat = capture.setup_intent(options()).await.unwrap();
    assert_eq!(repeat.id, first.id);
    assert_eq!(repeat.customer_id, first.customer_id);
    let conflict = SetupIntentParams {
        metadata: [("userId".to_owned(), Uuid::new_v4().to_string())].into(),
        ..options()
    };
    assert_eq!(
        capture.setup_intent(conflict).await.err(),
        Some(PaymentError::InvalidInput)
    );
    let unknown = SetupIntentParams {
        customer_id: Some("rust-capture-unknown".to_owned()),
        ..SetupIntentParams::default()
    };
    assert!(capture.setup_intent(unknown).await.is_err());
    assert!(
        capture
            .confirm_setup_intent(
                &first.id,
                Card {
                    last4: "123456".to_owned(),
                    ..Card::default()
                }
            )
            .is_err()
    );
    let card = capture
        .confirm_setup_intent(&first.id, Card::default())
        .unwrap();
    assert_eq!(card.last4, "4242");
    assert_eq!(card.brand, "visa");
    assert_eq!(card.exp_year, 2027);
    assert_eq!(card.exp_month, 12);
    assert!(
        capture
            .confirm_setup_intent(&first.id, Card::default())
            .is_err()
    );
    assert_eq!(
        card.customer_id.as_deref(),
        Some(first.customer_id.as_str())
    );
    assert_eq!(
        capture.payment_method(&card.id).await.unwrap().unwrap(),
        card
    );
    assert!(capture.detach_payment_method(&card.id).await.unwrap());
    assert!(!capture.detach_payment_method(&card.id).await.unwrap());
    assert_eq!(
        capture.payment_method(&card.id).await.unwrap().unwrap(),
        PaymentMethod {
            customer_id: None,
            ..card.clone()
        }
    );
    let same_customer = capture
        .setup_intent(SetupIntentParams {
            customer_id: Some(first.customer_id.clone()),
            ..SetupIntentParams::default()
        })
        .await
        .unwrap();
    assert_eq!(same_customer.customer_id, first.customer_id);
    assert_ne!(same_customer.id, first.id);
}

#[tokio::test]
async fn capture_registry_checkout_switches_paid_plans_without_invoking_a_vendor() {
    let registry = Registry::default();
    let (capture, _) = fixture(true);
    let capture = Arc::new(capture);
    registry.bond_named(PAYMENTS, "stripe", capture.clone());
    let provider = registry.require_named(PAYMENTS, "stripe").unwrap();
    let billing = provider.billing();
    let user = Uuid::new_v4();
    let checkout = billing.checkout.unwrap();
    assert_eq!(
        checkout.checkout(user, "rust-missing").await.err(),
        Some(PaymentError::InvalidInput)
    );
    assert!(
        billing
            .portal
            .unwrap()
            .portal(user, "/rust-settings")
            .await
            .unwrap()
            .is_none()
    );
    let destination = url(checkout.checkout(user, "rust-basic").await.unwrap());
    let snapshot = capture.checkouts().unwrap();
    assert_eq!(snapshot.len(), 1);
    let session = &snapshot[0];
    assert_eq!(session.state, CheckoutState::Complete);
    assert!(destination.starts_with("https://rust-payments.example.test/"));
    assert!(destination.ends_with("provider=stripe&sessionId=cs_capture_000001"));
    let initial = provider
        .verify_subscription(&session.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(initial.price_id.as_deref(), Some("rust-basic"));
    assert_eq!(initial.product_id, "rust-base-product");
    assert_eq!(initial.data["viaCheckoutSession"], true);
    assert_eq!(
        initial.expires_at.as_deref(),
        Some("2024-03-02T12:00:00.000Z")
    );
    let subscribed = initial.transaction_id.unwrap();
    assert!(matches!(
        checkout.checkout(user, "rust-pro").await.unwrap(),
        SubscriptionChange::Updated {
            subscription: Some(_)
        },
    ));
    let updated = provider
        .verify_subscription(&subscribed)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(updated.product_id, "rust-pro-product");
    assert_eq!(updated.data["viaCheckoutSession"], false);
    assert_eq!(capture.checkouts().unwrap().len(), 1);
    let portal = billing
        .portal
        .unwrap()
        .portal(user, "https://rust-payments.example.test/settings")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(portal.url, "https://rust-payments.example.test/settings");
}

#[tokio::test]
async fn capture_failed_renewals_withhold_entitlements_and_refunds_cancel_atomically() {
    let (capture, clock) = fixture(true);
    let user = Uuid::new_v4();
    capture
        .change(user, "rust-pro", NonZeroU32::new(3).unwrap())
        .unwrap();
    let id = capture.checkouts().unwrap()[0]
        .subscription_id
        .clone()
        .unwrap();
    let unpaid = capture.renew(&id, false).unwrap();
    assert_eq!(unpaid.status, SubscriptionStatus::PastDue);
    assert_eq!(unpaid.period_start, time("2024-03-02T12:00:00Z"));
    assert!(capture.verify_subscription(&id).await.unwrap().is_none());
    assert_eq!(
        capture.change(user, "rust-basic", NonZeroU32::MIN).err(),
        Some(PaymentError::InvalidInput)
    );
    assert_eq!(capture.checkouts().unwrap().len(), 1);
    let paid = capture.renew(&id, true).unwrap();
    assert_eq!(paid.status, SubscriptionStatus::Active);
    assert!(
        capture
            .billing()
            .cancellation
            .unwrap()
            .cancel(user)
            .await
            .unwrap()
    );
    assert_eq!(
        capture
            .verify_subscription(&id)
            .await
            .unwrap()
            .unwrap()
            .auto_renews,
        Some(false)
    );
    clock.store(paid.period_end.timestamp(), Ordering::Relaxed);
    assert!(capture.verify_subscription(&id).await.unwrap().is_none());
    assert!(capture.renew(&id, true).is_err());
    let refund = capture
        .refund(&id, None, Some("rust-fixture".to_owned()), true)
        .unwrap();
    assert_eq!(refund.amount, Some(6000));
    assert_eq!(refund.currency, "usd");
    assert_eq!(capture.refunds().unwrap(), vec![refund]);
}

#[tokio::test]
async fn capture_reuses_only_open_checkout_and_preserves_owner_isolation() {
    let (capture, clock) = fixture(false);
    let user = Uuid::new_v4();
    let capture = Arc::new(capture);
    let mut calls = Vec::new();
    for _ in 0..8 {
        let capture = capture.clone();
        calls.push(tokio::spawn(async move {
            url(capture.change(user, "rust-basic", NonZeroU32::MIN).unwrap())
        }));
    }
    let mut destinations = Vec::new();
    for call in calls {
        destinations.push(call.await.unwrap());
    }
    assert!(destinations.iter().all(|item| *item == destinations[0]));
    let first = capture.checkouts().unwrap().remove(0);
    assert!(
        capture
            .verify_subscription(&first.id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        capture.complete_checkout(&first.id, false).unwrap().state,
        CheckoutState::Expired
    );
    assert!(capture.complete_checkout(&first.id, true).is_err());
    let second = url(capture.change(user, "rust-basic", NonZeroU32::MIN).unwrap());
    clock.fetch_add(300, Ordering::Relaxed);
    assert_ne!(
        url(capture.change(user, "rust-basic", NonZeroU32::MIN).unwrap()),
        second
    );
    let other = Uuid::new_v4();
    assert!(
        !capture
            .billing()
            .cancellation
            .unwrap()
            .cancel(other)
            .await
            .unwrap()
    );
    assert!(
        capture
            .billing()
            .portal
            .unwrap()
            .portal(other, "https://rust-payments.example.test/")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        capture
            .checkouts()
            .unwrap()
            .iter()
            .all(|session| session.user == user)
    );
    capture.clear().unwrap();
    assert!(capture.checkouts().unwrap().is_empty());
    assert!(
        url(capture.change(user, "rust-basic", NonZeroU32::MIN).unwrap())
            .ends_with("cs_capture_000001")
    );
}

#[tokio::test]
async fn capture_quantity_checkout_relative_portal_ledger_and_renewal_helpers() {
    let (capture, _) = fixture(true);
    let user = Uuid::new_v4();
    let billing = capture.billing();
    let checkout = billing.checkout.unwrap();
    let portal = billing.portal.unwrap();

    // BillingCheckout::checkout_quantity preserves requested quantity (>1).
    let change = checkout
        .checkout_quantity(user, "rust-pro", NonZeroU32::new(5).unwrap())
        .await
        .unwrap();
    assert!(matches!(change, SubscriptionChange::Checkout { .. }));
    let subs = capture.subscriptions().unwrap();
    assert_eq!(subs.len(), 1);
    assert_eq!(subs[0].quantity.get(), 5);
    assert!(subs[0].item_id.starts_with("si_capture_"));

    // Relative return path and omitted return path both resolve against AppOrigin.
    let rel_portal = portal
        .portal(user, "/account/billing")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        rel_portal.url,
        "https://rust-payments.example.test/account/billing"
    );
    let default_portal = portal.portal_optional(user, None).await.unwrap().unwrap();
    assert_eq!(default_portal.url, "https://rust-payments.example.test");
    assert_eq!(capture.portal_sessions().unwrap().len(), 2);

    // Ledger exposes customers, setup intents, payment methods with customer_id, and operations.
    assert_eq!(capture.customers().unwrap().len(), 1);
    let setup = capture
        .setup_intent(SetupIntentParams {
            customer_id: Some(subs[0].customer_id.clone()),
            ..SetupIntentParams::default()
        })
        .await
        .unwrap();
    assert_eq!(capture.setup_intents().unwrap().len(), 1);
    let card = capture
        .confirm_setup_intent(&setup.id, Card::default())
        .unwrap();
    assert_eq!(
        capture.payment_methods().unwrap()[0].customer_id.as_deref(),
        Some(subs[0].customer_id.as_str())
    );
    assert!(capture.detach_payment_method(&card.id).await.unwrap());
    assert_eq!(capture.payment_methods().unwrap()[0].customer_id, None);

    // fail_renewal & renew_subscription aliases match renew(id, false/true).
    let failed = capture.fail_renewal(&subs[0].id).unwrap();
    assert_eq!(failed.status, SubscriptionStatus::PastDue);
    let renewed = capture.renew_subscription(&subs[0].id).unwrap();
    assert_eq!(renewed.status, SubscriptionStatus::Active);
    assert!(!capture.operations().unwrap().is_empty());
}
