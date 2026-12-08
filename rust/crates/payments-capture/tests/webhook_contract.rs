use std::{
    io::Write,
    num::NonZeroU32,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
};

use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::{
    payments::{AppOrigin, PaymentError, sign_stripe_signature},
    secrets::SecretValue,
};
use molecule_api_payments_capture::{Capture, Config, WebhookSource};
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
