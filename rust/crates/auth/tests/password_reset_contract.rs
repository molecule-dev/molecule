use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::{
    database::{Cell, Database, Parameter},
    email::{EmailTransport, Message, SendFuture, SendResult},
};
use molecule_api_auth::{Auth, AuthConfig, PasswordResetEmail};
use molecule_api_email::{Security, Smtp, SmtpConfig};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use totp_rs::{Algorithm, Secret, TOTP};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[derive(Default)]
struct Inbox(Mutex<Vec<Message>>);

impl EmailTransport for Inbox {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        Box::pin(async move {
            let result = SendResult {
                accepted: message
                    .to
                    .as_slice()
                    .iter()
                    .map(|address| address.as_str().to_owned())
                    .collect(),
                rejected: Vec::new(),
                message_id: None,
                response: None,
            };
            self.0.lock().unwrap().push(message);
            Ok(result)
        })
    }
}

struct Fixture {
    app: Router,
    email: String,
    id: String,
    token: String,
    old_password: String,
}

async fn fixture(database: Arc<dyn Database>, transport: Arc<dyn EmailTransport>) -> Fixture {
    let mut signing_key = [0; 32];
    getrandom::fill(&mut signing_key).unwrap();
    let auth = Auth::new(database, &signing_key, AuthConfig::default())
        .await
        .unwrap();
    let disabled = auth.router();
    let email = format!("rust-reset-{}@example.test", Uuid::new_v4());
    let missing = request(
        &disabled,
        "POST",
        "/users/forgot-password",
        None,
        json!({"email":email}),
    )
    .await;
    assert_eq!(
        missing,
        (
            StatusCode::NOT_IMPLEMENTED,
            json!({
                "errorKey": "user.error.passwordResetUnavailable",
                "error": "Password reset is not available.",
            })
        )
    );
    let delivery = PasswordResetEmail::new(transport, Some("https://example.test"), None).unwrap();
    let app = auth.with_password_reset_email(delivery).router();
    let old_password = Uuid::new_v4().to_string();
    let (status, account) = request(
        &app,
        "POST",
        "/users",
        None,
        json!({
            "email": email, "password": old_password, "deviceName": "rust-reset-original",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let id = account["user"]["id"].as_str().unwrap().to_owned();
    let token = account["accessToken"].as_str().unwrap().to_owned();
    assert_eq!(
        request(
            &app,
            "POST",
            "/users/forgot-password",
            None,
            json!({"email":"rust-unknown@example.test"})
        )
        .await,
        (StatusCode::OK, json!({"success":true})),
    );
    assert_eq!(
        request(
            &app,
            "POST",
            "/users/forgot-password",
            None,
            json!({"email":email.to_ascii_uppercase()})
        )
        .await,
        (StatusCode::OK, json!({"success":true})),
    );
    Fixture {
        app,
        email,
        id,
        token,
        old_password,
    }
}

fn reset_link(message: &str, email: &str) -> String {
    let link = message
        .lines()
        .find_map(|line| line.strip_prefix("Reset your password at: "))
        .unwrap();
    let url = Url::parse(link).unwrap();
    assert_eq!(url.origin().ascii_serialization(), "https://example.test");
    assert_eq!(url.path(), "/reset-password");
    let pairs = url
        .query_pairs()
        .collect::<std::collections::BTreeMap<_, _>>();
    assert!(pairs["email"] == email);
    let token = pairs["token"].to_string();
    assert!(token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit()));
    token
}

async fn consume(database: &dyn Database, fixture: &Fixture, token: &str) {
    let digest = hex::encode(Sha256::digest(token.as_bytes()));
    let row = database
        .query(
            r#"SELECT "passwordResetToken" FROM "usersSecrets" WHERE id = $1"#,
            &[Parameter::Text(&fixture.id)],
        )
        .await
        .unwrap();
    assert!(row.rows[0]["passwordResetToken"] == Cell::Text(digest));
    let attempt = |password: String| {
        request(
            &fixture.app,
            "POST",
            "/users/reset-password",
            None,
            json!({"token":token,"password":password}),
        )
    };
    let expired = "2000-01-01T00:00:00Z";
    let fresh = chrono::Utc::now().to_rfc3339();
    let set_issue_time = |time: &str| {
        let id = fixture.id.clone();
        let time = time.to_owned();
        async move {
            database
                .query(
                    r#"UPDATE "usersSecrets" SET "passwordResetTokenAt" = $2 WHERE id = $1"#,
                    &[Parameter::Text(&id), Parameter::Text(&time)],
                )
                .await
                .unwrap();
        }
    };
    set_issue_time(expired).await;
    let rejected = attempt(Uuid::new_v4().to_string()).await;
    assert_eq!(rejected.0, StatusCode::UNAUTHORIZED);
    assert_eq!(rejected.1["errorKey"], "user.error.invalidToken");
    set_issue_time(&fresh).await;

    let first = Uuid::new_v4().to_string();
    let second = Uuid::new_v4().to_string();
    let (a, b) = tokio::join!(attempt(first.clone()), attempt(second.clone()));
    let winner = match (&a, &b) {
        ((StatusCode::OK, _), (StatusCode::UNAUTHORIZED, _)) => first,
        ((StatusCode::UNAUTHORIZED, _), (StatusCode::OK, _)) => second,
        _ => panic!("one concurrent reset must consume the token"),
    };
    let replay = attempt(Uuid::new_v4().to_string()).await;
    assert_eq!(replay.0, StatusCode::UNAUTHORIZED);
    assert_eq!(replay.1["errorKey"], "user.error.invalidToken");
    assert_eq!(
        request(
            &fixture.app,
            "GET",
            "/users/me",
            Some(&fixture.token),
            Value::Null
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED,
    );
    let sign_in = |password: &str| {
        request(
            &fixture.app,
            "POST",
            "/users/log-in",
            None,
            json!({"email":fixture.email, "password":password,"deviceName":"rust-reset-fresh"}),
        )
    };
    assert_eq!(
        sign_in(&fixture.old_password).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(sign_in(&winner).await.0, StatusCode::OK);
    database
        .query(
            "DELETE FROM users WHERE id = $1",
            &[Parameter::Text(&fixture.id)],
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn sqlite_password_reset_matches_public_shapes_and_consumes_links_once() {
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let inbox = Arc::new(Inbox::default());
    let fixture = fixture(database.clone(), inbox.clone()).await;
    let token = {
        let messages = inbox.0.lock().unwrap();
        assert_eq!(messages.len(), 1);
        let message = &messages[0];
        assert_eq!(message.subject, "Molecule - Password Reset");
        assert_eq!(message.from.as_str(), "no-reply@example.test");
        assert_eq!(
            message.subject_key.as_deref(),
            Some("user.email.passwordResetSubject")
        );
        reset_link(message.text.as_deref().unwrap(), &fixture.email)
    };
    consume(database.as_ref(), &fixture, &token).await;
    database.close().await;
}

#[tokio::test]
async fn reset_link_survives_totp_challenge_and_is_spent_on_successful_login() {
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let inbox = Arc::new(Inbox::default());
    let fixture = fixture(database.clone(), inbox.clone()).await;
    let token = reset_link(
        inbox.0.lock().unwrap()[0].text.as_deref().unwrap(),
        &fixture.email,
    );
    let path = format!("/users/{}/verify-two-factor", fixture.id);
    let (status, setup) = request(
        &fixture.app,
        "POST",
        &path,
        Some(&fixture.token),
        json!({"action":"setup"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let secret = Secret::Encoded(setup["secret"].as_str().unwrap().to_owned())
        .to_bytes()
        .unwrap();
    let totp = TOTP::new(
        Algorithm::SHA1,
        6,
        0,
        30,
        secret,
        None,
        fixture.email.clone(),
    )
    .unwrap();
    let code = totp.generate(chrono::Utc::now().timestamp() as u64);
    let (status, _) = request(
        &fixture.app,
        "POST",
        &path,
        Some(&fixture.token),
        json!({"action":"enable","token":code}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let login = |code: Option<String>| {
        request(
            &fixture.app,
            "POST",
            "/users/log-in",
            None,
            json!({"email":fixture.email,"passwordResetToken":token,"twoFactorToken":code}),
        )
    };
    assert_eq!(
        login(None).await,
        (
            StatusCode::PARTIAL_CONTENT,
            json!({"twoFactorRequired":true})
        )
    );
    let code = totp.generate(chrono::Utc::now().timestamp() as u64 + 30);
    let (status, result) = login(Some(code)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(result["accessToken"].as_str().is_some());
    let (status, result) = login(None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(result["errorKey"], "user.error.invalidCredentials");
    database.close().await;
}

#[tokio::test]
#[ignore = "requires isolated rust-* PostgreSQL and Mailpit SMTP/HTTP"]
async fn postgres_and_mailpit_deliver_password_reset_and_revoke_the_live_session() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set a disposable rust-* database URL");
    let url = Url::parse(&address).unwrap_or_else(|_| panic!("invalid PostgreSQL test URL"));
    assert!(url.path().starts_with("/rust-"));
    let port = |key| std::env::var(key).unwrap().parse::<u16>().unwrap();
    let smtp = Smtp::new(SmtpConfig {
        host: "127.0.0.1".into(),
        port: port("MOLECULE_TEST_SMTP_PORT"),
        security: Security::PlaintextLoopback,
        auth: None,
        timeout: Duration::from_secs(5),
    })
    .unwrap();
    let dashboard = port("MOLECULE_TEST_MAILPIT_PORT");
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let fixture = fixture(database.clone(), Arc::new(smtp)).await;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    let root = format!("http://127.0.0.1:{dashboard}/api/v1");
    let search: Value = client
        .get(format!("{root}/search"))
        .query(&[("query", format!("to:{}", fixture.email))])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let messages = search["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1);
    let id = messages[0]["ID"].as_str().unwrap();
    let message: Value = client
        .get(format!("{root}/message/{id}"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = reset_link(message["Text"].as_str().unwrap(), &fixture.email);
    client
        .delete(format!("{root}/messages"))
        .json(&json!({"IDs":[id]}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    consume(database.as_ref(), &fixture, &token).await;
    database.close().await;
}
