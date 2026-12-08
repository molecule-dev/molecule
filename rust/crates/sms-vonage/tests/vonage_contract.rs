use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use axum::{
    Json, Router,
    extract::{Form, State},
    routing::post,
};
use molecule_api::{
    secrets::SecretValue,
    sms::{Message, SendOptions, SmsError, SmsProvider, Status},
};
use molecule_api_sms_vonage::{Options, Vonage};
use serde_json::{Value, json};
use tokio::net::TcpListener;

const FROM: &str = "RustSender";
const FIRST: &str = "+12025550101";
const REJECTED: &str = "+12025550102";
const THIRD: &str = "+12025550103";

#[tokio::test]
async fn vonage_sends_ordered_form_messages_and_preserves_both_provider_id_shapes() {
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
    assert_eq!(denied, SmsError::Unavailable);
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
    let observed = requests.lock().unwrap();
    assert_eq!(observed.len(), 5);
    assert_eq!(observed[0].to, "12025550101");
    assert_eq!(observed[0].from, FROM);
    assert_eq!(observed[0].text, "Rust & café");
    assert_eq!(observed[0].kind.as_deref(), Some("unicode"));
    assert_eq!(
        observed[0].callback.as_deref(),
        Some("https://example.test/rust-callback")
    );
    assert_eq!(observed[0].report.as_deref(), Some("true"));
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
        SmsError::Unavailable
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
        SmsError::InvalidMessage
    );
    assert_eq!(
        client.status("rust-fixture").await.unwrap_err(),
        SmsError::Unavailable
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
    report: Option<String>,
}

async fn receive(
    State(requests): State<Arc<Mutex<Vec<RequestInfo>>>>,
    Form(fields): Form<BTreeMap<String, String>>,
) -> Json<Value> {
    if fields.get("api_key").map(String::as_str) != Some("fixture-api-key")
        || fields.get("api_secret").map(String::as_str) != Some("fixture-api-secret")
    {
        return Json(
            json!({"messages":[{"status":"4","error-text":"synthetic authentication rejection"}]}),
        );
    }
    let to = fields["to"].clone();
    requests.lock().unwrap().push(RequestInfo {
        to: to.clone(),
        from: fields["from"].clone(),
        text: fields["text"].clone(),
        kind: fields.get("type").cloned(),
        callback: fields.get("callback").cloned(),
        report: fields.get("status-report-req").cloned(),
    });
    match to.as_str() {
        "12025550102" => {
            Json(json!({"messages":[{"status":"29","error-text":"synthetic rejected number"}]}))
        }
        "12025550103" => {
            Json(json!({"messages":[{"status":"0","messageId":"rust-vonage-sdk-id"}]}))
        }
        _ => Json(json!({"messages":[{"status":"0","message-id":"rust-vonage-wire-id","to":to}]})),
    }
}
