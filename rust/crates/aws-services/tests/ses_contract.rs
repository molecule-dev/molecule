use std::{io::Write, path::Path, process::Command, time::Duration};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use mail_parser::{MessageParser, MimeHeaders};
use molecule_api::{
    bond::Registry,
    email::{
        Address, Attachment, Content, EMAILS, EmailError, EmailTransport, Message, Recipients,
    },
    secrets::{Definitions, SecretValue},
};
use molecule_api_aws_services::{AwsCredentials, Config, Ses, register_ses_definitions};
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
async fn ses_default_chain_signs_with_environment_and_shared_profile_credentials() {
    const CHILD: &str = "MOLECULE_RUST_SES_DEFAULT_CHAIN_CASE";
    const PROFILE: &str = "rust-ses-shared-profile";
    const ENVIRONMENT: &str = "rust-ses-env-credentials";
    const MISSING: &str = "rust-ses-no-credentials";
    const SESSION: &str = "rust-ses-fixture-session";
    if let Ok(case) = std::env::var(CHILD) {
        let ses = Ses::from_env().expect("load a scoped SES transport without contacting AWS");
        let account = ses.account().await;
        if case == MISSING {
            assert_eq!(
                account,
                Err(molecule_api::http::HttpError::InvalidConfiguration)
            );
        } else {
            assert_eq!(account.unwrap().sending_enabled, Some(true));
        }
        return;
    }

    let (endpoint, mut calls, server) = fixture().await;
    let config = tempfile::tempdir().unwrap();
    let mut credentials = tempfile::NamedTempFile::new_in(config.path()).unwrap();
    writeln!(credentials, "[{PROFILE}]\naws_access_key_id = {PROFILE}\naws_secret_access_key = rust-ses-profile-fixture").unwrap();
    let cases = tokio::task::spawn_blocking(move || {
        [PROFILE, ENVIRONMENT, MISSING].map(|case| {
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "ses_default_chain_signs_with_environment_and_shared_profile_credentials",
                ])
                .env_clear()
                .env(CHILD, case)
                .env("AWS_SES_ENDPOINT", &endpoint)
                .env("AWS_SES_REGION", "us-east-1")
                .env("AWS_EC2_METADATA_DISABLED", "true")
                .env("AWS_CONFIG_FILE", config.path().join("config"))
                .env("AWS_SHARED_CREDENTIALS_FILE", credentials.path())
                .env(
                    "AWS_PROFILE",
                    if case == MISSING { MISSING } else { PROFILE },
                );
            if case == ENVIRONMENT {
                command
                    .env("AWS_ACCESS_KEY_ID", ENVIRONMENT)
                    .env("AWS_SECRET_ACCESS_KEY", "rust-ses-env-fixture")
                    .env("AWS_SESSION_TOKEN", SESSION);
            }
            command.output().unwrap().status.success()
        })
    })
    .await
    .unwrap();
    assert_eq!(cases, [true; 3], "SES default-chain fixture did not pass");
    for (key, token) in [(PROFILE, None), (ENVIRONMENT, Some(SESSION))] {
        let (path, method, headers, body) = calls.try_recv().unwrap();
        assert_eq!(path, "/wire/v2/email/account");
        assert_eq!(method, Method::GET);
        assert_eq!(body, Value::Null);
        let signature = headers[header::AUTHORIZATION].to_str().unwrap();
        assert!(signature.starts_with(&format!("AWS4-HMAC-SHA256 Credential={key}/")));
        assert!(signature.contains("/us-east-1/ses/aws4_request"));
        assert_eq!(
            headers
                .get("x-amz-security-token")
                .map(|value| value.to_str().unwrap()),
            token
        );
    }
    assert!(calls.try_recv().is_err());
    server.abort();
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
        Some("<rust-receipt@email.amazonses.com>")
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
#[ignore = "requires installing the exact published SES email provider"]
async fn ses_matches_the_published_provider_for_mime_and_delivery_envelopes() {
    let module = std::env::var_os("MOLECULE_TEST_SES_JS_MODULE")
        .expect("set the path to the published SES module");
    let (url, mut calls, server) = fixture().await;
    let provider = Ses::new(
        AwsCredentials {
            access_key_id: SecretValue::new("rust-aws-key-fixture"),
            secret_access_key: SecretValue::new("rust-signing-fixture"),
            session_token: None,
        },
        Config {
            endpoint: Some(url.clone()),
            ..Config::default()
        },
    )
    .unwrap();
    let native = provider
        .send_mail(message("rust-to@example.test"))
        .await
        .unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ses-reference.mjs");
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .arg(script)
            .arg(module)
            .arg(url)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        output.status.success(),
        "published SES email fixture failed"
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        json!(native)
    );

    for key in ["rust-aws-key-fixture", "rust-ses-published-fixture"] {
        let (path, method, headers, body) = calls.try_recv().unwrap();
        assert_eq!(path, "/wire/v2/email/outbound-emails");
        assert_eq!(method, Method::POST);
        assert_eq!(headers[header::CONTENT_TYPE], "application/json");
        assert!(
            headers[header::AUTHORIZATION]
                .to_str()
                .unwrap()
                .starts_with(&format!("AWS4-HMAC-SHA256 Credential={key}/"))
        );
        assert_eq!(
            body["FromEmailAddress"],
            "Rust Mail <rust-from@example.test>"
        );
        assert_eq!(body["Destination"]["ToAddresses"], json!(native.accepted));
        let mime = String::from_utf8(
            STANDARD
                .decode(body["Content"]["Raw"]["Data"].as_str().unwrap())
                .unwrap(),
        )
        .unwrap();
        for section in [
            "Subject: rust-mail-fixture\r\n",
            "To: rust-to@example.test\r\n",
            "Cc: rust-cc@example.test\r\n",
            "Reply-To: rust-reply@example.test\r\n",
            "Rust text fixture",
            "<p>Rust HTML fixture</p>",
            "rust-fixture.txt",
        ] {
            assert!(
                mime.contains(section),
                "MIME is missing the fixture section {section}"
            );
        }
        assert!(!mime.contains("rust-bcc@example.test"));
        let parsed = MessageParser::default().parse(mime.as_bytes()).unwrap();
        let mut attachments = parsed.attachments();
        let attachment = attachments.next().unwrap();
        assert_eq!(attachment.attachment_name(), Some("rust-fixture.txt"));
        assert_eq!(attachment.contents(), b"rust-attachment");
        assert!(attachments.next().is_none());
    }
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

#[tokio::test]
async fn ses_registers_secrets_formats_regional_message_ids_and_maps_errors() {
    let definitions = Definitions::default();
    register_ses_definitions(&definitions);
    for key in [
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SES_REGION",
    ] {
        let def = definitions
            .get(key)
            .unwrap_or_else(|| panic!("missing {key}"));
        assert!(def.required);
    }

    let router = Router::new().route(
        "/v2/email/outbound-emails",
        post(|Json(body): Json<Value>| async move {
            match body["Destination"]["ToAddresses"][0]
                .as_str()
                .unwrap_or_default()
            {
                "auth-fail@example.test" => StatusCode::FORBIDDEN.into_response(),
                "empty-id@example.test" => Json(json!({"MessageId": ""})).into_response(),
                "with-domain@example.test" => {
                    Json(json!({"MessageId": "abc@custom.amazonses.com"})).into_response()
                }
                _ => Json(json!({"MessageId": "regional-id"})).into_response(),
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let ses = Ses::new(
        AwsCredentials {
            access_key_id: SecretValue::new("rust-aws-key-fixture"),
            secret_access_key: SecretValue::new("rust-signing-secret"),
            session_token: None,
        },
        Config {
            region: "eu-west-1".to_owned(),
            endpoint: Some(endpoint),
            timeout: Duration::from_secs(3),
        },
    )
    .unwrap();

    // Non-us-east-1 regions format messageId with <id>@<region>.amazonses.com.
    let regional = ses
        .send_mail(message("regional@example.test"))
        .await
        .unwrap();
    assert_eq!(
        regional.message_id.as_deref(),
        Some("<regional-id@eu-west-1.amazonses.com>")
    );

    // Already-qualified MessageId keeps its domain intact.
    let qualified = ses
        .send_mail(message("with-domain@example.test"))
        .await
        .unwrap();
    assert_eq!(
        qualified.message_id.as_deref(),
        Some("<abc@custom.amazonses.com>")
    );

    // Empty MessageId fails with SendFailed, 403 maps to AuthFailed, subject newline maps to InvalidMessage.
    assert_eq!(
        ses.send_mail(message("empty-id@example.test")).await.err(),
        Some(EmailError::SendFailed)
    );
    assert_eq!(
        ses.send_mail(message("auth-fail@example.test")).await.err(),
        Some(EmailError::AuthFailed)
    );
    assert_eq!(
        ses.send_mail(Message {
            subject: "bad\nsubject".to_owned(),
            ..message("regional@example.test")
        })
        .await
        .err(),
        Some(EmailError::InvalidMessage)
    );

    // send_mail_with_headers forwards custom headers and with_default_credentials accepts explicit config.
    let mut custom_headers = HeaderMap::new();
    custom_headers.insert("in-reply-to", "<orig@example.test>".parse().unwrap());
    let with_hdr = ses
        .send_mail_with_headers(message("regional@example.test"), custom_headers)
        .await
        .unwrap();
    assert_eq!(
        with_hdr.message_id.as_deref(),
        Some("<regional-id@eu-west-1.amazonses.com>")
    );
    let default_chain = Ses::with_default_credentials(Config {
        region: "eu-west-1".to_owned(),
        endpoint: Some("http://127.0.0.1:9".to_owned()),
        timeout: Duration::from_secs(1),
    })
    .unwrap();
    let _ = default_chain.with_failure_tracking(std::sync::Arc::new(
        molecule_api::analytics::BondFailures::attached(&std::sync::Arc::new(Registry::default())),
    ));
    server.abort();
}
