use std::{sync::Mutex, time::Duration};

use molecule_api::{
    payments::{
        AppOrigin, Capabilities, DEFAULT_PLAN_UPDATED_PATH, HeaderMap, NormalizedPurchase,
        NormalizedSubscription, NotificationEntitlement, ParsedNotification, PaymentError,
        PaymentMethod, Plan, PlanAlias, PlanPeriod, PlanService, SubscriptionStatus,
        VerifiedSubscription, WebhookEvent, sign_stripe_signature, verify_stripe_signature,
    },
    secrets::{ConfigNotConfigured, Definition, Definitions},
};
use serde_json::{from_value, json, to_value};

#[derive(Default)]
struct MemoryPlans(Mutex<Vec<Plan>>);

impl PlanService for MemoryPlans {
    fn find(&self, key: &str) -> Option<Plan> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .find(|plan| plan.plan_key == key)
            .cloned()
    }

    fn all(&self) -> Vec<Plan> {
        self.0.lock().unwrap().clone()
    }

    fn register(&self, entries: Vec<Plan>) {
        self.0.lock().unwrap().extend(entries);
    }
}

#[test]
fn payments_core_subscription_status_and_wire_shapes_match_typescript() {
    let cases = [
        (SubscriptionStatus::Active, "active", true),
        (SubscriptionStatus::Trialing, "trialing", true),
        (SubscriptionStatus::Canceled, "canceled", false),
        (SubscriptionStatus::Expired, "expired", false),
        (SubscriptionStatus::PastDue, "past_due", false),
        (SubscriptionStatus::Paused, "paused", false),
        (SubscriptionStatus::Pending, "pending", false),
        (SubscriptionStatus::Unknown, "unknown", false),
    ];
    for (status, wire, active) in cases {
        assert_eq!(to_value(status).unwrap(), json!(wire));
        assert_eq!(
            from_value::<SubscriptionStatus>(json!(wire)).unwrap(),
            status
        );
        assert_eq!(status.is_active(), active);
    }

    // NormalizedSubscription omits None optional fields instead of emitting null
    let normalized = NormalizedSubscription {
        provider: "stripe".to_owned(),
        subscription_id: "sub_123".to_owned(),
        product_id: "prod_123".to_owned(),
        status: SubscriptionStatus::Active,
        is_active: true,
        current_period_start: None,
        current_period_end: Some(0),
        will_renew: None,
        canceled_at: None,
        raw_data: json!({"id": "sub_123"}),
    };
    let wire = to_value(&normalized).unwrap();
    assert_eq!(
        wire,
        json!({
            "provider": "stripe",
            "subscriptionId": "sub_123",
            "productId": "prod_123",
            "status": "active",
            "isActive": true,
            "currentPeriodEnd": 0,
            "rawData": {"id": "sub_123"}
        })
    );
    assert_eq!(
        from_value::<NormalizedSubscription>(wire).unwrap(),
        normalized
    );

    let purchase = NormalizedPurchase {
        provider: "apple".to_owned(),
        purchase_id: "tx_1".to_owned(),
        product_id: "coins_100".to_owned(),
        is_valid: true,
        purchase_date: Some(1_700_000_000_000),
        raw_data: json!({"ok": true}),
    };
    let purchase_wire = to_value(&purchase).unwrap();
    assert_eq!(purchase_wire["purchaseId"], "tx_1");
    assert_eq!(purchase_wire["isValid"], true);
    assert_eq!(
        from_value::<NormalizedPurchase>(purchase_wire).unwrap(),
        purchase
    );

    // VerifiedSubscription deserializes when `data` is omitted
    let verified: VerifiedSubscription = from_value(json!({
        "productId": "prod_1",
        "autoRenews": true
    }))
    .unwrap();
    assert_eq!(verified.product_id, "prod_1");
    assert_eq!(verified.auto_renews, Some(true));
    assert!(verified.data.is_null());

    let method = PaymentMethod {
        id: "pm_1".to_owned(),
        brand: "visa".to_owned(),
        last4: "4242".to_owned(),
        exp_month: 12,
        exp_year: 2030,
        customer_id: None,
    };
    assert_eq!(
        to_value(&method).unwrap(),
        json!({"id":"pm_1","brand":"visa","last4":"4242","expMonth":12,"expYear":2030})
    );
    let owned_method = PaymentMethod {
        customer_id: Some("cus_42".to_owned()),
        ..method.clone()
    };
    assert_eq!(
        to_value(&owned_method).unwrap(),
        json!({
            "id": "pm_1",
            "brand": "visa",
            "last4": "4242",
            "expMonth": 12,
            "expYear": 2030,
            "customerId": "cus_42"
        })
    );
    assert_eq!(
        from_value::<PaymentMethod>(to_value(&owned_method).unwrap()).unwrap(),
        owned_method
    );

    let event = WebhookEvent {
        event_type: "renewed".to_owned(),
        customer_id: Some("cus_1".to_owned()),
        status: Some(SubscriptionStatus::Active),
        ..WebhookEvent::default()
    };
    assert_eq!(
        to_value(&event).unwrap(),
        json!({"type": "renewed", "customerId": "cus_1", "status": "active"})
    );

    let parsed = ParsedNotification {
        event_type: "expired".to_owned(),
        transaction_id: Some("tx_9".to_owned()),
        auto_renews: Some(false),
        ..ParsedNotification::default()
    };
    assert_eq!(
        to_value(&parsed).unwrap(),
        json!({"type": "expired", "transactionId": "tx_9", "autoRenews": false})
    );
}

#[test]
fn payments_core_plans_support_custom_periods_and_open_capabilities() {
    let plan = Plan {
        plan_key: "team-weekly".to_owned(),
        platform_key: "stripe".to_owned(),
        platform_product_id: "prod_team".to_owned(),
        platform_price_ids: vec!["price_weekly_1".to_owned()],
        alias: PlanAlias::Named("team".to_owned()),
        period: PlanPeriod::Custom("week".to_owned()),
        price: "$5".to_owned(),
        auto_renews: Some(true),
        title: "Team Weekly".to_owned(),
        description: "Weekly team seats".to_owned(),
        capabilities: Capabilities { premium: true },
        ..Plan::default()
    }
    .with_capability("seats", true)
    .with_capability("export", false);

    assert!(plan.has_capability("premium"));
    assert!(plan.has_capability("seats"));
    assert!(!plan.has_capability("export"));
    assert!(!plan.has_capability("unknown"));
    assert!(plan.matches_product("prod_team"));
    assert!(plan.matches_product("price_weekly_1"));
    assert!(!plan.matches_product(""));
    assert!(!plan.matches_product("price_other"));

    let wire = to_value(&plan).unwrap();
    assert_eq!(wire["period"], "week");
    assert_eq!(wire["alias"], "team");
    assert_eq!(
        wire["capabilities"],
        json!({"premium": true, "seats": true, "export": false})
    );
    let round_trip: Plan = from_value(wire).unwrap();
    assert_eq!(round_trip, plan);

    let service = MemoryPlans::default();
    service.register(vec![
        Plan {
            plan_key: String::new(),
            title: "Free".to_owned(),
            ..Plan::default()
        },
        plan.clone(),
    ]);
    assert_eq!(service.default_plan().unwrap().title, "Free");
    assert_eq!(
        service.find_by_product("price_weekly_1").unwrap().plan_key,
        "team-weekly"
    );
    assert_eq!(
        service
            .find_by_provider_product("stripe", "price_weekly_1")
            .unwrap()
            .plan_key,
        "team-weekly"
    );
    assert!(
        service
            .find_by_provider_product("apple", "price_weekly_1")
            .is_none()
    );
}

#[test]
fn payments_core_redirects_config_errors_and_stripe_signatures_match_contract() {
    assert_eq!(DEFAULT_PLAN_UPDATED_PATH, "/plan-updated");
    let origin = AppOrigin::resolve(
        Some("https://app.example.test///"),
        Some("https://ignored.example.test"),
        Some(4000),
    )
    .unwrap();
    assert_eq!(origin.as_str(), "https://app.example.test");
    assert!(!origin.using_fallback_origin);

    let resolved = origin
        .resolve_checkout_urls(
            "stripe",
            Some("{CHECKOUT_SESSION_ID}"),
            Some("/billing/done"),
            Some("/pricing"),
        )
        .unwrap();
    assert_eq!(
        resolved.success_url,
        "https://app.example.test/billing/done?provider=stripe&sessionId={CHECKOUT_SESSION_ID}"
    );
    assert_eq!(resolved.cancel_url, "https://app.example.test/pricing");
    assert_eq!(resolved.app_origin, "https://app.example.test");
    assert!(!resolved.using_fallback_origin);

    // ConfigNotConfigured exposes status 503, errorKey, key, capability, and description
    let not_configured = ConfigNotConfigured::new("STRIPE_SECRET_KEY", Some("payments"));
    assert_eq!(not_configured.key(), "STRIPE_SECRET_KEY");
    assert_eq!(not_configured.capability(), Some("payments"));
    assert_eq!(not_configured.status_code(), 503);
    assert_eq!(not_configured.error_key(), "config.notConfigured");
    let error = PaymentError::from(not_configured);
    assert!(error.is_not_configured());
    assert_eq!(error.not_configured(), Some(not_configured));

    let definitions = Definitions::default();
    let mut def = Definition::required("STRIPE_SECRET_KEY", "Stripe API key.");
    def.help_url = Some("https://dashboard.stripe.com/apikeys".to_owned());
    definitions.register(def);
    let described = not_configured.describe(&definitions);
    assert!(described.contains("STRIPE_SECRET_KEY is not set"));
    assert!(described.contains("https://dashboard.stripe.com/apikeys"));

    // Stripe webhook signature verification (valid, rotation, tampered, expired, future skew)
    let payload = br#"{"id":"evt_1","type":"invoice.paid"}"#;
    let secret = b"whsec_rust_test_fixture";
    let now = 1_800_000_000_i64;
    let tolerance = Duration::from_secs(300);
    let header = sign_stripe_signature(secret, payload, now).unwrap();
    assert_eq!(
        verify_stripe_signature(secret, payload, &header, now, tolerance),
        Ok(())
    );
    // Key rotation: multiple v1 signatures, second matches
    let rotated = format!(
        "t={now},v1={},{}",
        "0".repeat(64),
        header.split_once(',').unwrap().1
    );
    assert_eq!(
        verify_stripe_signature(secret, payload, &rotated, now, tolerance),
        Ok(())
    );
    assert_eq!(
        verify_stripe_signature(secret, b"{}", &header, now, tolerance),
        Err(PaymentError::InvalidSignature)
    );
    assert_eq!(
        verify_stripe_signature(secret, payload, &header, now + 301, tolerance),
        Err(PaymentError::ExpiredSignature)
    );
    assert_eq!(
        verify_stripe_signature(secret, payload, &header, now - 301, tolerance),
        Err(PaymentError::ExpiredSignature)
    );
}

#[test]
fn payments_core_webhook_signature_hardening_and_error_variants_match_contract() {
    let secret = b"whsec_wave2a_contract";
    let payload = br#"{"id":"evt_2","type":"customer.subscription.updated"}"#;
    let now = 1_800_000_000_i64;
    let tolerance = Duration::from_secs(300);
    let signed = sign_stripe_signature(secret, payload, now).unwrap();

    // Empty payload is always rejected for both signing and verification
    assert_eq!(
        sign_stripe_signature(secret, b"", now),
        Err(PaymentError::InvalidSignature)
    );
    assert_eq!(
        verify_stripe_signature(secret, b"", &signed, now, tolerance),
        Err(PaymentError::InvalidSignature)
    );

    // Duration::ZERO disables timestamp tolerance checks (matches TS toleranceSeconds: 0)
    assert_eq!(
        verify_stripe_signature(secret, payload, &signed, now + 86_400, Duration::ZERO),
        Ok(())
    );
    assert_eq!(
        verify_stripe_signature(secret, payload, &signed, now - 86_400, Duration::ZERO),
        Ok(())
    );

    // Whitespace around `=` and `,` is trimmed cleanly
    let digest = signed.split_once(",v1=").unwrap().1;
    let padded_header = format!(" t = {now} , v1 = {digest} ");
    assert_eq!(
        verify_stripe_signature(secret, payload, &padded_header, now, tolerance),
        Ok(())
    );

    // Uppercase hex in v1 digest is rejected
    let upper_digest = digest.to_ascii_uppercase();
    assert_ne!(upper_digest, digest);
    let upper_header = format!("t={now},v1={upper_digest}");
    assert_eq!(
        verify_stripe_signature(secret, payload, &upper_header, now, tolerance),
        Err(PaymentError::InvalidSignature)
    );

    // HeaderMap re-export, optional Renew.auto_renews, and NotFound/InvalidState variants
    let mut headers = HeaderMap::new();
    headers.insert("stripe-signature", signed.parse().unwrap());
    assert!(headers.contains_key("stripe-signature"));

    let unknown_auto_renew = NotificationEntitlement::Renew {
        product_id: Some("pro_monthly".to_owned()),
        price_id: None,
        expires_at: None,
        auto_renews: None,
    };
    assert!(matches!(
        unknown_auto_renew,
        NotificationEntitlement::Renew {
            auto_renews: None,
            ..
        }
    ));
    assert_eq!(
        PaymentError::NotFound.to_string(),
        "payment resource not found"
    );
    assert_eq!(
        PaymentError::InvalidState.to_string(),
        "payment is in an invalid state for this operation"
    );
}
