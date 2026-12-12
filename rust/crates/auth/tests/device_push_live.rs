use std::{sync::Arc, time::Duration};

use axum::Extension;
use molecule_api::{
    bond::Registry,
    push::{PUSH, PushProvider},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_push_notifications_web_push::{EndpointPolicy, WebPush};
use molecule_api_sqlx::{FailureReporter, Sqlite};
use serde_json::Value;
use tokio::net::TcpListener;

#[tokio::test]
#[ignore = "uses the configured VAPID key pair on a loopback-only Axum route"]
async fn configured_vapid_device_route_returns_only_the_public_key() {
    let public = std::env::var("VAPID_PUBLIC_KEY").expect("configured public key binding");
    let timeout = Duration::from_secs(5);
    let provider = Arc::new(WebPush::new(EndpointPolicy::default(), timeout).unwrap());
    provider
        .configure(None)
        .expect("configured VAPID signing pair");
    let bonds = Arc::new(Registry::default());
    bonds.bond(PUSH, provider);

    let mut signing_key = [0; 32];
    getrandom::fill(&mut signing_key).unwrap();
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let auth = Auth::new(Arc::new(db), &signing_key, AuthConfig::default())
        .await
        .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!(
        "http://{}/devices/push/public-key",
        listener.local_addr().unwrap()
    );
    let server = tokio::spawn(async move {
        axum::serve(listener, auth.router().layer(Extension(bonds)))
            .await
            .unwrap();
    });

    let reply = reqwest::Client::builder()
        .no_proxy()
        .timeout(timeout)
        .build()
        .unwrap()
        .get(endpoint)
        .send()
        .await
        .unwrap();
    assert_eq!(reply.status(), 200);
    let body: Value = reply
        .json()
        .await
        .expect("public-key response contains JSON");
    assert!(body.as_object().is_some_and(|fields| fields.len() == 1));
    assert!(
        body["publicKey"].as_str() == Some(public.as_str()),
        "configured public key did not match the response"
    );
    server.abort();
}
