use std::time::Duration;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use molecule_api::{
    bond::Registry,
    email::{Address, Attachment, Content, EMAILS, EmailError, Message, Recipients},
    secrets::SecretValue,
};
use molecule_api_aws_services::{AwsCredentials, Config, Ses};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};

type Call = (String, Method, HeaderMap, Value);

async fn vendor(
    State(observed): State<mpsc::UnboundedSender<Call>>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let path = uri.path().to_owned();
    let body: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    let reply = match path.as_str() {
        "/wire/v2/email/account" => {
            Json(json!({"SendingEnabled":true, "ProductionAccessEnabled":false})).into_response()
        }
        "/wire/v2/email/outbound-emails"
            if body["Destination"]["ToAddresses"][0] == "rust-rejected@example.test" =>
        {
            (StatusCode::SERVICE_UNAVAILABLE, "rust-credential-echo").into_response()
        }
        "/wire/v2/email/outbound-emails" => {
            Json(json!({"MessageId":"rust-receipt"})).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    };
    observed.send((path, method, headers, body)).unwrap();
    reply
}

async fn fixture() -> (
    String,
    mpsc::UnboundedReceiver<Call>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, calls) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/wire/v2/email/account", get(vendor))
        .route("/wire/v2/email/outbound-emails", post(vendor))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/wire", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (base_url, calls, server)
}

fn message(recipient: &str) -> Message {
    Message {
        from: Address::Named {
            name: Some("Rust Mail".to_owned()),
            address: "rust-from@example.test".to_owned(),
        },
        to: Recipients::One(Address::Plain(recipient.to_owned())),
        cc: Some(Recipients::One(Address::Plain(
            "rust-cc@example.test".to_owned(),
        ))),
        bcc: Some(Recipients::One(Address::Plain(
            "rust-bcc@example.test".to_owned(),
        ))),
        reply_to: Some(Address::Plain("rust-reply@example.test".to_owned())),
        subject: "rust-mail-fixture".to_owned(),
        text: Some("Rust text fixture".to_owned()),
        html: Some("<p>Rust HTML fixture</p>".to_owned()),
        attachments: vec![Attachment {
            filename: "rust-fixture.txt".to_owned(),
            content: Content::Text("cnVzdC1hdHRhY2htZW50".to_owned()),
            content_type: Some("text/plain".to_owned()),
            encoding: Some("base64".to_owned()),
            cid: None,
        }],
        subject_key: None,
        text_key: None,
        html_key: None,
    }
}

#[tokio::test]
async fn ses_sends_rfc5322_with_private_bcc_and_returns_the_envelope() {
    let (url, mut calls, server) = fixture().await;
    let provider = Ses::new(
        AwsCredentials {
            access_key_id: SecretValue::new("rust-aws-key-fixture"),
            secret_access_key: SecretValue::new("rust-signing-secret"),
            session_token: None,
        },
        Config {
            region: "us-east-1".to_owned(),
            endpoint: Some(url),
            timeout: Duration::from_secs(3),
        },
    )
    .unwrap();
    let account = provider.account().await.unwrap();
    assert_eq!(account.sending_enabled, Some(true));
    assert_eq!(account.production_access_enabled, Some(false));
    let (path, method, headers, body) = calls.try_recv().unwrap();
    assert_eq!(path, "/wire/v2/email/account");
    assert_eq!(method, Method::GET);
    assert_eq!(body, Value::Null);
    assert!(
        headers[header::AUTHORIZATION]
            .to_str()
            .unwrap()
            .contains("/us-east-1/ses/aws4_request")
    );
    let registry = Registry::default();
    registry.bond(EMAILS, std::sync::Arc::new(provider));
    let provider = registry.require(EMAILS).unwrap();
    let result = provider
        .send_mail(message("rust-to@example.test"))
        .await
        .unwrap();
    assert_eq!(
        result.accepted,
        [
            "rust-to@example.test",
            "rust-cc@example.test",
            "rust-bcc@example.test"
        ]
    );
    assert!(result.rejected.is_empty());
    assert_eq!(
        result.message_id.as_deref(),
        Some("<rust-receipt@us-east-1.amazonses.com>")
    );
    assert_eq!(result.response.as_deref(), Some("rust-receipt"));
    let (path, method, headers, body) = calls.try_recv().unwrap();
    assert_eq!(path, "/wire/v2/email/outbound-emails");
    assert_eq!(method, Method::POST);
    assert_eq!(headers[header::CONTENT_TYPE], "application/json");
    assert!(!headers.contains_key("x-amz-target"));
    assert_eq!(body["Destination"]["ToAddresses"], json!(result.accepted));
    assert!(
        body["FromEmailAddress"]
            .as_str()
            .unwrap()
            .contains("rust-from@example.test")
    );
    let mime = String::from_utf8(
        STANDARD
            .decode(body["Content"]["Raw"]["Data"].as_str().unwrap())
            .unwrap(),
    )
    .unwrap();
    assert!(mime.contains("Subject: rust-mail-fixture\r\n"));
    assert!(mime.contains("Rust text fixture"));
    assert!(mime.contains("<p>Rust HTML fixture</p>"));
    assert!(mime.contains("rust-fixture.txt"));
    assert!(mime.contains("Reply-To: rust-reply@example.test"));
    assert!(!mime.contains("rust-bcc@example.test"));
    assert_eq!(
        provider
            .send_mail(message("rust-rejected@example.test"))
            .await
            .err(),
        Some(EmailError::SendFailed)
    );
    assert!(calls.try_recv().is_ok());
    assert!(calls.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires an AWS account authorized for SES GetAccount"]
async fn ses_live_authenticates_the_configured_region_without_sending_email() {
    let provider = Ses::from_env().unwrap();
    let account = provider.account().await.unwrap();
    assert!(account.sending_enabled.is_some());
    assert!(account.production_access_enabled.is_some());
}
