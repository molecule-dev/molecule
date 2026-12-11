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
    push_notifications::{
        DevicePushPlatform, DevicePushTarget, NativePushPlatform, NativePushProvider,
        NativePushSubscription, extract_native_token, get_native_provider, has_native_provider,
        require_native_provider, resolve_device_platform, send_to_device, send_to_devices,
        set_native_provider,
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

struct StubNativePush {
    platform: NativePushPlatform,
    calls: Mutex<Vec<String>>,
}

impl StubNativePush {
    fn new(platform: NativePushPlatform) -> Self {
        Self {
            platform,
            calls: Mutex::new(Vec::new()),
        }
    }
}

#[async_trait]
impl NativePushProvider for StubNativePush {
    fn platform(&self) -> NativePushPlatform {
        self.platform
    }

    async fn send(
        &self,
        token: &str,
        _notification: &Notification,
        _options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError> {
        self.calls.lock().unwrap().push(token.to_owned());
        if token == "gone-token" {
            return Err(PushError::Rejected(410));
        }
        Ok(SendResult {
            status_code: 200,
            headers: BTreeMap::new(),
            body: format!("delivered:{}:{}", self.platform, token),
        })
    }
}

#[tokio::test]
async fn push_core_native_providers_platform_resolution_and_mixed_device_routing() {
    let registry = Registry::default();
    assert!(!has_native_provider(&registry, NativePushPlatform::Fcm));
    assert!(get_native_provider(&registry, NativePushPlatform::Fcm).is_none());
    let missing = require_native_provider(&registry, NativePushPlatform::Fcm)
        .err()
        .unwrap();
    assert!(
        missing
            .to_string()
            .contains("No native push notification provider bonded for platform 'fcm'")
    );

    // Token extraction supports raw strings, registrationId, and token keys
    assert_eq!(
        extract_native_token(&json!("  raw-token  ")).as_deref(),
        Some("raw-token")
    );
    assert_eq!(
        extract_native_token(&json!({"registrationId": "reg-1", "registrationType": "FCM"}))
            .as_deref(),
        Some("reg-1")
    );
    assert_eq!(
        extract_native_token(&json!({"token": "tok-2"})).as_deref(),
        Some("tok-2")
    );
    assert_eq!(
        extract_native_token(&json!({"registrationId": "   "})),
        None
    );
    assert_eq!(extract_native_token(&json!({})), None);

    // NativePushSubscription wire shape round-trip
    let native_sub = NativePushSubscription {
        registration_id: "fcm-reg-42".to_owned(),
        registration_type: Some("FCM".to_owned()),
    };
    let wire = serde_json::to_value(&native_sub).unwrap();
    assert_eq!(
        wire,
        json!({"registrationId": "fcm-reg-42", "registrationType": "FCM"})
    );
    assert_eq!(
        serde_json::from_value::<NativePushSubscription>(wire).unwrap(),
        native_sub
    );

    // Platform resolution: explicit overrides, Web Push shape, registrationType=FCM, fallback APN
    let web_target = DevicePushTarget {
        id: Some("dev-web".to_owned()),
        push_platform: None,
        push_subscription: json!({
            "endpoint": "https://push.example.test/sub-1",
            "keys": {"p256dh": "k1", "auth": "a1"}
        }),
    };
    let fcm_target = DevicePushTarget {
        id: Some("dev-fcm".to_owned()),
        push_platform: None,
        push_subscription: json!({"registrationId": "fcm-tok-1", "registrationType": "FCM"}),
    };
    let apn_inferred_target = DevicePushTarget {
        id: Some("dev-apn".to_owned()),
        push_platform: None,
        push_subscription: json!({"registrationId": "apn-tok-1"}),
    };
    let fcm_gone_target = DevicePushTarget {
        id: Some("dev-gone".to_owned()),
        push_platform: Some("FCM".to_owned()),
        push_subscription: json!({"token": "gone-token"}),
    };
    assert_eq!(
        resolve_device_platform(&web_target),
        DevicePushPlatform::Web
    );
    assert_eq!(
        resolve_device_platform(&fcm_target),
        DevicePushPlatform::Fcm
    );
    assert_eq!(
        resolve_device_platform(&apn_inferred_target),
        DevicePushPlatform::Apn
    );
    assert_eq!(
        resolve_device_platform(&fcm_gone_target),
        DevicePushPlatform::Fcm
    );

    // Bond web + fcm + apn providers and verify both single and batch routing
    let web = Arc::new(Fixture::default());
    let fcm = Arc::new(StubNativePush::new(NativePushPlatform::Fcm));
    let apn = Arc::new(StubNativePush::new(NativePushPlatform::Apn));
    PushClient::new(&registry)
        .set_provider(web.clone())
        .unwrap();
    set_native_provider(&registry, NativePushPlatform::Fcm, fcm.clone()).unwrap();
    set_native_provider(&registry, NativePushPlatform::Apn, apn.clone()).unwrap();
    assert!(has_native_provider(&registry, NativePushPlatform::Fcm));
    assert!(has_native_provider(&registry, NativePushPlatform::Apn));

    let notification = Notification {
        title: "Hello".to_owned(),
        options: None,
    };
    let single = send_to_device(&registry, &fcm_target, &notification, None)
        .await
        .unwrap();
    assert_eq!(single.body, "delivered:fcm:fcm-tok-1");

    let results = send_to_devices(
        &registry,
        &[web_target, fcm_target, apn_inferred_target, fcm_gone_target],
        &notification,
        None,
    )
    .await;
    assert_eq!(results.len(), 4);
    assert_eq!(results[0].platform, DevicePushPlatform::Web);
    assert_eq!(results[0].result().unwrap().status_code, 201);
    assert_eq!(results[1].platform, DevicePushPlatform::Fcm);
    assert_eq!(results[1].result().unwrap().body, "delivered:fcm:fcm-tok-1");
    assert_eq!(results[2].platform, DevicePushPlatform::Apn);
    assert_eq!(results[2].result().unwrap().body, "delivered:apn:apn-tok-1");
    assert_eq!(results[3].platform, DevicePushPlatform::Fcm);
    assert!(results[3].subscription_gone());
    assert_eq!(results[3].error().unwrap().status_code(), Some(410));
}
