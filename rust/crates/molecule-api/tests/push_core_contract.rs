use std::{
    collections::BTreeMap,
    error::Error as _,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, MissingBond, Registry},
    push::{
        Notification, PushClient, PushClientError, PushError, PushProvider, SendOptions,
        SendResult, Subscription, VapidConfig, VapidKeys,
    },
};
use serde_json::{Value, json};

#[derive(Default)]
struct Fixture {
    public_key: Mutex<Option<String>>,
    calls: Mutex<Vec<Value>>,
}

#[async_trait]
impl PushProvider for Fixture {
    fn configure(&self, config: Option<VapidConfig>) -> Result<(), PushError> {
        *self.public_key.lock().unwrap() = config.map(|config| config.public_key);
        Ok(())
    }

    fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError> {
        Ok(VapidKeys {
            public_key: "rust-public".into(),
            private_key: "rust-private-fixture".into(),
        })
    }

    fn public_key(&self) -> Option<String> {
        self.public_key.lock().unwrap().clone()
    }

    async fn send(
        &self,
        subscription: &Subscription,
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError> {
        self.calls
            .lock()
            .unwrap()
            .push(json!([subscription.endpoint, notification, options]));
        if subscription.endpoint.ends_with("/rust-gone") {
            return Err(PushError::Rejected(410));
        }
        Ok(SendResult {
            status_code: 201,
            headers: BTreeMap::from([("location".into(), "/rust-message".into())]),
            body: String::new(),
        })
    }
}

#[tokio::test]
async fn push_core_keeps_provider_optional_and_delegates_delivery_and_vapid_operations() {
    let registry = Registry::default();
    let client = PushClient::new(&registry);
    assert!(registry.validate_bonds().is_ok());
    assert!(!client.has_provider());
    assert!(client.provider().is_none());
    let absent = client.fetch_public_key().await.unwrap_err();
    assert_eq!(
        absent.to_string(),
        "No push notification provider bonded. Call setProvider() with a PushNotificationProvider implementation (e.g. @molecule/api-push-notifications-web-push)."
    );
    assert_eq!(
        absent
            .source()
            .unwrap()
            .downcast_ref::<MissingBond>()
            .unwrap()
            .category,
        "push-notifications"
    );

    let fixture = Arc::new(Fixture::default());
    client.set_provider(fixture.clone()).unwrap();
    assert!(client.has_provider());
    assert!(client.public_key().unwrap().is_none());
    let keys = client.generate_vapid_keys().unwrap();
    assert_eq!(keys.public_key, "rust-public");
    client
        .configure(Some(VapidConfig {
            email: "rust-fixture@example.invalid".into(),
            public_key: keys.public_key,
            private_key: keys.private_key,
        }))
        .unwrap();
    assert_eq!(client.public_key().unwrap().as_deref(), Some("rust-public"));
    assert_eq!(
        client.fetch_public_key().await.unwrap().as_deref(),
        Some("rust-public")
    );
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert_eq!(
        client
            .set_provider(Arc::new(Fixture::default()))
            .unwrap_err()
            .category,
        "push-notifications"
    );
    let wired: Arc<dyn PushProvider> = fixture.clone();
    assert!(Arc::ptr_eq(&client.require_provider().unwrap(), &wired));

    let subscriptions: Vec<Subscription> = serde_json::from_value(json!([
        {"endpoint":"https://example.invalid/rust-current","keys":{"p256dh":"rust-public-fixture","auth":"rust-auth-fixture"}},
        {"endpoint":"https://example.invalid/rust-gone","keys":{"p256dh":"rust-old-fixture","auth":"rust-old-auth-fixture"}}
    ])).unwrap();
    let notification_json = json!({"title":"Rust fixture","options":{"body":"Check your settings","requireInteraction":true}});
    let options_json = json!({"ttl":0,"urgency":"very-low","topic":"rust-test"});
    let notification = serde_json::from_value(notification_json.clone()).unwrap();
    let options = serde_json::from_value(options_json.clone()).unwrap();
    let sent = client
        .send(&subscriptions[0], &notification, Some(&options))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(sent).unwrap(),
        json!({"statusCode":201,"headers":{"location":"/rust-message"},"body":""})
    );
    let batch = client
        .send_many(&subscriptions, &notification, Some(&options))
        .await
        .unwrap();
    assert_eq!(batch.len(), 2);
    assert!(std::ptr::eq(batch[0].subscription, &subscriptions[0]));
    assert!(std::ptr::eq(batch[1].subscription, &subscriptions[1]));
    assert_eq!(batch[0].outcome.as_ref().unwrap().status_code, 201);
    assert!(
        batch[1]
            .outcome
            .as_ref()
            .is_err_and(|error| error.subscription_gone())
    );
    assert!(matches!(
        client.send(&subscriptions[1], &notification, None).await,
        Err(PushClientError::Provider(PushError::Rejected(410)))
    ));
    assert_eq!(
        *fixture.calls.lock().unwrap(),
        [
            json!([subscriptions[0].endpoint, notification_json, options_json]),
            json!([subscriptions[0].endpoint, notification_json, options_json]),
            json!([subscriptions[1].endpoint, notification_json, options_json]),
            json!([subscriptions[1].endpoint, notification_json, null]),
        ]
    );
    client.configure(None).unwrap();
    assert!(client.fetch_public_key().await.unwrap().is_none());
}
