use std::sync::{Arc, Mutex};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, header},
    routing::post,
};
use molecule_api::{
    secrets::{ConfigNotConfigured, Definitions, SecretValue},
    sms::{Message, SendOptions, SmsError, SmsProvider, Status},
};
use molecule_api_sms_vonage::{Options, Vonage};
use serde_json::{Value, json};
use tokio::net::TcpListener;

const FROM: &str = "RustSender";
const FIRST: &str = "+12025550101";
const REJECTED: &str = "+12025550102";
const THIRD: &str = "+12025550103";
const EMPTY_ID: &str = "+12025550104";
const SPLIT_FAILURE: &str = "+12025550105";

#[tokio::test]
async fn vonage_sends_ordered_json_messages_and_preserves_both_provider_id_shapes() {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new()
        .route("/sms/json", post(receive))
        .with_state(requests.clone());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = provider(&endpoint);
    let response = provider
        .send(
            FIRST,
            "Rust & café",
            Some(&SendOptions {
                callback_url: Some("https://example.test/rust-callback".into()),
                ..SendOptions::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(response.id, "rust-vonage-wire-id");
    assert_eq!(response.status, Status::Queued);
    assert_eq!(response.to, "12025550101");
    let denied = provider
        .send(REJECTED, "Rust rejected", None)
        .await
        .unwrap_err();
    assert_eq!(denied, SmsError::Rejected(29));
    assert!(!format!("{denied:?} {denied}").contains("synthetic"));
    let batch = provider
        .send_bulk(&[
            Message {
                to: FIRST.into(),
                message: "Rust first".into(),
                options: None,
            },
            Message {
                to: REJECTED.into(),
                message: "Rust rejected".into(),
                options: None,
            },
            Message {
                to: THIRD.into(),
                message: "Rust third".into(),
                options: Some(SendOptions {
                    from: Some("RustOverride".into()),
                    ..SendOptions::default()
                }),
            },
        ])
        .await
        .unwrap();
    assert_eq!((batch.total, batch.successful, batch.failed), (3, 2, 1));
    assert_eq!(batch.results[0].id, "rust-vonage-wire-id");
    assert_eq!(batch.results[1].status, Status::Failed);
    assert_eq!(batch.results[1].to, REJECTED);
    assert_eq!(batch.results[2].id, "rust-vonage-sdk-id");
    assert_eq!(batch.results[2].to, THIRD);
    let without_id = provider
        .send(EMPTY_ID, "Rust absent ID", None)
        .await
        .unwrap();
    assert_eq!(
        (without_id.id.as_str(), without_id.status),
        ("", Status::Queued)
    );
    assert_eq!(
        provider
            .send(SPLIT_FAILURE, "Rust split refusal", None)
            .await
            .unwrap_err(),
        SmsError::Rejected(29)
    );
    let observed = requests.lock().unwrap();
    assert_eq!(observed.len(), 7);
    assert_eq!(observed[0].to, FIRST);
    assert_eq!(observed[0].from, FROM);
    assert_eq!(observed[0].text, "Rust & café");
    assert!(observed[0].kind.is_none());
    assert_eq!(
        observed[0].callback.as_deref(),
        Some("https://example.test/rust-callback")
    );
    assert_eq!(observed[0].report, Some(true));
    assert!(observed[1].callback.is_none());
    assert!(observed[1].report.is_none());
    assert_eq!(observed[4].from, "RustOverride");
    task.abort();
}

#[tokio::test]
async fn vonage_missing_credentials_and_unsupported_operations_fail_before_any_request() {
    let absent = Vonage::new(None, None, Options::default()).unwrap();
    assert_eq!(
        absent.send(FIRST, "Rust fixture", None).await.unwrap_err(),
        SmsError::NotConfigured(ConfigNotConfigured::new(
            "VONAGE_API_KEY",
            Some("Vonage SMS")
        ))
    );
    let missing_secret = Vonage::new(
        Some(SecretValue::new("fixture-api-key")),
        None,
        Options::default(),
    )
    .unwrap();
    assert_eq!(
        missing_secret
            .send(FIRST, "Rust fixture", None)
            .await
            .unwrap_err(),
        SmsError::NotConfigured(ConfigNotConfigured::new(
            "VONAGE_API_SECRET",
            Some("Vonage SMS")
        ))
    );
    let missing_sender = Vonage::new(
        Some(SecretValue::new("fixture-api-key")),
        Some(SecretValue::new("fixture-api-secret")),
        Options::default(),
    )
    .unwrap();
    assert_eq!(
        missing_sender
            .send(FIRST, "Rust fixture", None)
            .await
            .unwrap_err(),
        SmsError::NotConfigured(ConfigNotConfigured::new(
            "VONAGE_FROM_NUMBER",
            Some("Vonage SMS")
        ))
    );
    let client = provider("http://127.0.0.1:0");
    let scheduled = SendOptions {
        scheduled_at: Some(chrono::Utc::now()),
        ..SendOptions::default()
    };
    assert_eq!(
        client
            .send(FIRST, "Rust fixture", Some(&scheduled))
            .await
            .unwrap_err(),
        SmsError::Unsupported
    );
    assert_eq!(
        client.status("rust-fixture").await.unwrap_err(),
        SmsError::Unsupported
    );
    let callback = SendOptions {
        callback_url: Some("file:///tmp/rust-vonage".to_owned()),
        ..SendOptions::default()
    };
    assert_eq!(
        client
            .send(FIRST, "Rust fixture", Some(&callback))
            .await
            .unwrap_err(),
        SmsError::InvalidMessage
    );
    assert!(
        Vonage::new(
            None,
            None,
            Options {
                endpoint: "http://example.test".into(),
                ..Options::default()
            }
        )
        .is_err()
    );
}

#[test]
fn vonage_registers_portable_secret_setup_metadata() {
    let definitions = Definitions::default();
    Vonage::register_definitions(&definitions);
    for (key, help) in [
        ("VONAGE_API_KEY", "https://dashboard.nexmo.com/"),
        ("VONAGE_API_SECRET", "https://dashboard.nexmo.com/"),
        (
            "VONAGE_FROM_NUMBER",
            "https://dashboard.nexmo.com/your-numbers",
        ),
    ] {
        let definition = definitions.get(key).unwrap();
        assert!(definition.required);
        assert_eq!(definition.help_url.as_deref(), Some(help));
        assert!(definition.default.is_none());
    }
}

fn provider(endpoint: &str) -> Vonage {
    Vonage::new(
        Some(SecretValue::new("fixture-api-key")),
        Some(SecretValue::new("fixture-api-secret")),
        Options {
            endpoint: endpoint.into(),
            from: Some(FROM.into()),
            ..Options::default()
        },
    )
    .unwrap()
}

struct RequestInfo {
    to: String,
    from: String,
    text: String,
    kind: Option<String>,
    callback: Option<String>,
    report: Option<bool>,
}

async fn receive(
    State(requests): State<Arc<Mutex<Vec<RequestInfo>>>>,
    headers: HeaderMap,
    Json(fields): Json<Value>,
) -> Json<Value> {
    // Basic authentication for these two synthetic fixture strings only.
    if headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        != Some("Basic Zml4dHVyZS1hcGkta2V5OmZpeHR1cmUtYXBpLXNlY3JldA==")
        || fields.get("api_key").is_some()
        || fields.get("api_secret").is_some()
    {
        return Json(
            json!({"messages":[{"status":"4","error-text":"synthetic authentication rejection"}]}),
        );
    }
    let string = |name: &str| fields[name].as_str().map(str::to_owned);
    let to = string("to").unwrap();
    requests.lock().unwrap().push(RequestInfo {
        to: to.clone(),
        from: string("from").unwrap(),
        text: string("text").unwrap(),
        kind: string("type"),
        callback: string("callback"),
        report: fields["status-report-req"].as_bool(),
    });
    match to.as_str() {
        REJECTED => {
            Json(json!({"messages":[{"status":"29","error-text":"synthetic rejected number"}]}))
        }
        THIRD => Json(json!({"messages":[{"status":"0","messageId":"rust-vonage-sdk-id"}]})),
        EMPTY_ID => Json(json!({"messages":[{"status":"0"}]})),
        SPLIT_FAILURE => Json(
            json!({"messages":[{"status":"0","message-id":"rust-queued-part"},{"status":"29"}]}),
        ),
        _ => Json(
            json!({"messages":[{"status":"0","message-id":"rust-vonage-wire-id","to":"12025550101"}]}),
        ),
    }
}
