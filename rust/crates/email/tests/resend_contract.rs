use std::{
    sync::{
        Arc, RwLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, User},
    bond::Registry,
    config::{CONFIG, ConfigProvider, Values},
    email::{Address, Content, EMAILS, EmailError, Message},
    secrets::{self, Definitions, SecretError, SecretValue, SecretValues, SecretsProvider},
};
use molecule_api_email::{
    Resend, ResendClient, ResendError, ResendOptions, ResendRequest, register_resend_definitions,
};
use serde_json::{Value, json};
use tokio::{
    net::TcpListener,
    sync::mpsc::{UnboundedSender, unbounded_channel},
    time::timeout,
};

async fn reply(
    State(calls): State<Arc<AtomicUsize>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    calls.fetch_add(1, Ordering::Relaxed);
    assert!(
        headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| value == "Bearer rust-resend-fixture")
    );
    match body["subject"].as_str() {
        Some("rust-resend-rejected") => (
            StatusCode::FORBIDDEN,
            Json(json!({"statusCode":403,"name":"validation_error","message":"rust-response-not-for-caller"})),
        )
            .into_response(),
        Some("rust-resend-empty") => StatusCode::ACCEPTED.into_response(),
        Some("rust-resend-gateway") => (StatusCode::BAD_GATEWAY, "rust-private-gateway-body").into_response(),
        Some("rust-resend-redirect") => (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, "/redirection")],
        )
            .into_response(),
        _ => {
            assert_eq!(body["from"], "Rust sender <rust-default@example.test>");
            assert_eq!(
                body["to"],
                json!([
                    "\"Rust, Example\" <rust-primary@example.test>",
                    "rust-second@example.test"
                ])
            );
            assert_eq!(body["cc"], json!(["rust-cc@example.test"]));
            assert_eq!(body["bcc"], json!(["rust-safe@example.test"]));
            assert_eq!(body["reply_to"], "Rust replies <rust-reply@example.test>");
            assert_eq!(body["html"], "<p>Rust body</p>");
            assert!(body.get("text").is_none());
            let attachment = match body["subject"].as_str() {
                Some("rust-resend-latin1") => "cvpzdA==",
                Some("rust-resend-utf16") => "cgB1AHMAdAA=",
                Some("rust-resend-base64url") => "//79",
                Some("rust-resend-base64-discard-final") => "MTIz",
                Some("rust-resend-base64-trailing-bits") => "Zg==",
                _ => "cnVzdA==",
            };
            assert_eq!(
                body["attachments"],
                json!([{
                    "content":attachment,"filename":"rust.pdf",
                    "content_type":"application/pdf","content_id":"rust-inline",
                }])
            );
            Json(json!({"id":"rust-resend-id"})).into_response()
        }
    }
}

async fn fixture() -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let count = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route("/emails", post(reply))
        .route("/redirection", post(reply))
        .with_state(count.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, count, server)
}

fn message(subject: &str) -> Message {
    serde_json::from_value(json!({
        "from":"",
        "subject":subject,
        "to":[{"name":"Rust,\r\nExample","address":"rust-primary@example.test"},"rust-second@example.test"],
        "cc":"rust-cc@example.test",
        "bcc":["rust-safe@example.test"],
        "replyTo":{"name":"Rust replies","address":"rust-reply@example.test"},
        "text":"",
        "html":"<p>Rust body</p>",
        "attachments":[{
            "filename":"rust.pdf","content":"cnVzdA==","encoding":"base64",
            "contentType":"application/pdf","cid":"rust-inline"
        }]
    })).unwrap()
}

#[tokio::test]
async fn resend_preserves_address_attachment_and_delivery_contract_without_leaking_errors() {
    let (base_url, count, server) = fixture().await;
    let options = ResendOptions {
        base_url,
        from: Some(Address::Named {
            name: Some("Rust sender".to_owned()),
            address: "rust-default@example.test".to_owned(),
        }),
        ..ResendOptions::default()
    };
    let registry = Registry::default();
    registry.bond(
        EMAILS,
        Arc::new(Resend::new("rust-resend-fixture", options).unwrap()),
    );
    let provider = registry.require(EMAILS).unwrap();
    let sent = provider
        .send_mail(message("rust-resend-send"))
        .await
        .unwrap();
    assert_eq!(
        sent.accepted,
        ["rust-primary@example.test", "rust-second@example.test"]
    );
    assert!(sent.rejected.is_empty());
    assert_eq!(sent.message_id.as_deref(), Some("rust-resend-id"));
    assert_eq!(sent.response.as_deref(), Some("200"));
    for (subject, encoding, content) in [
        ("rust-resend-fallback", "unknown", "rust"),
        ("rust-resend-hex", "HEX", "72757374zz"),
        ("rust-resend-base64url", "base64url", "__79"),
        ("rust-resend-base64-discard-final", "base64", "MT!IzQ"),
        ("rust-resend-base64-trailing-bits", "base64", "Zh"),
        ("rust-resend-latin1", "latin1", "rúst"),
        ("rust-resend-utf16", "utf-16le", "rust"),
    ] {
        let mut mail = message(subject);
        mail.attachments[0].encoding = Some(encoding.to_owned());
        mail.attachments[0].content = Content::Text(content.to_owned());
        provider.send_mail(mail).await.unwrap();
    }
    let since = provider
        .send_mail(message("rust-resend-empty"))
        .await
        .unwrap();
    assert!(since.message_id.is_none());
    assert_eq!(since.response.as_deref(), Some("202"));
    assert!(matches!(
        provider.send_mail(message("rust-resend-rejected")).await,
        Err(EmailError::AuthFailed)
    ));
    assert!(matches!(
        provider.send_mail(message("rust-resend-redirect")).await,
        Err(EmailError::SendFailed)
    ));
    assert!(matches!(
        provider.send_mail(message("rust-injection\r\ntest")).await,
        Err(EmailError::InvalidMessage)
    ));
    let mut invalid = message("rust-resend-invalid");
    invalid.reply_to = Some(Address::Plain(
        "rust-injection@example.test\r\nBcc: rust-other@example.test".to_owned(),
    ));
    assert!(matches!(
        provider.send_mail(invalid).await,
        Err(EmailError::InvalidMessage)
    ));
    assert_eq!(count.load(Ordering::Relaxed), 11);
    server.abort();
}

#[tokio::test]
async fn resend_direct_client_exposes_status_and_code_with_redacted_error_formatting() {
    let (base_url, count, server) = fixture().await;
    let registry = Arc::new(Registry::default());
    let settings = Arc::new(RotatingSecrets::default());
    secrets::set_provider(&registry, settings.clone()).unwrap();
    registry.bond(CONFIG, settings.clone());
    let provider = ResendClient::from_registry(&registry, None);
    let mut request = ResendRequest {
        from: "rust-sender@example.test".to_owned(),
        to: vec!["rust-recipient@example.test".to_owned()],
        subject: "rust-resend-rejected".to_owned(),
        text: Some("rust-message".to_owned()),
        html: None,
        cc: Vec::new(),
        bcc: Vec::new(),
        reply_to: None,
        attachments: Vec::new(),
    };
    let Err(ResendError::ConfigNotConfigured(missing)) = provider.send(&request).await else {
        panic!("expected the direct client to report a missing key");
    };
    assert!(missing.to_string().contains("RESEND_API_KEY"));
    assert_eq!(count.load(Ordering::Relaxed), 0);
    settings.set("RESEND_API_KEY", "rust-resend-fixture");
    settings.set("RESEND_BASE_URL", &base_url);

    let Err(ResendError::Api(error)) = provider.send(&request).await else {
        panic!("expected a typed Resend rejection");
    };
    assert_eq!(error.status, 403);
    assert_eq!(error.code(), Some("validation_error"));
    assert_eq!(error.to_string(), "Resend API error 403");
    assert!(!format!("{error:?}").contains("rust-response-not-for-caller"));
    let body = error.body.unwrap();
    assert_eq!(body.status_code, Some(403));
    assert!(body.message.as_deref() == Some("rust-response-not-for-caller"));

    request.subject = "rust-resend-empty".to_owned();
    let result = provider.send(&request).await.unwrap();
    assert_eq!(result.status, 202);
    assert!(result.id.is_none());

    request.subject = "rust-resend-gateway".to_owned();
    let Err(ResendError::Api(error)) = provider.send(&request).await else {
        panic!("expected a typed non-JSON gateway rejection");
    };
    assert_eq!(error.status, 502);
    assert!(error.body.is_none());
    assert_eq!(error.to_string(), "Resend API error 502");

    request.cc.push("rust-email@example.test\r\n".to_owned());
    assert!(matches!(
        provider.send(&request).await,
        Err(ResendError::InvalidRequest)
    ));
    assert_eq!(count.load(Ordering::Relaxed), 3);
    request.cc.clear();
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    assert!(matches!(
        provider.send(&request).await,
        Err(ResendError::Transport(_))
    ));
}

#[tokio::test]
async fn resend_fails_closed_without_credentials_sender_or_secure_endpoint() {
    let (base_url, count, server) = fixture().await;
    assert!(matches!(
        Resend::new("", ResendOptions::default()),
        Err(EmailError::InvalidConfig)
    ));
    assert!(matches!(
        Resend::new(
            "rust-resend-fixture",
            ResendOptions {
                base_url: "http://example.test/".to_owned(),
                ..ResendOptions::default()
            }
        ),
        Err(EmailError::InvalidConfig)
    ));
    let provider = Resend::new(
        "rust-resend-fixture",
        ResendOptions {
            base_url,
            ..ResendOptions::default()
        },
    )
    .unwrap();
    use molecule_api::email::EmailTransport;
    assert!(matches!(
        provider.send_mail(message("rust-resend-missing")).await,
        Err(EmailError::InvalidConfig)
    ));
    assert_eq!(count.load(Ordering::Relaxed), 0);
    server.abort();
}

#[derive(Default)]
struct RotatingSecrets(RwLock<SecretValues>);

impl RotatingSecrets {
    fn set(&self, key: &str, value: &str) {
        self.0
            .write()
            .unwrap()
            .insert(key.to_owned(), Some(SecretValue::new(value)));
    }
}

impl ConfigProvider for RotatingSecrets {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.read().unwrap().get(key).cloned().flatten()
    }

    fn get_all(&self) -> Values {
        self.0
            .read()
            .unwrap()
            .iter()
            .filter_map(|(key, value)| Some((key.clone(), value.clone()?)))
            .collect()
    }
}

#[async_trait]
impl SecretsProvider for RotatingSecrets {
    fn name(&self) -> &'static str {
        "rust-resend-fixture"
    }

    async fn get_many(&self, keys: &[String]) -> Result<SecretValues, SecretError> {
        let values = self.0.read().unwrap();
        Ok(keys
            .iter()
            .map(|name| (name.clone(), values.get(name).cloned().flatten()))
            .collect())
    }

    async fn is_available(&self) -> bool {
        true
    }
}

struct ObservedAnalytics(UnboundedSender<Event>);

#[async_trait]
impl Analytics for ObservedAnalytics {
    async fn identify(&self, _: User) -> Result<(), AnalyticsError> {
        Ok(())
    }
    async fn page(&self, _: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.0.send(event).unwrap();
        Ok(())
    }
}

#[tokio::test]
async fn resend_reports_scoped_throttled_failure_classes_without_provider_content() {
    let (base_url, count, server) = fixture().await;
    let registry = Arc::new(Registry::default());
    let other = Registry::default();
    let (events, mut observed) = unbounded_channel();
    let (other_events, mut other_observed) = unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(ObservedAnalytics(events)));
    other.bond(ANALYTICS, Arc::new(ObservedAnalytics(other_events)));
    let keys = Arc::new(RotatingSecrets::default());
    secrets::set_provider(&registry, keys.clone()).unwrap();
    let provider = Resend::application_provider_with(
        &registry,
        Some(ResendOptions {
            base_url,
            from: Some(Address::Plain("rust-resend-sender@example.test".to_owned())),
            ..ResendOptions::default()
        }),
    );
    for _ in 0..2 {
        assert!(matches!(
            provider.send_mail(message("rust-resend-missing")).await,
            Err(EmailError::ConfigNotConfigured(_))
        ));
    }
    keys.set("RESEND_API_KEY", "rust-resend-fixture");
    for _ in 0..2 {
        assert!(matches!(
            provider.send_mail(message("rust-resend-rejected")).await,
            Err(EmailError::AuthFailed)
        ));
    }
    assert!(matches!(
        provider.send_mail(message("rust-resend-redirect")).await,
        Err(EmailError::SendFailed)
    ));
    let mut properties = Vec::new();
    for _ in 0..3 {
        let event = timeout(Duration::from_secs(2), observed.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.name, "bond.failure");
        properties.push(Value::Object(event.properties.unwrap()));
    }
    properties.sort_by(|left, right| left["errorName"].as_str().cmp(&right["errorName"].as_str()));
    assert_eq!(
        properties,
        [
            json!({"bond":"emails-resend","operation":"prepare","errorName":"EmailConfigurationOrMessageError"}),
            json!({"bond":"emails-resend","operation":"send","errorName":"ResendHttp307"}),
            json!({"bond":"emails-resend","operation":"send","errorName":"ResendHttp403"}),
        ]
    );
    assert!(observed.try_recv().is_err());
    assert!(other_observed.try_recv().is_err());
    assert_eq!(count.load(Ordering::Relaxed), 3);
    let application = Arc::downgrade(&registry);
    drop(registry);
    assert!(application.upgrade().is_none());
    server.abort();
}

#[tokio::test]
async fn resend_resolves_scoped_rotations_and_its_optional_sender_at_send_time() {
    type ObservedRequests = tokio::sync::mpsc::UnboundedSender<(HeaderMap, Value)>;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let (observed, mut requests) = tokio::sync::mpsc::unbounded_channel::<(HeaderMap, Value)>();
    let server = tokio::spawn(async move {
        let app = Router::new().route("/emails", post(|State(sink): State<ObservedRequests>, headers: HeaderMap, Json(body)| async move {
            sink.send((headers, body)).unwrap();
            Json(json!({"id":"rust-resend-rotation"}))
        })).with_state(observed);
        axum::serve(listener, app).await.unwrap();
    });
    let registry = Arc::new(Registry::default());
    let keys = Arc::new(RotatingSecrets::default());
    secrets::set_provider(&registry, keys.clone()).unwrap();
    let definitions = Definitions::default();
    register_resend_definitions(&definitions);
    assert!(definitions.get("RESEND_API_KEY").unwrap().required);
    assert!(!definitions.get("RESEND_FROM").unwrap().required);

    let provider = Resend::application_provider_with(
        &registry,
        Some(ResendOptions {
            base_url,
            ..ResendOptions::default()
        }),
    );
    assert!(Arc::ptr_eq(
        &provider,
        &Resend::application_provider(&registry)
    ));
    let Some(EmailError::ConfigNotConfigured(key)) = provider
        .send_mail(message("rust-resend-missing"))
        .await
        .err()
    else {
        panic!("expected a typed configuration error for the missing key");
    };
    assert!(key.describe(&definitions).contains("Create API Key"));
    assert!(requests.try_recv().is_err());

    keys.set("RESEND_API_KEY", "rust-application-resend-key");
    let Some(EmailError::ConfigNotConfigured(sender)) = provider
        .send_mail(message("rust-resend-sender"))
        .await
        .err()
    else {
        panic!("expected a typed configuration error for the missing default sender");
    };
    assert!(
        sender
            .describe(&definitions)
            .contains("domain verified in Resend")
    );
    assert!(requests.try_recv().is_err());

    keys.set("RESEND_FROM", " rust-first@example.test ");
    assert_eq!(
        provider
            .send_mail(message("rust-resend-first"))
            .await
            .unwrap()
            .message_id
            .as_deref(),
        Some("rust-resend-rotation")
    );
    let (headers, body) = requests.try_recv().unwrap();
    assert!(headers[header::AUTHORIZATION] == "Bearer rust-application-resend-key");
    assert_eq!(body["from"], "rust-first@example.test");

    keys.set("RESEND_API_KEY", "rust-application-resend-rotated");
    keys.set("RESEND_FROM", "rust-second@example.test");
    provider
        .send_mail(message("rust-resend-second"))
        .await
        .unwrap();
    let (headers, body) = requests.try_recv().unwrap();
    assert!(headers[header::AUTHORIZATION] == "Bearer rust-application-resend-rotated");
    assert_eq!(body["from"], "rust-second@example.test");
    drop(registry);
    assert!(matches!(
        provider
            .send_mail(message("rust-dropped-application"))
            .await,
        Err(EmailError::InvalidConfig)
    ));
    assert!(requests.try_recv().is_err());
    server.abort();
}
