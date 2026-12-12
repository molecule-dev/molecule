use std::{
    collections::BTreeMap,
    process::Command,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use molecule_api::{
    activity::{ActivityEvent, ActivityFuture, ActivitySink, ActivityUnavailable},
    push::{
        Notification, NotificationOptions, PushError, PushProvider, SendOptions, SendResult,
        Subscription, SubscriptionKeys, Urgency, VapidConfig, VapidKeys,
    },
};
use molecule_api_activity_capture::PushCapture;
use serde_json::{Value, json};

#[derive(Default)]
struct Delivery {
    configured: Mutex<Vec<Option<String>>>,
    calls: Mutex<Vec<Value>>,
}

#[async_trait]
impl PushProvider for Delivery {
    fn configure(&self, config: Option<VapidConfig>) -> Result<(), PushError> {
        self.configured
            .lock()
            .unwrap()
            .push(config.map(|c| c.email));
        Ok(())
    }

    fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError> {
        Ok(VapidKeys {
            public_key: "rust-vapid-public".to_owned(),
            private_key: "rust-vapid-placeholder".to_owned(),
        })
    }

    fn public_key(&self) -> Option<String> {
        Some("rust-vapid-public".to_owned())
    }

    async fn fetch_public_key(&self) -> Result<Option<String>, PushError> {
        Ok(Some("rust-hosted-public-key".to_owned()))
    }

    async fn send(
        &self,
        subscription: &Subscription,
        payload: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError> {
        self.calls.lock().unwrap().push(json!({
            "endpoint": subscription.endpoint, "payload": payload, "options": options,
        }));
        if subscription.endpoint.ends_with("/rust-gone") {
            return Err(PushError::Rejected(410));
        }
        Ok(SendResult {
            status_code: 201,
            headers: BTreeMap::from([("location".to_owned(), "rust-capability-url".to_owned())]),
            body: "rust-response-fixture".to_owned(),
        })
    }
}

#[derive(Default)]
struct UnavailableSink(Mutex<Vec<ActivityEvent>>);

impl ActivitySink for UnavailableSink {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_> {
        self.0.lock().unwrap().push(event);
        Box::pin(async { Err(ActivityUnavailable) })
    }
}

#[tokio::test]
#[ignore = "requires the pinned published push capture and activity providers"]
async fn push_capture_matches_published_dispatch_with_redacted_events() {
    let sink = Arc::new(UnavailableSink::default());
    let delivery = Arc::new(Delivery::default());
    let capture = PushCapture::new(sink.clone(), Some(delivery.clone()));
    capture
        .configure(Some(VapidConfig {
            email: "rust-config@example.test".to_owned(),
            public_key: "rust-vapid-public".to_owned(),
            private_key: "rust-vapid-placeholder".to_owned(),
        }))
        .unwrap();
    capture.configure(None).unwrap();
    let keys = capture.generate_vapid_keys().unwrap();
    assert!(keys.private_key == "rust-vapid-placeholder");
    let payload = Notification {
        title: "rust-message-fixture".to_owned(),
        options: Some(NotificationOptions {
            body: Some("rust-push-content".to_owned()),
            ..NotificationOptions::default()
        }),
    };
    let options = SendOptions {
        ttl: Some(0),
        urgency: Some(Urgency::High),
        topic: Some("rust-topic".to_owned()),
    };
    let subscriptions = ["rust-gone", "rust-private-endpoint"].map(|id| Subscription {
        endpoint: format!("https://push.example.test/{id}"),
        keys: SubscriptionKeys {
            p256dh: "rust-agreement-fixture".to_owned(),
            auth: "rust-auth-fixture".to_owned(),
        },
    });
    let receipts: Vec<_> = capture
        .send_many(&subscriptions, &payload, Some(&options))
        .await
        .into_iter()
        .map(|item| {
            let result = match item.outcome {
                Ok(response) => json!(response),
                Err(error) => json!({"error":error.to_string()}),
            };
            json!({"endpoint":item.subscription.endpoint,"result":result})
        })
        .collect();
    let interceptor = PushCapture::new(sink.clone(), None);
    assert!(matches!(
        interceptor.generate_vapid_keys(),
        Err(PushError::Unsupported)
    ));
    let synthetic = interceptor
        .send(&subscriptions[0], &payload, None)
        .await
        .unwrap();
    let hosted_key = capture.fetch_public_key().await.unwrap();
    let events: Vec<_> = sink
        .0
        .lock()
        .unwrap()
        .iter()
        .map(|event| {
            assert!(uuid::Uuid::parse_str(&event.id).is_ok());
            assert!(chrono::DateTime::parse_from_rfc3339(&event.timestamp).is_ok());
            json!({
                "type":event.category, "status":event.status, "recipient":event.recipient,
                "summary":event.summary, "payload":event.payload, "result":event.result,
            })
        })
        .collect();
    let native = json!({
        "configured":&*delivery.configured.lock().unwrap(), "calls":&*delivery.calls.lock().unwrap(),
        "receipts":receipts, "synthetic":synthetic, "events":events,
        "publicKey":capture.public_key(), "hostedKey":hosted_key, "generatedKey":keys.public_key,
    });
    let module = std::env::var_os("MOLECULE_TEST_PUSH_CAPTURE_JS_MODULE")
        .expect("set the published push capture module path");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").expect("node is in PATH"))
        .env("MOLECULE_TEST_PUSH_CAPTURE_JS_MODULE", module)
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/push-capture-reference.mjs"
        ))
        .output()
        .expect("the published push capture fixture starts");
    assert!(
        output.status.success(),
        "published push capture fixture failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(native, reference);
}
