use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri, header},
    response::IntoResponse,
    routing::post,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use ece::EcKeyComponents;
use molecule_api::{
    bond::Registry,
    push::{
        Notification, NotificationOptions, PushClient, PushError, PushProvider, SendOptions,
        Subscription, SubscriptionKeys, Urgency, VapidConfig, VapidKeys,
    },
};
use molecule_api_push_notifications_web_push::{EndpointPolicy, WebPush};
use p256::ecdsa::{Signature, VerifyingKey, signature::Verifier};
use serde_json::{Value, json};
use tokio::{net::TcpListener, task::JoinHandle};

const TIMEOUT: Duration = Duration::from_secs(5);

struct Receiver {
    origin: String,
    browser_key: EcKeyComponents,
    auth: [u8; 16],
    vapid_public: String,
    subject: String,
    requests: AtomicUsize,
}

struct Fixture {
    state: Arc<Receiver>,
    browser_public: String,
    server: JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Fixture {
    async fn start(vapid_public: String, subject: String) -> Self {
        let (key, auth) = ece::generate_keypair_and_auth_secret().expect("synthetic browser keys");
        let public = URL_SAFE_NO_PAD.encode(key.pub_as_raw().expect("browser public key"));
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("private push listener");
        let origin = format!(
            "http://{}",
            listener.local_addr().expect("private listener address")
        );
        let state = Arc::new(Receiver {
            origin,
            browser_key: key.raw_components().expect("synthetic browser private key"),
            auth,
            vapid_public,
            subject,
            requests: AtomicUsize::new(0),
        });
        let app = Router::new()
            .fallback(post(receive))
            .with_state(state.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, app)
                .await
                .expect("loopback push server");
        });
        Self {
            state,
            browser_public: public,
            server,
        }
    }

    fn subscription(&self, fixture: &str) -> Subscription {
        Subscription {
            endpoint: format!("{}/rust-fixture/{fixture}", self.state.origin),
            keys: SubscriptionKeys {
                p256dh: self.browser_public.clone(),
                auth: URL_SAFE_NO_PAD.encode(self.state.auth),
            },
        }
    }
}

fn notification() -> Notification {
    Notification {
        title: "rust-web-push-fixture".to_owned(),
        options: Some(NotificationOptions {
            body: Some("Synthetic encrypted notification".to_owned()),
            ..NotificationOptions::default()
        }),
    }
}

fn options() -> SendOptions {
    SendOptions {
        ttl: Some(90),
        urgency: Some(Urgency::High),
        topic: Some("rust-notification".to_owned()),
    }
}

async fn receive(
    State(state): State<Arc<Receiver>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    state.requests.fetch_add(1, Ordering::SeqCst);
    assert_eq!(headers["ttl"], "90");
    assert_eq!(headers["urgency"], "high");
    assert_eq!(headers["topic"], "rust-notification");
    assert_eq!(headers[header::CONTENT_ENCODING], "aes128gcm");
    assert_eq!(headers[header::CONTENT_TYPE], "application/octet-stream");
    let authorization = headers[header::AUTHORIZATION]
        .to_str()
        .expect("VAPID authorization header");
    let (jwt, public) = authorization
        .strip_prefix("vapid t=")
        .and_then(|value| value.split_once(", k="))
        .expect("RFC 8292 authorization format");
    assert!(public == state.vapid_public);
    let verifying_key = URL_SAFE_NO_PAD.decode(public).expect("encoded public key");
    let verifier = VerifyingKey::from_sec1_bytes(&verifying_key).expect("P-256 public key");
    let (message, signature) = jwt.rsplit_once('.').expect("JWT signature");
    let signature = URL_SAFE_NO_PAD
        .decode(signature)
        .expect("encoded JWT signature");
    let signature = Signature::from_slice(&signature).expect("ES256 signature");
    verifier
        .verify(message.as_bytes(), &signature)
        .expect("matches configured VAPID public key");
    let (header, claims) = message.split_once('.').expect("JWT claims");
    let header: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(header).expect("JWT header bytes"))
            .expect("JWT header");
    assert_eq!(header["alg"], "ES256");
    let claims: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).expect("claim bytes"))
            .expect("VAPID claims");
    assert!(claims["aud"].as_str() == Some(state.origin.as_str()));
    assert!(claims["sub"].as_str() == Some(state.subject.as_str()));
    let expiration = claims["exp"].as_i64().expect("expiry");
    let now = Utc::now().timestamp();
    assert!((now + 6 * 3600..=now + 24 * 3600).contains(&expiration));
    let plaintext =
        ece::decrypt(&state.browser_key, &state.auth, &body).expect("synthetic browser decrypts");
    let notification: Value = serde_json::from_slice(&plaintext).expect("browser JSON");
    assert_eq!(notification["title"], "rust-web-push-fixture");
    assert_eq!(
        notification["options"]["body"],
        "Synthetic encrypted notification"
    );
    match uri.path() {
        "/rust-fixture/accepted" => (
            StatusCode::CREATED,
            [(header::LOCATION, "/rust-fixture/delivery")],
            "rust-accepted",
        )
            .into_response(),
        "/rust-fixture/gone" => StatusCode::GONE.into_response(),
        "/rust-fixture/redirect" => (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, "/rust-fixture/accepted")],
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn vapid_push_signs_encrypts_and_preserves_batch_results() {
    let keys = WebPush::new(EndpointPolicy::default(), TIMEOUT)
        .expect("push provider")
        .generate_vapid_keys()
        .expect("generated VAPID pair");
    let fixture = Fixture::start(
        keys.public_key.clone(),
        "mailto:rust-notification@example.invalid".to_owned(),
    )
    .await;
    let endpoints = EndpointPolicy::default()
        .allow_origin(&fixture.state.origin)
        .expect("allow isolated origin");
    let provider = WebPush::new(endpoints, TIMEOUT).expect("push provider");
    provider
        .configure(Some(VapidConfig {
            email: "mailto:rust-notification@example.invalid".to_owned(),
            public_key: keys.public_key.clone(),
            private_key: keys.private_key.clone(),
        }))
        .expect("configure matching VAPID pair");
    assert!(provider.public_key().as_deref() == Some(keys.public_key.as_str()));
    let subscriptions = [
        fixture.subscription("accepted"),
        fixture.subscription("gone"),
        fixture.subscription("redirect"),
    ];
    let notification = notification();
    let options = options();
    let results = provider
        .send_many(&subscriptions, &notification, Some(&options))
        .await;
    assert_eq!(results.len(), 3);
    let success = results[0].outcome.as_ref().expect("accepted");
    assert_eq!(success.status_code, 201);
    assert_eq!(success.body, "rust-accepted");
    assert_eq!(success.headers["location"], "/rust-fixture/delivery");
    assert!(matches!(results[1].outcome, Err(error) if error.subscription_gone()));
    assert!(matches!(results[2].outcome, Err(PushError::Rejected(307))));
    assert_eq!(fixture.state.requests.load(Ordering::SeqCst), 3);
    if let Some(reference) = std::env::var_os("MOLECULE_TEST_WEB_PUSH_JS_FIXTURE") {
        assert_published_push_delivery(PathBuf::from(reference), &fixture, &keys).await;
    }
}

async fn assert_published_push_delivery(fixture_path: PathBuf, wire: &Fixture, keys: &VapidKeys) {
    let notice = notification();
    let input = json!({
        "vapid":{"email":"mailto:rust-notification@example.invalid",
            "publicKey":keys.public_key,"privateKey":keys.private_key},
        "subscriptionKeys":wire.subscription("accepted").keys,
        "notification":notice,
        "options":options(),
    });
    let report = tokio::task::spawn_blocking(move || {
        let mut child = Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("NODE_EXTRA_CA_CERTS", fixture_path.join("cert.pem"))
            .arg(fixture_path.join("reference.mjs"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        write!(child.stdin.take().unwrap(), "{input}").unwrap();
        child.wait_with_output().unwrap()
    })
    .await
    .unwrap();
    assert!(report.status.success(), "published Web Push fixture failed");
    let report: Value = serde_json::from_slice(&report.stdout).unwrap();
    assert_eq!(
        report["results"],
        json!([
            {"status":201,"location":"/rust-push/delivery","body":"rust-accepted"},
            {"status":410}, {"status":307}
        ])
    );
    let requests = report["requests"].as_array().unwrap();
    let mut paths = requests
        .iter()
        .map(|request| request["path"].as_str().unwrap())
        .collect::<Vec<_>>();
    paths.sort_unstable();
    assert_eq!(
        paths,
        [
            "/rust-push/accepted",
            "/rust-push/gone",
            "/rust-push/redirect"
        ]
    );
    for request in requests {
        assert_eq!(request["ttl"], "90");
        assert_eq!(request["urgency"], "high");
        assert_eq!(request["topic"], "rust-notification");
        assert_eq!(request["encoding"], "aes128gcm");
        assert_eq!(request["contentType"], "application/octet-stream");
        let ciphertext = URL_SAFE_NO_PAD
            .decode(request["ciphertext"].as_str().unwrap())
            .unwrap();
        let plaintext =
            ece::decrypt(&wire.state.browser_key, &wire.state.auth, &ciphertext).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&plaintext).unwrap(),
            json!(notice)
        );
    }
}

#[tokio::test]
async fn vapid_rejects_mismatched_keys_untrusted_origins_and_invalid_topics() {
    let provider = WebPush::new(EndpointPolicy::default(), TIMEOUT).expect("push provider");
    let a = provider.generate_vapid_keys().expect("fixture key");
    let b = provider
        .generate_vapid_keys()
        .expect("unrelated fixture key");
    assert_eq!(
        provider.configure(Some(VapidConfig {
            email: "rust-fixture@example.invalid".into(),
            public_key: a.public_key.clone(),
            private_key: b.private_key
        })),
        Err(PushError::InvalidInput)
    );
    let fixture = Fixture::start(
        a.public_key.clone(),
        "mailto:rust-fixture@example.invalid".to_owned(),
    )
    .await;
    let subscription = fixture.subscription("accepted");
    assert!(matches!(
        provider.send(&subscription, &notification(), None).await,
        Err(PushError::InvalidInput)
    ));
    let endpoints = EndpointPolicy::default()
        .allow_origin(&fixture.state.origin)
        .expect("allow explicit fixture");
    let provider = WebPush::new(endpoints, TIMEOUT).expect("push provider");
    provider
        .configure(Some(VapidConfig {
            email: "rust-fixture@example.invalid".into(),
            public_key: a.public_key,
            private_key: a.private_key,
        }))
        .expect("configure generated keys");
    let options = SendOptions {
        topic: Some("rust invalid topic".to_owned()),
        ..options()
    };
    assert!(matches!(
        provider
            .send(&subscription, &notification(), Some(&options))
            .await,
        Err(PushError::InvalidInput)
    ));
    assert_eq!(fixture.state.requests.load(Ordering::SeqCst), 0);
}

#[tokio::test]
#[ignore = "uses configured VAPID keys only with the isolated loopback push receiver"]
async fn configured_vapid_keys_sign_and_encrypt_to_isolated_receiver() {
    let public = std::env::var("VAPID_PUBLIC_KEY").expect("configured VAPID public key");
    let contact = std::env::var("VAPID_EMAIL").expect("configured VAPID contact");
    let subject = if contact.starts_with("mailto:") || contact.starts_with("https:") {
        contact
    } else {
        format!("mailto:{contact}")
    };
    let fixture = Fixture::start(public, subject).await;
    let endpoints = EndpointPolicy::default()
        .allow_origin(&fixture.state.origin)
        .expect("allow isolated origin");
    let provider = WebPush::new(endpoints, TIMEOUT).expect("push provider");
    let registry = Registry::default();
    let client = PushClient::new(&registry);
    client.set_provider(Arc::new(provider)).unwrap();
    client
        .configure(None)
        .expect("configured VAPID pair is valid");
    let configured = client
        .fetch_public_key()
        .await
        .expect("configured public key");
    assert!(configured.as_deref() == Some(fixture.state.vapid_public.as_str()));
    let result = client
        .send(
            &fixture.subscription("accepted"),
            &notification(),
            Some(&options()),
        )
        .await
        .expect("signed and encrypted push to loopback receiver");
    assert_eq!(result.status_code, 201);
    assert_eq!(fixture.state.requests.load(Ordering::SeqCst), 1);
}
