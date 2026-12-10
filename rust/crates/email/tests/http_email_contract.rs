use std::{path::Path, process::Command, sync::Arc, time::Duration};

use async_trait::async_trait;
use axum::body::Bytes;
use axum::extract::OriginalUri;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    bond::Registry,
    email::{
        Address, Attachment, Content, EMAILS, EmailError, EmailTransport, Message, Recipients,
    },
    secrets::{self, Definitions, SecretError, SecretValue, SecretValues, SecretsProvider},
};
use molecule_api_email::{
    Mailgun, MailgunOptions, SendGrid, SendGridOptions, register_mailgun_definitions,
    register_sendgrid_definitions,
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};
use uuid::Uuid;

fn message() -> Message {
    let id = format!("rust-{}", Uuid::new_v4());
    Message {
        from: Address::Named {
            name: Some("Rust verification".to_owned()),
            address: "rust-sender@example.test".to_owned(),
        },
        to: Recipients::One(Address::Plain(format!("{id}@example.test"))),
        cc: None,
        bcc: None,
        reply_to: None,
        subject: format!("rust verification {id}"),
        text: Some("Rust sandbox transport verification.".to_owned()),
        html: None,
        attachments: Vec::new(),
        subject_key: None,
        text_key: None,
        html_key: None,
    }
}

async fn sendgrid_reply(
    State(channel): State<mpsc::UnboundedSender<(HeaderMap, Value)>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, [(&'static str, &'static str); 1]) {
    channel.send((headers, body)).unwrap();
    (StatusCode::ACCEPTED, [("x-message-id", "rust-sendgrid-id")])
}

#[tokio::test]
async fn sendgrid_preserves_named_addresses_content_inline_parts_and_sandbox_mode() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v3/mail/send", post(sendgrid_reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = SendGrid::new(
        "rust-sendgrid-fixture",
        SendGridOptions {
            base_url,
            sandbox: true,
            ..SendGridOptions::default()
        },
    )
    .unwrap();
    let mail = Message {
        reply_to: Some(Address::Plain("rust-reply@example.test".to_owned())),
        cc: Some(Recipients::One(Address::Plain(
            "rust-cc@example.test".to_owned(),
        ))),
        html: Some("<p>Rust</p>".to_owned()),
        attachments: vec![Attachment {
            filename: "rust.txt".to_owned(),
            content: Content::Text("cnVzdA==".to_owned()),
            encoding: Some("base64".to_owned()),
            content_type: Some("text/plain".to_owned()),
            cid: Some("rust-inline".to_owned()),
        }],
        ..message()
    };
    let recipient = mail.to.as_slice()[0].as_str().to_owned();
    let response = provider.send_mail(mail).await.unwrap();
    assert_eq!(response.accepted, [recipient]);
    assert_eq!(response.message_id.as_deref(), Some("rust-sendgrid-id"));
    assert_eq!(response.response.as_deref(), Some("202"));
    let (headers, body) = requests.try_recv().unwrap();
    assert_eq!(headers["authorization"], "Bearer rust-sendgrid-fixture");
    assert_eq!(body["from"]["name"], "Rust verification");
    assert_eq!(
        body["personalizations"][0]["cc"][0]["email"],
        "rust-cc@example.test"
    );
    assert_eq!(body["reply_to"]["email"], "rust-reply@example.test");
    assert_eq!(body["content"][1]["type"], "text/html");
    assert_eq!(body["attachments"][0]["content"], "cnVzdA==");
    assert_eq!(body["attachments"][0]["disposition"], "inline");
    assert_eq!(body["attachments"][0]["content_id"], "rust-inline");
    assert_eq!(body["mail_settings"]["sandbox_mode"]["enable"], true);
    server.abort();
}

struct ApplicationSecrets(Option<&'static str>);

#[async_trait]
impl SecretsProvider for ApplicationSecrets {
    fn name(&self) -> &'static str {
        "rust-sendgrid-secrets"
    }

    async fn get_many(&self, keys: &[String]) -> Result<SecretValues, SecretError> {
        Ok(keys
            .iter()
            .map(|key| {
                assert_eq!(key, "SENDGRID_API_KEY");
                (key.clone(), self.0.map(SecretValue::new))
            })
            .collect())
    }

    async fn is_available(&self) -> bool {
        true
    }
}

#[tokio::test]
async fn sendgrid_resolves_a_late_application_key_and_preserves_explicit_bonds() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v3/mail/send", post(sendgrid_reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let options = || SendGridOptions {
        base_url: base_url.clone(),
        sandbox: true,
        ..SendGridOptions::default()
    };
    let app = Registry::default();
    let other = Registry::default();
    secrets::set_provider(&app, Arc::new(ApplicationSecrets(None))).unwrap();
    secrets::set_provider(&other, Arc::new(ApplicationSecrets(None))).unwrap();
    let definitions = Definitions::default();
    register_sendgrid_definitions(&definitions);
    let key = definitions.get("SENDGRID_API_KEY").unwrap();
    assert!(key.required);
    assert_eq!(
        key.help_url.as_deref(),
        Some("https://app.sendgrid.com/settings/api_keys")
    );

    let Some(EmailError::ConfigNotConfigured(error)) =
        SendGrid::application_provider_with(&app, options())
            .await
            .err()
    else {
        panic!("expected a typed SendGrid configuration failure");
    };
    assert!(
        error
            .describe(&definitions)
            .contains("Mail Send permission")
    );
    assert!(!app.is_bonded(EMAILS));

    secrets::replace_provider(
        &app,
        Arc::new(ApplicationSecrets(Some("rust-sendgrid-app"))),
    );
    let provider = SendGrid::application_provider_with(&app, options())
        .await
        .unwrap();
    let selected = SendGrid::application_provider(&app).await.unwrap();
    assert!(Arc::ptr_eq(&provider, &selected));
    provider.send_mail(message()).await.unwrap();
    let (headers, request) = requests.try_recv().unwrap();
    assert_eq!(headers["authorization"], "Bearer rust-sendgrid-app");
    assert_eq!(request["mail_settings"]["sandbox_mode"]["enable"], true);
    assert!(matches!(
        SendGrid::application_provider_with(&other, options())
            .await
            .err(),
        Some(EmailError::ConfigNotConfigured(_))
    ));

    let custom: Arc<dyn EmailTransport> =
        Arc::new(SendGrid::new("rust-sendgrid-override", options()).unwrap());
    other.register(EMAILS, custom.clone()).unwrap();
    let custom_selected = SendGrid::application_provider(&other).await.unwrap();
    assert!(Arc::ptr_eq(&custom, &custom_selected));
    server.abort();
}

async fn mailgun_reply(
    State(channel): State<mpsc::UnboundedSender<(HeaderMap, Bytes)>>,
    headers: HeaderMap,
    body: Bytes,
) -> Json<Value> {
    channel.send((headers, body)).unwrap();
    Json(json!({"id":"<rust-mailgun-id>","message":"Queued. Thank you."}))
}

async fn mailgun_denied() -> (StatusCode, &'static str) {
    (StatusCode::FORBIDDEN, "sandbox recipient not authorized")
}

struct MailgunSecrets {
    key: Option<&'static str>,
    domain: Option<&'static str>,
}

#[async_trait]
impl SecretsProvider for MailgunSecrets {
    fn name(&self) -> &'static str {
        "rust-mailgun-secrets"
    }

    async fn get_many(&self, keys: &[String]) -> Result<SecretValues, SecretError> {
        Ok(keys
            .iter()
            .map(|key| {
                let value = match key.as_str() {
                    "MAILGUN_API_KEY" => self.key,
                    "MAILGUN_DOMAIN" => self.domain,
                    _ => panic!("unexpected Mailgun configuration key"),
                };
                (key.clone(), value.map(SecretValue::new))
            })
            .collect())
    }

    async fn is_available(&self) -> bool {
        true
    }
}

#[tokio::test]
async fn mailgun_resolves_scoped_configuration_and_preserves_an_explicit_transport() {
    assert_eq!(
        MailgunOptions::new("example.test").timeout,
        Duration::from_secs(10)
    );
    let registry = Registry::default();
    let definitions = Definitions::default();
    register_mailgun_definitions(&definitions);
    let scope = |key, domain| Arc::new(MailgunSecrets { key, domain });
    for (key, domain, expected, help) in [
        (
            None,
            None,
            "MAILGUN_API_KEY",
            "https://app.mailgun.com/settings/api_security",
        ),
        (
            Some("rust-mailgun-key"),
            None,
            "MAILGUN_DOMAIN",
            "https://app.mailgun.com/mg/sending/domains",
        ),
    ] {
        secrets::replace_provider(&registry, scope(key, domain));
        let Some(EmailError::ConfigNotConfigured(error)) =
            Mailgun::application_provider(&registry).await.err()
        else {
            panic!("expected a typed Mailgun configuration error");
        };
        assert!(error.describe(&definitions).starts_with(expected));
        assert!(error.describe(&definitions).contains(help));
        assert!(!registry.is_bonded(EMAILS));
    }
    secrets::replace_provider(
        &registry,
        scope(Some("rust-mailgun-key"), Some("rust-domain.example.test")),
    );
    let provider = Mailgun::application_provider(&registry).await.unwrap();
    let repeated = Mailgun::application_provider(&registry).await.unwrap();
    assert!(Arc::ptr_eq(&provider, &repeated));

    let explicit = Registry::default();
    explicit.bond(EMAILS, provider.clone());
    let selected = Mailgun::application_provider(&explicit).await.unwrap();
    assert!(Arc::ptr_eq(&provider, &selected));
}

#[tokio::test]
#[ignore = "requires the exact published Mailgun provider"]
async fn mailgun_matches_published_acceptance_and_sandbox_behavior() {
    let entry = std::env::var_os("MOLECULE_TEST_MAILGUN_JS_MODULE")
        .expect("set MOLECULE_TEST_MAILGUN_JS_MODULE to the published package entry");
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/mailgun-reference.mjs");
    let (observed, mut requests) = mpsc::unbounded_channel();
    let respond = |State(observed): State<mpsc::UnboundedSender<String>>,
                   OriginalUri(uri): OriginalUri,
                   headers: HeaderMap,
                   body: Bytes| async move {
        assert_eq!(
            headers["authorization"],
            format!("Basic {}", STANDARD.encode("api:rust-mailgun-fixture"))
        );
        assert!(
            headers["content-type"]
                .to_str()
                .unwrap()
                .starts_with("multipart/form-data; boundary=")
        );
        let wire = String::from_utf8_lossy(&body);
        assert!(wire.contains("name=\"o:testmode\"\r\n\r\nyes"));
        for address in [
            "rust-to@example.test",
            "rust-cc@example.test",
            "rust-bcc@example.test",
            "rust-reply@example.test",
        ] {
            assert!(wire.contains(address));
        }
        assert!(wire.contains("rust-attachment.txt"));
        observed.send(uri.path().to_owned()).unwrap();
        if wire.contains("rust sandbox refusal") {
            (
                StatusCode::FORBIDDEN,
                Json(json!({"message":"sandbox recipient not authorized"})),
            )
        } else {
            (
                StatusCode::OK,
                Json(json!({"id":"<rust-mailgun-id>","message":"Queued. Thank you."})),
            )
        }
    };
    let app = Router::new()
        .route("/v3/sandbox-rust.mailgun.org/messages", post(respond))
        .route("/v3/sandbox-rust.mailgun.org/messages.mime", post(respond))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let output = tokio::task::spawn_blocking({
        let base_url = base_url.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .arg(script)
                .arg(entry)
                .arg(base_url)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success(), "published Mailgun fixture failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();

    let provider = Mailgun::new(
        "rust-mailgun-fixture",
        MailgunOptions {
            base_url,
            ..MailgunOptions::new("sandbox-rust.mailgun.org")
        },
    )
    .unwrap();
    let mail = Message {
        from: Address::Named {
            name: Some("Rust Sender".into()),
            address: "rust-sender@example.test".into(),
        },
        to: Recipients::Many(vec![Address::Named {
            name: Some("Rust, Recipient".into()),
            address: "rust-to@example.test".into(),
        }]),
        cc: Some(Recipients::One(Address::Plain(
            "rust-cc@example.test".into(),
        ))),
        bcc: Some(Recipients::One(Address::Plain(
            "rust-bcc@example.test".into(),
        ))),
        reply_to: Some(Address::Plain("rust-reply@example.test".into())),
        subject: "rust sandbox reminder".into(),
        text: Some("rust fixture text".into()),
        attachments: vec![Attachment {
            filename: "rust-attachment.txt".into(),
            content: Content::Text("rust attachment fixture".into()),
            content_type: None,
            encoding: None,
            cid: None,
        }],
        ..message()
    };
    let delivered = provider.send_mail(mail.clone()).await.unwrap();
    let mut synthetic = provider
        .send_mail(Message {
            subject: "rust sandbox refusal".into(),
            ..mail.clone()
        })
        .await
        .unwrap();
    let synthetic_id = synthetic.message_id.take().unwrap();
    assert!(
        synthetic_id.starts_with("<sandbox-")
            && synthetic_id.ends_with("@sandbox-rust.mailgun.org>")
    );
    let invalid = matches!(
        provider
            .send_mail(Message {
                subject: "rust subject\ninvalid".into(),
                ..mail
            })
            .await,
        Err(EmailError::InvalidMessage)
    );
    assert_eq!(
        json!({"delivered":delivered,"synthetic":synthetic,"invalid":invalid}),
        reference
    );
    let paths: Vec<_> = std::iter::from_fn(|| requests.try_recv().ok()).collect();
    assert_eq!(
        paths,
        [
            "/v3/sandbox-rust.mailgun.org/messages",
            "/v3/sandbox-rust.mailgun.org/messages",
            "/v3/sandbox-rust.mailgun.org/messages.mime",
            "/v3/sandbox-rust.mailgun.org/messages.mime"
        ]
    );
    server.abort();
}

#[tokio::test]
async fn mailgun_submits_mime_and_scopes_synthetic_replies_to_sandbox_policy() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route(
            "/v3/sandbox-rust.mailgun.org/messages.mime",
            post(mailgun_reply),
        )
        .route(
            "/v3/sandbox-denied.mailgun.org/messages.mime",
            post(mailgun_denied),
        )
        .route(
            "/v3/rust-production.example.test/messages.mime",
            post(mailgun_denied),
        )
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let options = |domain| MailgunOptions {
        base_url: base_url.clone(),
        ..MailgunOptions::new(domain)
    };
    let provider =
        Mailgun::new("rust-mailgun-fixture", options("sandbox-rust.mailgun.org")).unwrap();
    let mail = Message {
        bcc: Some(Recipients::One(Address::Plain(
            "rust-bcc@example.test".to_owned(),
        ))),
        ..message()
    };
    let result = provider.send_mail(mail).await.unwrap();
    assert_eq!(result.accepted.len(), 2);
    assert_eq!(result.message_id.as_deref(), Some("<rust-mailgun-id>"));
    let (headers, body) = requests.try_recv().unwrap();
    assert_eq!(
        headers["authorization"].to_str().unwrap(),
        format!("Basic {}", STANDARD.encode("api:rust-mailgun-fixture"))
    );
    assert!(
        headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("multipart/form-data; boundary=")
    );
    let body = String::from_utf8_lossy(&body);
    assert!(body.contains("name=\"message\"; filename=\"molecule.eml\""));
    assert!(body.contains("name=\"o:testmode\"\r\n\r\nyes"));
    assert!(body.contains("Subject: rust verification rust-"));
    assert!(body.contains("rust-bcc@example.test"));
    let sandbox = Mailgun::new(
        "rust-mailgun-fixture",
        options("sandbox-denied.mailgun.org"),
    )
    .unwrap();
    assert_eq!(
        sandbox
            .send_mail(message())
            .await
            .unwrap()
            .response
            .as_deref(),
        Some("sandbox-test-mode")
    );
    let live = Mailgun::new(
        "rust-mailgun-fixture",
        options("rust-production.example.test"),
    )
    .unwrap();
    assert!(live.send_mail(message()).await.is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires SENDGRID_TEST_FROM to name a verified sender and uses provider-enforced sandbox mode"]
async fn sendgrid_live_sandbox_accepts_a_message_without_delivery() {
    let key = std::env::var("SENDGRID_API_KEY").expect("set the SendGrid sandbox credential");
    let sender = std::env::var("SENDGRID_TEST_FROM").expect("set a verified SendGrid sender");
    let provider = SendGrid::new(
        &key,
        SendGridOptions {
            sandbox: true,
            ..SendGridOptions::default()
        },
    )
    .unwrap();
    let response = provider
        .send_mail(Message {
            from: Address::Plain(sender),
            ..message()
        })
        .await
        .unwrap_or_else(|error| panic!("SendGrid sandbox validation failed: {error}"));
    assert_eq!(response.response.as_deref(), Some("200"));
    assert_eq!(response.accepted.len(), 1);
}

#[tokio::test]
#[ignore = "requires configured SendGrid credentials and calls only the scopes read API"]
async fn sendgrid_live_scope_read_accepts_configured_credential() {
    let provider = SendGrid::from_env()
        .unwrap_or_else(|_| panic!("SendGrid provider configuration unavailable"));
    provider
        .verify_send_scope()
        .await
        .unwrap_or_else(|error| panic!("SendGrid scope verification failed: {error}"));
}

#[tokio::test]
#[ignore = "requires a SendGrid sandbox account without an authenticated sender, and only submits a provider-sandbox fixture"]
async fn sendgrid_live_account_confirms_sender_catalogs_and_sandbox_refusal() {
    let key = std::env::var("SENDGRID_API_KEY").expect("set the SendGrid sandbox credential");
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .expect("build the sender catalog client");
    for path in ["verified_senders", "whitelabel/domains"] {
        let response = client
            .get(format!("https://api.sendgrid.com/v3/{path}"))
            .bearer_auth(&key)
            .query(&[("limit", 10)])
            .send()
            .await
            .unwrap_or_else(|_| panic!("SendGrid sender catalog unavailable"));
        assert_eq!(response.status(), StatusCode::OK);
        let result: Value = response
            .json()
            .await
            .unwrap_or_else(|_| panic!("invalid sender catalog"));
        let items = result
            .as_array()
            .or_else(|| result.get("results").and_then(Value::as_array));
        assert_eq!(
            items.map(Vec::len),
            Some(0),
            "expected the empty sandbox sender catalog"
        );
    }
    let provider = SendGrid::new(
        &key,
        SendGridOptions {
            sandbox: true,
            ..SendGridOptions::default()
        },
    )
    .unwrap();
    provider.verify_send_scope().await.unwrap();
    assert!(matches!(
        provider.send_mail(message()).await,
        Err(EmailError::AuthFailed)
    ));
}

#[tokio::test]
#[ignore = "requires configured Mailgun credentials and calls only the domain read API"]
async fn mailgun_live_domain_read_accepts_configured_credential() {
    let provider = Mailgun::from_env()
        .unwrap_or_else(|_| panic!("Mailgun provider configuration unavailable"));
    provider
        .verify_domain()
        .await
        .unwrap_or_else(|error| panic!("Mailgun domain verification failed: {error}"));
}

#[tokio::test]
#[ignore = "requires configured Mailgun credentials and explicit provider-enforced test mode"]
async fn mailgun_live_rust_sandbox_test_mode() {
    assert_eq!(std::env::var("MAILGUN_TEST_MODE").as_deref(), Ok("true"));
    let host = std::env::var("MAILGUN_API_HOST")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "https://api.mailgun.net".to_owned());
    let endpoint = if host.contains("://") {
        host
    } else {
        format!("https://{host}")
    };
    let endpoint = url::Url::parse(&endpoint).expect("configure an official Mailgun endpoint");
    assert!(
        endpoint.scheme() == "https"
            && endpoint.username().is_empty()
            && endpoint.password().is_none()
    );
    assert!(matches!(
        endpoint.host_str(),
        Some("api.mailgun.net" | "api.eu.mailgun.net")
    ));

    let provider = Mailgun::from_env().expect("configure the sandbox Mailgun domain and key");
    let domain = std::env::var("MAILGUN_DOMAIN").expect("configure the Mailgun domain");
    let mail = Message {
        from: Address::Plain(format!("rust-verification@{domain}")),
        ..message()
    };
    let recipient = mail.to.as_slice()[0].as_str().to_owned();
    assert!(recipient.starts_with("rust-") && recipient.ends_with("@example.test"));
    let result = provider
        .send_mail(mail)
        .await
        .expect("Mailgun test-mode request failed");
    assert_eq!(result.accepted.len(), 1);
    assert!(result.accepted[0] == recipient && result.rejected.is_empty());
    assert!(result.message_id.as_ref().is_some_and(|id| !id.is_empty()));
    if result.response.as_deref() == Some("sandbox-test-mode") {
        println!("Mailgun returned the scoped sandbox recipient restriction.");
    } else {
        println!("Mailgun accepted the isolated provider-enforced test-mode message.");
    }
}
