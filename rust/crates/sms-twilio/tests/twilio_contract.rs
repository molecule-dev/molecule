use std::collections::BTreeMap;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use molecule_api::{
    secrets::{ConfigNotConfigured, Definitions},
    sms::{Message, SendOptions, SmsError, SmsProvider, Status},
};
use molecule_api_sms_twilio::{Options, Twilio};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};
use url::form_urlencoded;
use uuid::Uuid;

const PROVIDER_STATUS: [(&str, Status); 11] = [
    ("queued", Status::Queued),
    ("accepted", Status::Queued),
    ("scheduled", Status::Queued),
    ("sending", Status::Sent),
    ("sent", Status::Sent),
    ("delivered", Status::Delivered),
    ("read", Status::Delivered),
    ("failed", Status::Failed),
    ("undelivered", Status::Failed),
    ("canceled", Status::Failed),
    ("rust-unknown-state", Status::Queued),
];

async fn reply(
    State(observed): State<mpsc::UnboundedSender<(HeaderMap, BTreeMap<String, String>)>>,
    headers: HeaderMap,
    body: String,
) -> (StatusCode, Json<Value>) {
    let fields = form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect::<BTreeMap<_, _>>();
    let message = fields["Body"].clone();
    let state = if message == "rust canceled fixture" {
        "canceled"
    } else {
        "scheduled"
    };
    let to = fields["To"].clone();
    observed.send((headers, fields)).unwrap();
    if message == "rust refused fixture" {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"message":"rust rejected fixture"})),
        );
    }
    (
        StatusCode::CREATED,
        Json(json!({"sid":"rust-message","status":state,"to":to})),
    )
}

async fn message_status(Path(id): Path<String>) -> (StatusCode, Json<Value>) {
    let identifier = id.trim_end_matches(".json");
    let status = match identifier {
        "rust-delivered" => "read",
        "rust-failed" => "undelivered",
        id => id.strip_prefix("rust-state-").unwrap_or_default(),
    };
    if status.is_empty() {
        return (StatusCode::NOT_FOUND, Json(json!({})));
    }
    (
        StatusCode::OK,
        Json(
            json!({"sid":id.trim_end_matches(".json"),"status":status,"date_updated":"Wed, 24 Aug 2016 18:01:14 +0000","error_message":if status=="undelivered" {Some("rust failure")} else {None}}),
        ),
    )
}

async fn sender_numbers(Query(query): Query<BTreeMap<String, String>>) -> Json<Value> {
    assert!(
        query
            .get("PhoneNumber")
            .is_some_and(|number| number.starts_with("rust-"))
    );
    Json(json!({"incoming_phone_numbers":[
        {"account_sid":"rust-account","phone_number":"rust-from","capabilities":{"sms":true}},
        {"account_sid":"rust-different-account","phone_number":"rust-not-owned","capabilities":{"sms":true}}
    ]}))
}

#[tokio::test]
async fn twilio_encodes_scheduling_and_callback_options_and_normalizes_delivery() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route(
            "/2010-04-01/Accounts/rust-account/Messages.json",
            post(reply),
        )
        .route(
            "/2010-04-01/Accounts/rust-account/Messages/{id}",
            get(message_status),
        )
        .route(
            "/2010-04-01/Accounts/rust-account/IncomingPhoneNumbers.json",
            get(sender_numbers),
        )
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Twilio::new(
        Some("rust-account"),
        Some("rust-sms-fixture"),
        Options {
            base_url: base_url.clone(),
            from: Some("rust-from".to_owned()),
            ..Options::default()
        },
    )
    .unwrap();
    let when = "2026-03-07T23:00:00.456Z".parse::<DateTime<Utc>>().unwrap();
    let options = SendOptions {
        from: Some("rust-override".to_owned()),
        scheduled_at: Some(when),
        callback_url: Some("https://example.test/rust-callback".to_owned()),
    };
    let result = provider
        .send("rust-destination", "rust + test", Some(&options))
        .await
        .unwrap();
    assert_eq!(result.status, Status::Queued);
    let (headers, fields) = requests.try_recv().unwrap();
    assert_eq!(headers["content-type"], "application/x-www-form-urlencoded");
    assert_eq!(fields["To"], "rust-destination");
    assert_eq!(fields["From"], "rust-override");
    assert_eq!(fields["Body"], "rust + test");
    assert_eq!(fields["SendAt"], "2026-03-07T23:00:00Z");
    assert_eq!(fields["ScheduleType"], "fixed");
    assert_eq!(
        fields["StatusCallback"],
        "https://example.test/rust-callback"
    );
    let results = provider
        .send_bulk(&[
            Message {
                to: "rust-refused".into(),
                message: "rust refused fixture".into(),
                options: None,
            },
            Message {
                to: "rust-first".to_owned(),
                message: "rust works".to_owned(),
                options: Some(SendOptions {
                    callback_url: Some(String::new()),
                    ..SendOptions::default()
                }),
            },
            Message {
                to: "rust-second".to_owned(),
                message: "rust canceled fixture".to_owned(),
                options: None,
            },
        ])
        .await
        .unwrap();
    assert_eq!(
        (results.total, results.successful, results.failed),
        (3, 1, 2)
    );
    assert_eq!(results.results[0].status, Status::Failed);
    assert!(results.results[0].id.is_empty());
    assert_eq!(results.results[1].status, Status::Queued);
    assert_eq!(results.results[2].status, Status::Failed);
    let (_, refused) = requests.try_recv().unwrap();
    assert_eq!(refused["To"], "rust-refused");
    let (_, first) = requests.try_recv().unwrap();
    assert!(!first.contains_key("StatusCallback"));
    let success = provider.status("rust-delivered").await.unwrap();
    assert_eq!(success.status, Status::Delivered);
    assert!(success.delivered_at.is_some());
    let failed = provider.status("rust-failed").await.unwrap();
    assert_eq!(failed.status, Status::Failed);
    assert!(failed.delivered_at.is_none());
    assert_eq!(failed.error.as_deref(), Some("rust failure"));
    assert!(provider.status("rust-missing").await.is_err());
    for (twilio, expected) in PROVIDER_STATUS {
        let observed = provider
            .status(&format!("rust-state-{twilio}"))
            .await
            .unwrap();
        assert_eq!(observed.status, expected);
        assert_eq!(
            observed.delivered_at.is_some(),
            expected == Status::Delivered
        );
    }
    provider.verify_sender().await.unwrap();
    let another_account = Twilio::new(
        Some("rust-account"),
        Some("rust-sms-fixture"),
        Options {
            base_url,
            from: Some("rust-not-owned".into()),
            ..Options::default()
        },
    )
    .unwrap();
    assert_eq!(
        another_account.verify_sender().await,
        Err(SmsError::Unavailable)
    );
    server.abort();
}

#[tokio::test]
async fn twilio_registers_credentials_and_defers_missing_settings_to_first_use() {
    let definitions = Definitions::default();
    Twilio::register_definitions(&definitions);
    let required = |key| SmsError::NotConfigured(ConfigNotConfigured::new(key, Some("Twilio SMS")));
    for (key, help) in [
        ("TWILIO_ACCOUNT_SID", "https://console.twilio.com/"),
        ("TWILIO_AUTH_TOKEN", "https://console.twilio.com/"),
        (
            "TWILIO_FROM_NUMBER",
            "https://console.twilio.com/us1/develop/phone-numbers/manage/incoming",
        ),
    ] {
        let definition = definitions.get(key).unwrap();
        assert!(definition.required);
        assert_eq!(definition.help_url.as_deref(), Some(help));
        assert!(definition.default.is_none());
    }
    let absent = Twilio::new(None, None, Options::default()).unwrap();
    assert_eq!(
        absent.status("rust-sms").await.unwrap_err(),
        required("TWILIO_ACCOUNT_SID")
    );
    let missing_token = Twilio::new(Some("rust-account"), None, Options::default()).unwrap();
    assert_eq!(
        missing_token.status("rust-sms").await.unwrap_err(),
        required("TWILIO_AUTH_TOKEN")
    );
    let missing_sender = Twilio::new(
        Some("rust-account"),
        Some("rust-fixture"),
        Options::default(),
    )
    .unwrap();
    assert_eq!(
        missing_sender
            .send("rust-destination", "rust-fixture", None)
            .await
            .unwrap_err(),
        required("TWILIO_FROM_NUMBER")
    );
}

#[tokio::test]
#[ignore = "requires configured Twilio credentials and calls only the read-only Account API"]
async fn twilio_live_account_read_accepts_configured_credential() {
    let provider =
        Twilio::from_env().unwrap_or_else(|_| panic!("Twilio provider configuration unavailable"));
    provider
        .verify_account()
        .await
        .unwrap_or_else(|error| panic!("Twilio account verification failed: {error}"));
}

#[tokio::test]
#[ignore = "uses configured Twilio credentials to GET a synthetic message SID without sending SMS"]
async fn twilio_live_status_returns_unknown_for_a_synthetic_message_sid() {
    let provider =
        Twilio::from_env().unwrap_or_else(|_| panic!("Twilio provider configuration unavailable"));
    provider
        .verify_account()
        .await
        .expect("configured Twilio account must respond");
    // The API accepts only an SM-prefixed SID. This fresh value has no stored message.
    let sid = format!("SM{}", Uuid::new_v4().simple());
    assert!(matches!(
        provider.status(&sid).await,
        Err(SmsError::UnknownMessage)
    ));
}

#[tokio::test]
#[ignore = "requires configured Twilio account credentials and verifies the default sender read-only"]
async fn twilio_live_verifies_the_configured_sms_sender() {
    let provider =
        Twilio::from_env().unwrap_or_else(|_| panic!("Twilio provider configuration unavailable"));
    provider
        .verify_sender()
        .await
        .unwrap_or_else(|error| panic!("Twilio could not verify the configured sender: {error}"));
}
