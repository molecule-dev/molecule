use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::Utc;
use http::HeaderMap;
use molecule_api::activity::{
    self, ACTIVITY, ActivityEvent, ActivityFuture, ActivitySink, ActivityStatus, ActivityType,
    ActivityUnavailable,
};
use molecule_api::bond::{Configure, Registry};
use molecule_api::channel::{
    Attachment, ChannelClient, ChannelError, ChannelProvider, Content, Features, InboundMessage,
    OutboundMessage, SendResult,
};
use molecule_api::logger::{Entry, LOGGER, Level, Logger};
use molecule_api::webhook::{
    Delivery, DeliveryResult, Page, Registration, RegistrationOptions, WebhookClient,
    WebhookClientError, WebhookError, WebhookProvider,
};
use molecule_api::{push, sms};
use molecule_api_activity_capture::{
    ChannelCapture, Mode, PushCapture, SmsCapture, WebhookCapture, install,
};
use serde_json::{Value, json};

#[derive(Default)]
struct BrokenSink(Mutex<Vec<ActivityEvent>>);

impl ActivitySink for BrokenSink {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_> {
        self.0.lock().unwrap().push(event);
        Box::pin(async { Err(ActivityUnavailable) })
    }
}

struct Channel;

#[async_trait]
impl ChannelProvider for Channel {
    fn name(&self) -> &str {
        "rust-channel"
    }

    async fn send(&self, recipient: &str, _: &OutboundMessage) -> Result<SendResult, ChannelError> {
        if recipient == "rust-channel-delivery-fails" {
            return Err(ChannelError::Unavailable);
        }
        Ok(SendResult {
            message_id: "rust-real-message".to_owned(),
            delivered_at: Utc::now(),
        })
    }

    fn features(&self) -> Features {
        Features {
            text: true,
            signed_webhooks: true,
            ..Features::default()
        }
    }

    fn verify_webhook_signature(&self, _: &HeaderMap, body: &[u8]) -> bool {
        body == b"rust-signed-fixture"
    }
}

#[tokio::test]
async fn channel_registry_preserves_default_named_dispatch_and_missing_messages() {
    let registry = Registry::default();
    let client = ChannelClient::new(&registry);
    let separate_registry = Registry::default();
    let separate = ChannelClient::new(&separate_registry);
    assert!(!client.has_provider(None));
    assert!(client.provider().is_none());
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["channel"]);
    assert_eq!(
        client.require_provider().err().unwrap().to_string(),
        "Channel provider not configured. Bond a channel provider first."
    );
    assert_eq!(
        client
            .require_named_provider("rust-unknown")
            .err()
            .unwrap()
            .to_string(),
        "Channel provider \"rust-unknown\" not configured. Bond it first."
    );

    let sink: Arc<dyn ActivitySink> = Arc::new(BrokenSink::default());
    let named: Arc<dyn ChannelProvider> =
        Arc::new(ChannelCapture::new(sink, Some(Arc::new(Channel))));
    client
        .set_named_provider("rust-captured", named.clone())
        .unwrap();
    client
        .set_named_provider("rust-secondary", Arc::new(Channel))
        .unwrap();
    assert!(client.has_provider(None));
    assert!(client.has_provider(Some("rust-captured")));
    assert!(client.has_provider(Some("")));
    assert!(!client.has_provider(Some("rust-missing")));
    assert!(Arc::ptr_eq(&client.require_provider().unwrap(), &named));
    assert!(Arc::ptr_eq(
        &client.provider_by_name("rust-captured").unwrap(),
        &named
    ));
    assert_eq!(
        client
            .named_providers()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["rust-captured", "rust-secondary"]
    );
    assert!(registry.validate_bonds().is_ok());
    assert!(separate.named_providers().is_empty());

    let message = OutboundMessage {
        content: Content::Text {
            text: "rust-message".to_owned(),
        },
        attachments: Vec::new(),
        thread_id: None,
    };
    let dispatch = client.require_named_provider("rust-captured").unwrap();
    assert_eq!(
        dispatch
            .send("rust-recipient", &message)
            .await
            .unwrap()
            .message_id,
        "rust-real-message"
    );
    assert!(dispatch.features().signed_webhooks);
    assert!(dispatch.verify_webhook_signature(&HeaderMap::new(), b"rust-signed-fixture"));

    let replacement: Arc<dyn ChannelProvider> = Arc::new(Channel);
    client.set_provider(replacement.clone()).unwrap();
    assert!(Arc::ptr_eq(
        &client.require_provider().unwrap(),
        &replacement
    ));
    assert!(Arc::ptr_eq(
        &client.require_named_provider("rust-captured").unwrap(),
        &named
    ));
}

#[test]
fn channel_messages_preserve_wire_fields_and_exclusive_attachment_sources() {
    let media = json!({
        "kind":"media", "thread_id":"rust-thread", "text":"rust-caption",
        "attachments":[
            {"filename":"rust-logo.png", "contentType":"image/png", "data":[1,2,3]},
            {"url":"https://example.invalid/rust-image", "caption":"Rust image"}
        ]
    });
    let parsed: OutboundMessage = serde_json::from_value(media.clone()).unwrap();
    assert_eq!(serde_json::to_value(parsed).unwrap(), media);
    assert!(
        serde_json::from_value::<Attachment>(json!({
            "url":"https://example.invalid/rust-image", "data":[1,2,3]
        }))
        .is_err()
    );

    let inbound = json!({
        "from":"rust-sender", "channel":"rust-channel", "thread_id":"rust-thread",
        "receivedAt":"2026-12-09T00:00:00.000Z", "text":"rust-inbound",
        "payload":{"id":"rust-message", "reactions":["thumbsup"]}
    });
    let parsed: InboundMessage = serde_json::from_value(inbound.clone()).unwrap();
    assert_eq!(serde_json::to_value(parsed).unwrap(), inbound);
}

#[tokio::test]
async fn channel_capture_preserves_wire_records_and_real_outcomes_when_the_sink_fails() {
    let sink = Arc::new(BrokenSink::default());
    let spy = Arc::clone(&sink) as Arc<dyn ActivitySink>;
    let captured = ChannelCapture::new(Arc::clone(&spy), None);
    let message = OutboundMessage {
        content: Content::Text {
            text: "rust-body".to_owned(),
        },
        attachments: Vec::new(),
        thread_id: Some("rust-thread".to_owned()),
    };
    let result = captured
        .send("rust-channel-recipient", &message)
        .await
        .unwrap();
    assert!(result.message_id.starts_with("captured-"));
    assert!(!captured.features().signed_webhooks);
    assert!(!captured.verify_webhook_signature(&HeaderMap::new(), b"rust-signed-fixture"));
    let inbound = captured
        .parse_inbound(json!({"id":"rust-inbound"}))
        .unwrap();
    assert_eq!(inbound.channel, "capture");
    assert_eq!(inbound.payload.unwrap()["id"], "rust-inbound");
    let tee = ChannelCapture::new(spy, Some(Arc::new(Channel)));
    assert!(tee.features().signed_webhooks);
    assert!(tee.verify_webhook_signature(&HeaderMap::new(), b"rust-signed-fixture"));
    assert_eq!(tee.name(), "rust-channel");
    assert_eq!(
        tee.send("rust-channel-send", &message)
            .await
            .unwrap()
            .message_id,
        "rust-real-message"
    );
    assert!(matches!(
        tee.send("rust-channel-delivery-fails", &message).await,
        Err(ChannelError::Unavailable)
    ));
    let entries = sink.0.lock().unwrap();
    assert_eq!(entries.len(), 3);
    assert!(matches!(entries[0].category, ActivityType::Channel));
    assert!(matches!(entries[0].status, ActivityStatus::Captured));
    assert_eq!(
        entries[0].payload,
        Some(
            json!({"to":"rust-channel-recipient", "message":{"kind":"text","text":"rust-body","thread_id":"rust-thread"}})
        )
    );
    assert!(matches!(entries[1].status, ActivityStatus::Sent));
    assert_eq!(
        entries[1].result.as_ref().unwrap()["messageId"],
        "rust-real-message"
    );
    assert!(matches!(entries[2].status, ActivityStatus::Failed));
    assert_eq!(
        entries[2].result.as_ref().unwrap()["error"],
        "channel provider unavailable"
    );
}

#[tokio::test]
async fn channel_capture_uses_the_current_application_sink_and_survives_its_absence() {
    let registry = Arc::new(Registry::default());
    let warnings = Arc::new(RecordedWarnings::default());
    registry.bond(LOGGER, warnings.clone());
    let client = ChannelClient::new(&registry);
    client
        .set_provider(Arc::new(ChannelCapture::from_registry(&registry, None)))
        .unwrap();
    let channel = client.require_provider().unwrap();
    let message = OutboundMessage {
        content: Content::Text {
            text: "rust-activity".to_owned(),
        },
        attachments: Vec::new(),
        thread_id: None,
    };
    let first = Arc::new(BrokenSink::default());
    let second = Arc::new(BrokenSink::default());
    assert!(!activity::has_sink(&registry));
    assert!(activity::get_sink(&registry).is_none());
    assert!(
        channel
            .send("rust-without-sink", &message)
            .await
            .unwrap()
            .message_id
            .starts_with("captured-")
    );
    assert!(warnings.0.lock().unwrap().is_empty());
    activity::set_sink(&registry, first.clone()).unwrap();
    assert!(activity::has_sink(&registry));
    channel.send("rust-first-sink", &message).await.unwrap();
    activity::set_sink(&registry, second.clone()).unwrap();
    channel.send("rust-second-sink", &message).await.unwrap();
    for (sink, recipient) in [(first, "rust-first-sink"), (second, "rust-second-sink")] {
        let records = sink.0.lock().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].recipient.as_deref(), Some(recipient));
        assert!(matches!(records[0].status, ActivityStatus::Captured));
    }
    assert_eq!(
        *warnings.0.lock().unwrap(),
        [
            json!({"eventType":"channel"}),
            json!({"eventType":"channel"})
        ]
    );
    let application = Arc::downgrade(&registry);
    drop(registry);
    assert!(application.upgrade().is_none());
    assert!(channel.send("rust-after-app-exit", &message).await.is_ok());
}

#[derive(Default)]
struct RecordedWarnings(Mutex<Vec<Value>>);

impl Logger for RecordedWarnings {
    fn emit(&self, entry: Entry<'_>) {
        assert_eq!(entry.level, Level::Warn);
        assert_eq!(entry.message, "Activity sink failed to record event");
        self.0
            .lock()
            .unwrap()
            .push(Value::Object(entry.fields.clone()));
    }
}

#[tokio::test]
async fn sms_and_webhook_capture_resolve_the_current_application_sink() {
    use sms::SmsProvider as _;

    let registry = Arc::new(Registry::default());
    let warnings = Arc::new(RecordedWarnings::default());
    registry.bond(LOGGER, warnings.clone());
    let sms = SmsCapture::from_registry(&registry, None);
    let webhook = WebhookCapture::from_registry(&registry, None);
    let unrecorded = sms
        .send("rust-sms-unbonded", "rust-message", None)
        .await
        .unwrap();
    assert!(unrecorded.id.starts_with("captured-"));
    let first = Arc::new(BrokenSink::default());
    activity::set_sink(&registry, first.clone()).unwrap();
    let sent = sms
        .send("rust-sms-bonded", "rust-sms-body", None)
        .await
        .unwrap();
    assert_eq!(sent.status, sms::Status::Sent);
    assert_eq!(
        sms.status(&sent.id).await.unwrap().status,
        sms::Status::Sent
    );
    let second = Arc::new(BrokenSink::default());
    activity::set_sink(&registry, second.clone()).unwrap();
    let deliveries = webhook
        .dispatch("rust-webhook-scoped", &json!({"fixture":"rust-captured"}))
        .await
        .unwrap();
    assert_eq!(deliveries.len(), 1);
    assert!(deliveries[0].success);
    let sms_events = first.0.lock().unwrap();
    assert_eq!(sms_events.len(), 1);
    assert_eq!(sms_events[0].recipient.as_deref(), Some("rust-sms-bonded"));
    let hook_events = second.0.lock().unwrap();
    assert_eq!(hook_events.len(), 1);
    assert_eq!(
        hook_events[0].recipient.as_deref(),
        Some("rust-webhook-scoped")
    );
    assert_eq!(
        *warnings.0.lock().unwrap(),
        [json!({"eventType":"sms"}), json!({"eventType":"webhook"})]
    );
}

struct Webhook;

#[async_trait]
impl WebhookProvider for Webhook {
    async fn register(
        &self,
        url: &str,
        events: Vec<String>,
        options: RegistrationOptions,
    ) -> Result<Registration, WebhookError> {
        Ok(Registration {
            id: "rust-real-webhook".to_owned(),
            url: url.to_owned(),
            events,
            secret: options.secret.unwrap_or_default(),
            active: true,
            created_at: Utc::now(),
        })
    }

    async fn unregister(&self, registration: &str) -> Result<(), WebhookError> {
        if registration == "rust-real-webhook" {
            Ok(())
        } else {
            Err(WebhookError::InvalidInput)
        }
    }

    async fn dispatch(&self, event: &str, _: &Value) -> Result<Vec<DeliveryResult>, WebhookError> {
        if event == "rust-webhook-fails" {
            return Err(WebhookError::Unavailable);
        }
        Ok(vec![self.retry("rust-delivered").await?])
    }

    async fn list(&self) -> Result<Vec<Registration>, WebhookError> {
        Ok(Vec::new())
    }

    async fn delivery_log(&self, _: &str, page: Page) -> Result<Vec<Delivery>, WebhookError> {
        assert_eq!(page.limit, Some(2));
        Ok(Vec::new())
    }

    async fn retry(&self, delivery_id: &str) -> Result<DeliveryResult, WebhookError> {
        Ok(DeliveryResult {
            webhook_id: "rust-real-webhook".to_owned(),
            delivery_id: delivery_id.to_owned(),
            status: 201,
            success: true,
            duration: 7,
        })
    }
}

#[tokio::test]
async fn webhook_capture_preserves_dispatch_and_passes_through_management() {
    let sink = Arc::new(BrokenSink::default());
    let spy = Arc::clone(&sink) as Arc<dyn ActivitySink>;
    let captured = WebhookCapture::new(Arc::clone(&spy), None);
    let registration = captured
        .register(
            "https://example.test/rust-hook",
            vec!["rust-webhook-fixture".to_owned()],
            RegistrationOptions::default(),
        )
        .await
        .unwrap();
    assert!(registration.id.starts_with("captured-"));
    assert!(registration.secret.is_empty());
    assert!(captured.list().await.unwrap().is_empty());
    assert!(
        captured
            .delivery_log(&registration.id, Page::default())
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        captured.retry("rust-retry").await.unwrap().delivery_id,
        "rust-retry"
    );
    let synthetic = captured
        .dispatch("rust-webhook-fixture", &json!({"id":"rust-captured"}))
        .await
        .unwrap();
    assert_eq!(synthetic.len(), 1);
    assert!(synthetic[0].success);

    let registry = Registry::default();
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    let tee = WebhookClient::new(&registry);
    assert!(!tee.has_provider());
    assert_eq!(
        tee.list().await.err().unwrap().to_string(),
        "Webhook provider not configured. Bond one first using bond('webhook', provider)."
    );
    let provider = Arc::new(WebhookCapture::new(spy, Some(Arc::new(Webhook))));
    tee.set_provider(provider.clone()).unwrap();
    assert!(tee.set_provider(provider).is_err());
    assert!(tee.has_provider());
    assert!(registry.validate_bonds().is_ok());
    assert!(!WebhookClient::new(&Registry::default()).has_provider());
    let registration = tee
        .register(
            "https://example.test/rust-hook",
            vec!["rust-event-type".to_owned()],
            RegistrationOptions::default(),
        )
        .await
        .unwrap();
    assert!(tee.list().await.unwrap().is_empty());
    assert_eq!(registration.id, "rust-real-webhook");
    let page = Page {
        limit: Some(2),
        offset: None,
    };
    assert_eq!(serde_json::to_value(page).unwrap(), json!({"limit":2}));
    tee.get_delivery_log(&registration.id, page).await.unwrap();
    assert_eq!(tee.retry("rust-retry").await.unwrap().status, 201);
    let real = tee
        .dispatch("rust-webhook-success", &Value::Null)
        .await
        .unwrap();
    assert_eq!(real[0].delivery_id, "rust-delivered");
    assert!(matches!(
        tee.dispatch("rust-webhook-fails", &Value::Null).await,
        Err(WebhookClientError::Provider(WebhookError::Unavailable))
    ));
    tee.unregister(&registration.id).await.unwrap();
    let entries = sink.0.lock().unwrap();
    assert_eq!(entries.len(), 3);
    assert!(matches!(entries[0].category, ActivityType::Webhook));
    assert!(matches!(entries[0].status, ActivityStatus::Captured));
    assert_eq!(
        entries[0].payload,
        Some(json!({"event":"rust-webhook-fixture","payload":{"id":"rust-captured"}}))
    );
    assert!(matches!(entries[1].status, ActivityStatus::Sent));
    assert_eq!(entries[1].result.as_ref().unwrap()[0]["duration"], 7);
    assert!(matches!(entries[2].status, ActivityStatus::Failed));
}

struct Sms;

#[async_trait]
impl sms::SmsProvider for Sms {
    async fn send(
        &self,
        to: &str,
        body: &str,
        _: Option<&sms::SendOptions>,
    ) -> Result<sms::SendResult, sms::SmsError> {
        if body == "rust-rejected" {
            return Err(sms::SmsError::Unavailable);
        }
        Ok(sms::SendResult {
            id: "rust-provider-message".to_owned(),
            status: if body == "rust-failed" {
                sms::Status::Failed
            } else {
                sms::Status::Queued
            },
            to: to.to_owned(),
        })
    }

    async fn status(&self, id: &str) -> Result<sms::DeliveryStatus, sms::SmsError> {
        Ok(sms::DeliveryStatus {
            id: id.to_owned(),
            status: sms::Status::Delivered,
            delivered_at: Some(Utc::now()),
            error: None,
        })
    }
}

#[tokio::test]
async fn sms_capture_counts_batch_failures_without_aborting_delivery() {
    use sms::SmsProvider as _;

    let sink = Arc::new(BrokenSink::default());
    let spy = Arc::clone(&sink) as Arc<dyn ActivitySink>;
    let capture = SmsCapture::new(Arc::clone(&spy), Some(Arc::new(Sms)));
    let messages = ["rust-failed", "rust-rejected", "rust-sent"].map(|message| sms::Message {
        to: "rust-sms-fixture".to_owned(),
        message: message.to_owned(),
        options: None,
    });
    let results = capture.send_bulk(&messages).await.unwrap();
    assert_eq!(
        (results.total, results.successful, results.failed),
        (3, 1, 2)
    );
    assert_eq!(results.results[0].status, sms::Status::Failed);
    assert_eq!(results.results[1].id, "");
    assert_eq!(results.results[2].status, sms::Status::Queued);
    assert_eq!(
        capture.status("rust-message").await.unwrap().status,
        sms::Status::Delivered
    );
    let interceptor = SmsCapture::new(spy, None);
    assert!(
        interceptor
            .send("rust-to", "rust-intercept", None)
            .await
            .unwrap()
            .id
            .starts_with("captured-")
    );
    let entries = sink.0.lock().unwrap();
    assert!(
        entries[0..2]
            .iter()
            .all(|event| matches!(event.status, ActivityStatus::Failed))
    );
    assert!(matches!(entries[2].status, ActivityStatus::Sent));
    assert!(matches!(entries[3].status, ActivityStatus::Captured));
}

struct Push;

#[async_trait]
impl push::PushProvider for Push {
    fn configure(&self, _: Option<push::VapidConfig>) -> Result<(), push::PushError> {
        Ok(())
    }

    fn generate_vapid_keys(&self) -> Result<push::VapidKeys, push::PushError> {
        Ok(push::VapidKeys {
            public_key: "rust-public-key".to_owned(),
            private_key: "rust-fixture-private".to_owned(),
        })
    }

    fn public_key(&self) -> Option<String> {
        None
    }

    async fn fetch_public_key(&self) -> Result<Option<String>, push::PushError> {
        Ok(Some("rust-hosted-public-key".to_owned()))
    }

    async fn send(
        &self,
        subscription: &push::Subscription,
        _: &push::Notification,
        _: Option<&push::SendOptions>,
    ) -> Result<push::SendResult, push::PushError> {
        let gone = subscription.endpoint.contains("rust-gone");
        Ok(push::SendResult {
            status_code: if gone { 410 } else { 201 },
            headers: BTreeMap::from([("location".to_owned(), "rust-capability-url".to_owned())]),
            body: "rust-response-fixture".to_owned(),
        })
    }
}

#[tokio::test]
#[ignore = "requires the configured VAPID public key and makes no outbound requests"]
async fn configured_public_vapid_key_is_available_in_capture_mode() {
    use push::PushProvider as _;

    let expected = std::env::var("VAPID_PUBLIC_KEY").expect("configured VAPID public key");
    assert!(!expected.is_empty(), "configured public key is empty");
    let sink = Arc::new(BrokenSink::default());
    let capture = PushCapture::new(sink.clone(), None);
    let resolved = capture.fetch_public_key().await.unwrap();
    assert!(
        resolved.as_deref() == Some(expected.as_str()),
        "capture mode did not expose the configured VAPID public key"
    );
    assert!(sink.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn push_capture_preserves_failures_and_excludes_subscription_secrets() {
    use push::PushProvider as _;

    let sink = Arc::new(BrokenSink::default());
    let spy = Arc::clone(&sink) as Arc<dyn ActivitySink>;
    let capture = PushCapture::new(Arc::clone(&spy), Some(Arc::new(Push)));
    assert_eq!(
        capture.fetch_public_key().await.unwrap().as_deref(),
        Some("rust-hosted-public-key")
    );
    let notification = push::Notification {
        title: "rust-message-fixture".to_owned(),
        options: None,
    };
    let options = push::SendOptions {
        ttl: Some(0),
        urgency: Some(push::Urgency::High),
        topic: Some("rust-topic".to_owned()),
    };
    let subscriptions = ["rust-gone", "rust-private-endpoint"].map(|path| push::Subscription {
        endpoint: format!("https://push.example.test/{path}"),
        keys: push::SubscriptionKeys {
            p256dh: "rust-agreement-fixture".to_owned(),
            auth: "rust-auth-fixture".to_owned(),
        },
    });
    let results = capture
        .send_many(&subscriptions, &notification, Some(&options))
        .await;
    assert!(matches!(results[0].outcome, Err(error) if error.subscription_gone()));
    assert_eq!(results[1].outcome.as_ref().unwrap().status_code, 201);
    let interceptor = PushCapture::new(spy, None);
    assert!(matches!(
        interceptor.generate_vapid_keys(),
        Err(push::PushError::Unsupported)
    ));
    assert_eq!(
        interceptor
            .send(&subscriptions[0], &notification, None)
            .await
            .unwrap()
            .status_code,
        201
    );
    let entries = sink.0.lock().unwrap();
    assert!(matches!(entries[0].status, ActivityStatus::Failed));
    assert_eq!(
        entries[1].result.as_ref().unwrap(),
        &json!({"statusCode":201})
    );
    let payload = entries[1].payload.as_ref().unwrap();
    assert_eq!(
        payload["subscription"],
        json!({"endpoint":"https://push.example.test"})
    );
    assert_eq!(
        payload["options"],
        json!({"ttl":0,"urgency":"high","topic":"rust-topic"})
    );
    assert!(
        entries[2]
            .payload
            .as_ref()
            .unwrap()
            .get("options")
            .is_none()
    );
}

#[tokio::test]
async fn setup_intercepts_existing_named_bonds_with_one_concurrent_installation() {
    use molecule_api::channel::CHANNEL;

    let registry = Arc::new(Registry::default());
    registry.bond_named(CHANNEL, "rust-channel", Arc::new(Channel));
    let initial = Arc::new(BrokenSink::default());
    let installations = std::thread::scope(|scope| {
        let handles = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    install(
                        &registry,
                        Arc::clone(&initial) as Arc<dyn ActivitySink>,
                        Mode::Intercept,
                    )
                })
            })
            .collect::<Vec<_>>();
        handles
            .into_iter()
            .map(|handle| usize::from(handle.join().unwrap()))
            .sum::<usize>()
    });
    assert_eq!(installations, 1);
    assert!(registry.get(sms::SMS).is_none());
    let channel = registry.require_named(CHANNEL, "rust-channel").unwrap();
    let message = OutboundMessage {
        content: Content::Text {
            text: "rust-body".to_owned(),
        },
        attachments: Vec::new(),
        thread_id: None,
    };
    assert!(
        channel
            .send("rust-channel-setup", &message)
            .await
            .unwrap()
            .message_id
            .starts_with("captured-")
    );
    assert_eq!(initial.0.lock().unwrap().len(), 1);

    let replacement = Arc::new(BrokenSink::default());
    registry.bond(ACTIVITY, Arc::clone(&replacement) as Arc<dyn ActivitySink>);
    assert!(
        channel
            .send("rust-channel-replacement", &message)
            .await
            .unwrap()
            .message_id
            .starts_with("captured-")
    );
    assert_eq!(replacement.0.lock().unwrap().len(), 1);
    let weak = Arc::downgrade(&registry);
    drop(registry);
    assert!(weak.upgrade().is_none());
}
