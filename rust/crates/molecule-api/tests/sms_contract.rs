use std::{
    error::Error as _,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, MissingBond, Registry},
    i18n::{I18N, TranslateOptions, Translator, Values},
    sms::{
        BatchResult, DeliveryStatus, Message, SMS, SendOptions, SendResult, SmsClient,
        SmsClientError, SmsError, SmsProvider, Status,
    },
};
use serde_json::{Value, json};

struct Capture {
    id: &'static str,
    calls: Mutex<Vec<Value>>,
}

#[async_trait]
impl SmsProvider for Capture {
    async fn send(
        &self,
        to: &str,
        message: &str,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, SmsError> {
        self.calls
            .lock()
            .unwrap()
            .push(json!(["send", to, message, options]));
        Ok(SendResult {
            id: self.id.to_owned(),
            status: Status::Queued,
            to: to.to_owned(),
        })
    }

    async fn status(&self, id: &str) -> Result<DeliveryStatus, SmsError> {
        self.calls.lock().unwrap().push(json!(["status", id]));
        match id {
            "rust-delivered" => Ok(DeliveryStatus {
                id: id.to_owned(),
                status: Status::Delivered,
                delivered_at: Some("2026-03-27T12:00:00Z".parse().unwrap()),
                error: None,
            }),
            "rust-failed" => Ok(DeliveryStatus {
                id: id.to_owned(),
                status: Status::Failed,
                delivered_at: None,
                error: Some("Invalid phone number".to_owned()),
            }),
            _ => Err(SmsError::UnknownMessage),
        }
    }

    async fn send_bulk(&self, messages: &[Message]) -> Result<BatchResult, SmsError> {
        self.calls.lock().unwrap().push(json!(["bulk", messages]));
        Ok(BatchResult {
            results: messages
                .iter()
                .map(|message| SendResult {
                    id: self.id.to_owned(),
                    status: Status::Sent,
                    to: message.to.clone(),
                })
                .collect(),
            total: messages.len(),
            successful: messages.len(),
            failed: 0,
        })
    }
}

#[tokio::test]
async fn sms_singleton_delegates_options_batches_and_status_with_typescript_wire_shapes() {
    let registry = Registry::default();
    let client = SmsClient::new(&registry);
    let previous = Arc::new(Capture {
        id: "rust-previous",
        calls: Mutex::default(),
    });
    client.set_provider(previous.clone()).unwrap();
    assert!(client.has_provider());
    assert!(registry.validate_bonds().is_ok());
    assert_eq!(
        client.send("+12025550110", "Hello", None).await.unwrap().id,
        "rust-previous"
    );

    let current = Arc::new(Capture {
        id: "rust-current",
        calls: Mutex::default(),
    });
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert_eq!(
        client.set_provider(current.clone()).unwrap_err().category,
        "sms"
    );
    let previous_provider: Arc<dyn SmsProvider> = previous.clone();
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &previous_provider));
    registry.configure(Configure {
        strict: Some(false),
        ..Configure::default()
    });
    client.set_provider(current.clone()).unwrap();
    let current_provider: Arc<dyn SmsProvider> = current.clone();
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &current_provider));
    let options = json!({"from":"+12025550111", "scheduledAt":"2026-04-01T00:00:00.000Z", "callbackUrl":"https://example.invalid/rust-sms"});
    let send_options = serde_json::from_value(options.clone()).unwrap();
    assert_eq!(
        serde_json::to_value(
            client
                .send("+12025550110", "Scheduled", Some(&send_options))
                .await
                .unwrap()
        )
        .unwrap(),
        json!({"id":"rust-current", "to":"+12025550110", "status":"queued"}),
    );

    let messages = json!([
        {"to":"+12025550110", "message":"First"},
        {"to":"+12025550112", "message":"Second", "options":{"from":"+12025550111"}}
    ]);
    let batch: Vec<Message> = serde_json::from_value(messages.clone()).unwrap();
    assert_eq!(
        serde_json::to_value(client.send_bulk(&batch).await.unwrap()).unwrap(),
        json!({"results":[
            {"id":"rust-current", "to":"+12025550110", "status":"sent"},
            {"id":"rust-current", "to":"+12025550112", "status":"sent"}
        ], "total":2, "successful":2, "failed":0}),
    );
    assert_eq!(
        serde_json::to_value(client.get_status("rust-delivered").await.unwrap()).unwrap(),
        json!({"id":"rust-delivered", "status":"delivered", "deliveredAt":"2026-03-27T12:00:00.000Z"})
    );
    assert_eq!(
        serde_json::to_value(client.get_status("rust-failed").await.unwrap()).unwrap(),
        json!({"id":"rust-failed", "status":"failed", "error":"Invalid phone number"})
    );
    assert!(matches!(
        client.get_status("rust-absent").await,
        Err(SmsClientError::Provider(SmsError::UnknownMessage))
    ));
    assert_eq!(
        *previous.calls.lock().unwrap(),
        [json!(["send", "+12025550110", "Hello", null])]
    );
    assert_eq!(
        *current.calls.lock().unwrap(),
        [
            json!(["send", "+12025550110", "Scheduled", options]),
            json!(["bulk", messages]),
            json!(["status", "rust-delivered"]),
            json!(["status", "rust-failed"]),
            json!(["status", "rust-absent"]),
        ]
    );
}

#[tokio::test]
async fn sms_requires_the_application_singleton_and_localizes_missing_provider() {
    struct Localized;
    impl Translator for Localized {
        fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
            format!("rust-{key}")
        }
    }

    let registry = Registry::default();
    let client = SmsClient::new(&registry);
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["sms"]);
    registry.bond_named(
        SMS,
        "rust-named-only",
        Arc::new(Capture {
            id: "rust-named",
            calls: Mutex::default(),
        }),
    );
    assert_eq!(registry.validate_bonds().unwrap_err().named_only, ["sms"]);
    assert!(!client.has_provider());

    for error in [
        client.provider().err().unwrap(),
        client
            .send("+12025550110", "Hello", None)
            .await
            .unwrap_err(),
        client.send_bulk(&[]).await.err().unwrap(),
        client.get_status("rust-unknown").await.unwrap_err(),
    ] {
        assert_eq!(
            error.to_string(),
            "SMS provider not configured. Bond one first using bond('sms', provider)."
        );
        assert_eq!(
            error
                .source()
                .unwrap()
                .downcast_ref::<MissingBond>()
                .unwrap()
                .category,
            "sms"
        );
    }
    registry.bond(I18N, Arc::new(Localized));
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "rust-sms.error.noProvider"
    );
}
