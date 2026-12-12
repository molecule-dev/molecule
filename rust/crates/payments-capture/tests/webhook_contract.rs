use std::{
    io::Write,
    num::NonZeroU32,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
};

use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::{
    payments::{
        AppOrigin, HeaderMap, NotificationAuthentication, NotificationEntitlement, PaymentError,
        PaymentProvider, SetupIntentParams, SubscriptionStatus, sign_stripe_signature,
    },
    secrets::SecretValue,
};
use molecule_api_payments_capture::{
    CAPTURE_SIGNATURE_HEADER, Capture, Card, Config, DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    WebhookSource, map_event_type, normalize_status, parse_webhook_event,
};
use serde_json::{Map, Value, json};
use uuid::Uuid;

const SECRET: &str = "rust-capture-local-hmac-fixture";

fn fixture() -> (Capture, DateTime<Utc>) {
    let now = "2026-01-30T12:30:01Z".parse().unwrap();
    let mut configuration =
        Config::new(AppOrigin::new("https://rust-capture.example.test").unwrap());
    configuration.webhook_secret = Some(SecretValue::new(SECRET));
    configuration.clock = Arc::new(move || now);
    (Capture::new(configuration), now)
}

#[test]
fn capture_exchanges_signed_events_with_the_original_typescript_bond() {
    let (capture, now) = fixture();
    capture
        .change(Uuid::new_v4(), "rust-capture-monthly", NonZeroU32::MIN)
        .unwrap();
    let checkout = capture.checkouts().unwrap().remove(0);
    let webhook = capture
        .build_webhook(
            "customer.subscription.updated",
            WebhookSource::Subscription(checkout.subscription_id.as_deref().unwrap()),
            None,
        )
        .unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/webhook-fixture.mjs");
    let mut child = Command::new("node")
        .arg(fixture)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(
            json!({
                "raw":std::str::from_utf8(&webhook.raw_body).unwrap(),"signature":webhook.signature,
                "secret":SECRET,"now":now.timestamp_millis(),
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let observations: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(observations["verifies"], true);
    let alternate = observations["alternate"].as_str().unwrap();
    let signature = observations["alternateSignature"].as_str().unwrap();
    let event = capture
        .receive_webhook(alternate.as_bytes(), signature)
        .unwrap()
        .unwrap();
    let normalized = serde_json::to_value(event).unwrap();
    assert_eq!(normalized, observations["result"]);
    assert_eq!(normalized["type"], "renewed");
    assert_eq!(
        normalized["subscription"]["priceId"],
        "rust-capture-monthly"
    );
    let deliveries = capture.webhook_deliveries().unwrap();
    assert_eq!(
        deliveries[0].event_id.as_deref(),
        Some("rust-capture-node-fixture")
    );
    assert!(deliveries[0].result.is_some());
}

#[test]
fn capture_refuses_unsigned_old_changed_and_nondocument_deliveries() {
    let (capture, now) = fixture();
    let make = |signed_at| {
        capture
            .build_webhook(
                "checkout.session.completed",
                WebhookSource::Object(Map::new()),
                signed_at,
            )
            .unwrap()
    };
    let good = make(None);
    let old = make(Some(now - TimeDelta::seconds(301)));
    assert!(
        capture
            .receive_webhook(&old.raw_body, &old.signature)
            .unwrap()
            .is_none()
    );
    assert!(
        capture
            .receive_webhook(&good.raw_body, "")
            .unwrap()
            .is_none()
    );
    let mut changed = good.raw_body.clone();
    changed.push(b' ');
    assert!(
        capture
            .receive_webhook(&changed, &good.signature)
            .unwrap()
            .is_none()
    );
    let broken = b"rust-invalid-json";
    let signature = sign_stripe_signature(SECRET.as_bytes(), broken, now.timestamp()).unwrap();
    assert!(
        capture
            .receive_webhook(broken, &signature)
            .unwrap()
            .is_none()
    );
    assert!(
        capture
            .webhook_deliveries()
            .unwrap()
            .iter()
            .all(|delivery| delivery.result.is_none() && delivery.event_id.is_none())
    );
    let valid = capture
        .receive_webhook(&good.raw_body, &good.signature)
        .unwrap()
        .unwrap();
    assert_eq!(valid.kind, "checkout.session.completed");
    assert!(valid.subscription.is_none());

    let no_key = Capture::new(Config::new(
        AppOrigin::new("http://127.0.0.1:3000").unwrap(),
    ));
    assert_eq!(
        no_key.receive_webhook(&good.raw_body, &good.signature),
        Err(PaymentError::InvalidSignature)
    );
}

#[test]
fn capture_webhook_helpers_stripe_status_override_secret_and_notification_verification() {
    assert_eq!(CAPTURE_SIGNATURE_HEADER, "stripe-signature");
    assert_eq!(DEFAULT_WEBHOOK_TOLERANCE_SECONDS, 300);
    assert_eq!(map_event_type("customer.subscription.created"), "created");
    assert_eq!(map_event_type("customer.subscription.resumed"), "renewed");
    assert_eq!(map_event_type("customer.subscription.deleted"), "canceled");
    assert_eq!(map_event_type("customer.subscription.paused"), "paused");
    assert_eq!(
        map_event_type("customer.subscription.pending_update_expired"),
        "expired"
    );
    assert_eq!(
        map_event_type("customer.subscription.trial_will_end"),
        "trial_ending"
    );
    assert_eq!(map_event_type("invoice.paid"), "invoice.paid");

    assert_eq!(
        normalize_status(Some("incomplete")),
        SubscriptionStatus::Pending
    );
    assert_eq!(
        normalize_status(Some("incomplete_expired")),
        SubscriptionStatus::Expired
    );
    assert_eq!(
        normalize_status(Some("unpaid")),
        SubscriptionStatus::PastDue
    );
    assert_eq!(normalize_status(None), SubscriptionStatus::Unknown);

    let (capture, _) = fixture();
    capture
        .change(
            Uuid::new_v4(),
            "rust-capture-monthly",
            NonZeroU32::new(2).unwrap(),
        )
        .unwrap();
    let sub = capture.subscriptions().unwrap().remove(0);
    let built = capture
        .build_webhook(
            "customer.subscription.created",
            WebhookSource::Subscription(&sub.id),
            None,
        )
        .unwrap();
    let doc: Value = serde_json::from_slice(&built.raw_body).unwrap();
    let obj = &doc["data"]["object"];
    assert_eq!(obj["status"], "active");
    assert_eq!(obj["start_date"], sub.created_at.timestamp());
    assert_eq!(obj["items"]["data"][0]["id"], sub.item_id);
    assert_eq!(
        obj["items"]["data"][0]["price"]["recurring"]["interval"],
        "month"
    );
    assert_eq!(capture.webhook_events().unwrap().len(), 1);

    let parsed = parse_webhook_event(&built.raw_body).unwrap();
    assert_eq!(parsed.kind, "created");
    assert_eq!(
        parsed.subscription.as_ref().unwrap().price_id.as_deref(),
        Some("rust-capture-monthly")
    );

    let notification = capture
        .verify_notification_with_signature(&built.signature, &built.raw_body)
        .unwrap()
        .unwrap();
    assert_eq!(notification.event_type, "created");
    assert_eq!(notification.transaction_id, sub.id);
    assert!(matches!(
        notification.entitlement,
        NotificationEntitlement::Renew {
            auto_renews: Some(true),
            ..
        }
    ));

    // Secret override signs independently and fails verification under the default secret.
    let override_signed = capture
        .build_webhook_with_secret(
            "customer.subscription.deleted",
            WebhookSource::Subscription(&sub.id),
            None,
            Some(b"alternate-signing-key"),
        )
        .unwrap();
    assert!(
        capture
            .receive_webhook(&override_signed.raw_body, &override_signed.signature)
            .unwrap()
            .is_none()
    );
    assert!(
        !capture
            .webhook_deliveries()
            .unwrap()
            .last()
            .unwrap()
            .verified
    );
}

#[tokio::test]
async fn capture_payment_provider_verifies_signed_webhook_notifications_and_customer_cards() {
    let (capture, now) = fixture();
    assert_eq!(
        capture.notification_authentication(),
        NotificationAuthentication::SignedWebhook
    );

    let user = Uuid::new_v4();
    capture
        .change(user, "rust-capture-monthly", NonZeroU32::MIN)
        .unwrap();
    let sub = capture.subscriptions().unwrap().remove(0);

    let signed_headers = |header_name: &str, signature: &str| -> HeaderMap {
        [(header_name.parse().unwrap(), signature.parse().unwrap())]
            .into_iter()
            .collect()
    };

    // Active subscription creation via PaymentProvider::verify_notification -> Renew (including Title-Case header).
    let created = capture
        .build_webhook(
            "customer.subscription.created",
            WebhookSource::Subscription(&sub.id),
            None,
        )
        .unwrap();
    let created_note = capture
        .verify_notification(
            &signed_headers("Stripe-Signature", &created.signature),
            &created.raw_body,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(created_note.event_type, "created");
    assert_eq!(created_note.transaction_id, sub.id);
    assert_eq!(
        created_note.customer_id.as_deref(),
        Some(sub.customer_id.as_str())
    );
    assert!(matches!(
        created_note.entitlement,
        NotificationEntitlement::Renew {
            price_id: Some(ref price),
            auto_renews: Some(true),
            ..
        } if price == "rust-capture-monthly"
    ));

    // Failed renewal (past_due) must NOT grant a Renew entitlement — maps to Observe.
    capture.fail_renewal(&sub.id).unwrap();
    let past_due = capture
        .build_webhook(
            "customer.subscription.updated",
            WebhookSource::Subscription(&sub.id),
            None,
        )
        .unwrap();
    let past_due_note = capture
        .verify_notification(
            &signed_headers(CAPTURE_SIGNATURE_HEADER, &past_due.signature),
            &past_due.raw_body,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(past_due_note.event_type, "renewed");
    assert!(matches!(
        past_due_note.entitlement,
        NotificationEntitlement::Observe
    ));

    // Recovered active renewal -> Renew; refunded deletion -> Revoke.
    capture.renew_subscription(&sub.id).unwrap();
    let renewed = capture
        .build_webhook(
            "customer.subscription.updated",
            WebhookSource::Subscription(&sub.id),
            None,
        )
        .unwrap();
    let renewed_note = capture
        .verify_notification(
            &signed_headers(CAPTURE_SIGNATURE_HEADER, &renewed.signature),
            &renewed.raw_body,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        renewed_note.entitlement,
        NotificationEntitlement::Renew {
            auto_renews: Some(true),
            ..
        }
    ));

    capture.refund(&sub.id, None, None, true).unwrap();
    let deleted = capture
        .build_webhook(
            "customer.subscription.deleted",
            WebhookSource::Subscription(&sub.id),
            None,
        )
        .unwrap();
    let deleted_note = capture
        .verify_notification(
            &signed_headers(CAPTURE_SIGNATURE_HEADER, &deleted.signature),
            &deleted.raw_body,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(deleted_note.event_type, "canceled");
    assert!(matches!(
        deleted_note.entitlement,
        NotificationEntitlement::Revoke
    ));

    // Non-subscription events verify cleanly and return Ok(None).
    let checkout_evt = capture
        .build_webhook(
            "checkout.session.completed",
            WebhookSource::Object(Map::new()),
            None,
        )
        .unwrap();
    assert!(
        capture
            .verify_notification(
                &signed_headers(CAPTURE_SIGNATURE_HEADER, &checkout_evt.signature),
                &checkout_evt.raw_body,
            )
            .await
            .unwrap()
            .is_none()
    );

    // Missing header, tampered body, expired signature, invalid JSON, and unconfigured secret fail closed.
    assert_eq!(
        capture
            .verify_notification(&HeaderMap::new(), &created.raw_body)
            .await,
        Err(PaymentError::InvalidSignature)
    );
    let mut tampered = created.raw_body.clone();
    tampered.push(b' ');
    assert_eq!(
        capture
            .verify_notification(
                &signed_headers(CAPTURE_SIGNATURE_HEADER, &created.signature),
                &tampered,
            )
            .await,
        Err(PaymentError::InvalidSignature)
    );
    let stale = capture
        .build_webhook(
            "customer.subscription.updated",
            WebhookSource::Subscription(&sub.id),
            Some(now - TimeDelta::seconds(301)),
        )
        .unwrap();
    assert_eq!(
        capture
            .verify_notification(
                &signed_headers(CAPTURE_SIGNATURE_HEADER, &stale.signature),
                &stale.raw_body,
            )
            .await,
        Err(PaymentError::ExpiredSignature)
    );
    let broken = b"not-json";
    let broken_sig = sign_stripe_signature(SECRET.as_bytes(), broken, now.timestamp()).unwrap();
    assert_eq!(
        capture
            .verify_notification(
                &signed_headers(CAPTURE_SIGNATURE_HEADER, &broken_sig),
                broken,
            )
            .await,
        Err(PaymentError::InvalidEvent)
    );
    let unconfigured = Capture::new(Config::new(
        AppOrigin::new("http://127.0.0.1:3000").unwrap(),
    ));
    assert_eq!(
        unconfigured
            .verify_notification(
                &signed_headers(CAPTURE_SIGNATURE_HEADER, &created.signature),
                &created.raw_body,
            )
            .await,
        Err(PaymentError::InvalidSignature)
    );

    let deliveries = capture.webhook_deliveries().unwrap();
    assert_eq!(deliveries.iter().filter(|entry| entry.verified).count(), 5);
    assert_eq!(deliveries.iter().filter(|entry| !entry.verified).count(), 4);

    // PaymentProvider::payment_method populates customer_id while attached and clears it on detach.
    let setup = capture
        .setup_intent(SetupIntentParams {
            customer_id: Some(sub.customer_id.clone()),
            ..SetupIntentParams::default()
        })
        .await
        .unwrap();
    let card = capture
        .confirm_setup_intent(&setup.id, Card::default())
        .unwrap();
    assert_eq!(card.customer_id.as_deref(), Some(sub.customer_id.as_str()));
    let fetched = capture.payment_method(&card.id).await.unwrap().unwrap();
    assert_eq!(
        fetched.customer_id.as_deref(),
        Some(sub.customer_id.as_str())
    );
    assert!(capture.detach_payment_method(&card.id).await.unwrap());
    let detached = capture.payment_method(&card.id).await.unwrap().unwrap();
    assert_eq!(detached.customer_id, None);
    assert_eq!(detached.last4, "4242");
    assert_eq!(detached.brand, "visa");
}
