use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, Request, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use molecule_api::{
    http::{HttpClient, HttpError, RedirectMode, response_status_text},
    secrets::{Definitions, SecretValue},
};
use molecule_api_http_relay::{
    Config, DEFAULT_MAX_REDIRECTS, RELAY_CREDENTIAL_ENV, RELAY_URL_ENV, Relay, RelayErrorKind,
    authorization_for,
};
use serde_json::Value;

async fn fixture() -> (
    url::Url,
    Arc<Mutex<Vec<Value>>>,
    tokio::task::JoinHandle<()>,
) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let endpoint =
        Router::new()
            .route(
                "/api/egress-relay",
                post(
                    |State(seen): State<Arc<Mutex<Vec<Value>>>>,
                     headers: HeaderMap,
                     Json(request): Json<Value>| async move {
                        assert_eq!(
                            headers[header::AUTHORIZATION],
                            "Basic cnVzdC1maXh0dXJlOnNhbXBsZQ=="
                        );
                        let path = url::Url::parse(request["url"].as_str().unwrap()).unwrap();
                        seen.lock().unwrap().push(request);
                        match path.path() {
                        "/start" => (
                            [
                                ("x-relay-status", "302"),
                                ("location", "https://rust-external.example.test/end"),
                            ],
                            "",
                        )
                            .into_response(),
                        "/end" => (
                            [
                                ("x-relay-status", "201"),
                                ("content-type", "application/octet-stream"),
                                ("access-control-allow-origin", "*"),
                                ("x-source", "rust-fixture"),
                            ],
                            vec![4u8, 0, 2],
                        )
                            .into_response(),
                        "/outside" => (
                            [
                                ("x-relay-status", "307"),
                                ("location", "https://rust-outside.example.test/item"),
                            ],
                            "",
                        )
                            .into_response(),
                        "/denied" => (
                            StatusCode::FORBIDDEN,
                            [("x-relay-error", "1")],
                            r#"{"error":"Blocked by molecule egress policy: denied.example:443"}"#,
                        )
                            .into_response(),
                        "/head-ok" => (
                            [("x-relay-status", "200"), ("x-up", "yes"), ("set-cookie", "s=1")],
                            "ignored-body-for-head",
                        )
                            .into_response(),
                        "/status-204" => ([("x-relay-status", "204")], "").into_response(),
                        "/loop" => (
                            [
                                ("x-relay-status", "302"),
                                ("location", "https://rust-upstream.example.test/loop"),
                            ],
                            "",
                        )
                            .into_response(),
                        "/ftp-redirect" => (
                            [
                                ("x-relay-status", "302"),
                                ("location", "ftp://rust-upstream.example.test/file"),
                            ],
                            "",
                        )
                            .into_response(),
                        "/malformed" => (StatusCode::OK, "fixture missing status").into_response(),
                        _ => StatusCode::NOT_FOUND.into_response(),
                    }
                    },
                ),
            )
            .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = url::Url::parse(&format!(
        "http://{}/api/egress-relay",
        listener.local_addr().unwrap()
    ))
    .unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, endpoint).await.unwrap();
    });
    (base, seen, task)
}

fn client(relay_url: url::Url) -> Relay {
    Relay::new(
        Config {
            relay_url,
            destinations: vec![
                "https://rust-upstream.example.test".parse().unwrap(),
                "https://rust-external.example.test".parse().unwrap(),
            ],
            timeout: Duration::from_secs(2),
            max_redirects: 3,
        },
        &SecretValue::new("rust-fixture:sample"),
    )
    .unwrap()
}

#[tokio::test]
async fn relay_translates_the_wire_protocol_and_drops_credentials_across_configured_origins() {
    let (relay_url, seen, task) = fixture().await;
    let http = client(relay_url);
    let initial = Request::post("https://rust-upstream.example.test/start")
        .header("authorization", "fixture-user-bound")
        .header("cookie", "rust-session=fixture")
        .header("x-api-key", "rust-provider-fixture")
        .header("accept", "application/octet-stream")
        .header("connection", "x-local-only")
        .header("x-local-only", "unforwarded")
        .header("content-type", "application/octet-stream")
        .body(vec![0u8, 1, 2])
        .unwrap();
    let response = http.request(initial, None).await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.body(), &[4, 0, 2]);
    assert_eq!(response.headers()["x-source"], "rust-fixture");
    assert!(!response.headers().contains_key("x-relay-status"));
    assert!(
        !response
            .headers()
            .contains_key("access-control-allow-origin")
    );
    let requests = seen.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["method"], "POST");
    assert_eq!(requests[0]["bodyBase64"], "AAEC");
    assert_eq!(
        requests[0]["headers"]["authorization"],
        "fixture-user-bound"
    );
    assert!(requests[0]["headers"].get("x-local-only").is_none());
    assert!(requests[0]["headers"].get("x-api-key").is_some());
    assert_eq!(requests[1]["method"], "GET");
    assert!(requests[1].get("bodyBase64").is_none());
    assert!(requests[1]["headers"].get("authorization").is_none());
    assert!(requests[1]["headers"].get("cookie").is_none());
    assert!(requests[1]["headers"].get("x-api-key").is_none());
    assert_eq!(requests[1]["headers"]["accept"], "application/octet-stream");
    assert!(requests[1]["headers"].get("content-type").is_none());
    task.abort();
}

#[tokio::test]
async fn relay_rejects_unknown_destinations_and_preserves_refusal_classification() {
    let (relay_url, seen, task) = fixture().await;
    let http = client(relay_url);
    for (url, expected) in [
        (
            "https://rust-unconfigured.example.test/path",
            HttpError::InvalidRequest,
        ),
        (
            "https://rust-upstream.example.test/outside",
            HttpError::InvalidRequest,
        ),
        (
            "https://rust-upstream.example.test/denied",
            HttpError::Rejected(403),
        ),
        (
            "https://rust-upstream.example.test/malformed",
            HttpError::InvalidResponse,
        ),
    ] {
        assert_eq!(
            http.request(Request::get(url).body(Vec::new()).unwrap(), None)
                .await
                .unwrap_err(),
            expected
        );
    }
    assert_eq!(seen.lock().unwrap().len(), 3);
    task.abort();
}

#[tokio::test]
async fn relay_honors_redirect_modes_preserves_refusal_messages_registers_secrets_and_strips_set_cookie()
 {
    assert_eq!(RELAY_URL_ENV, "MOLECULE_EGRESS_RELAY_URL");
    assert_eq!(RELAY_CREDENTIAL_ENV, "MOLECULE_EGRESS_CREDENTIAL");
    assert_eq!(DEFAULT_MAX_REDIRECTS, 5);
    assert_eq!(
        authorization_for("Basic cnVzdC1maXh0dXJlOnNhbXBsZQ==").unwrap(),
        "Basic cnVzdC1maXh0dXJlOnNhbXBsZQ=="
    );
    assert_eq!(
        authorization_for("rust-fixture:sample").unwrap(),
        "Basic cnVzdC1maXh0dXJlOnNhbXBsZQ=="
    );

    let defs = Definitions::default();
    Relay::register_secrets(&defs);
    assert!(defs.get(RELAY_URL_ENV).is_some_and(|d| d.required));
    assert!(defs.get(RELAY_CREDENTIAL_ENV).is_some_and(|d| d.required));

    let (relay_url, seen, task) = fixture().await;
    let http = client(relay_url.clone()).with_bypass(|url| url.path() == "/bypassed");
    assert!(http.should_bypass(&relay_url));
    assert!(
        http.should_bypass(
            &"https://rust-upstream.example.test/bypassed"
                .parse()
                .unwrap()
        )
    );

    // RedirectMode::Manual returns the 302 directly without following
    let mut manual = Request::get("https://rust-upstream.example.test/start")
        .body(Vec::new())
        .unwrap();
    manual.extensions_mut().insert(RedirectMode::Manual);
    let manual_res = http.send_relayed(manual, None).await.unwrap();
    assert_eq!(manual_res.status(), StatusCode::FOUND);
    assert_eq!(response_status_text(&manual_res), "Found");
    assert_eq!(
        manual_res.headers()[header::LOCATION],
        "https://rust-external.example.test/end"
    );

    // RedirectMode::Error rejects on 302 without following
    let mut err_mode = Request::get("https://rust-upstream.example.test/start")
        .body(Vec::new())
        .unwrap();
    err_mode.extensions_mut().insert(RedirectMode::Error);
    let err = http.send_relayed(err_mode, None).await.unwrap_err();
    assert_eq!(err.kind, RelayErrorKind::Redirect);
    assert_eq!(err.code(), "RELAY_REDIRECT");

    // Verbatim refusal JSON error message preserved
    let denied = http
        .send_relayed(
            Request::get("https://rust-upstream.example.test/denied")
                .body(Vec::new())
                .unwrap(),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(denied.kind, RelayErrorKind::Refused);
    assert_eq!(denied.status, Some(403));
    assert_eq!(denied.code(), "RELAY_REFUSED");
    assert_eq!(
        denied.message,
        "Blocked by molecule egress policy: denied.example:443"
    );

    // Non-http redirect refused as Redirect error
    let ftp = http
        .send_relayed(
            Request::get("https://rust-upstream.example.test/ftp-redirect")
                .body(Vec::new())
                .unwrap(),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(ftp.kind, RelayErrorKind::Redirect);

    // Redirect loop refused as Redirect error
    let looped = http
        .send_relayed(
            Request::get("https://rust-upstream.example.test/loop")
                .body(Vec::new())
                .unwrap(),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(looped.kind, RelayErrorKind::Redirect);

    // HEAD and 204 return empty body and strip Set-Cookie
    let head = http
        .send_relayed(
            Request::head("https://rust-upstream.example.test/head-ok")
                .body(Vec::new())
                .unwrap(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(head.status(), StatusCode::OK);
    assert!(head.body().is_empty());
    assert!(!head.headers().contains_key(header::SET_COOKIE));
    assert_eq!(head.headers()["x-up"], "yes");

    let no_content = http
        .send_relayed(
            Request::get("https://rust-upstream.example.test/status-204")
                .body(Vec::new())
                .unwrap(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(no_content.status(), StatusCode::NO_CONTENT);
    assert!(no_content.body().is_empty());

    assert_eq!(seen.lock().unwrap().len(), 7);
    task.abort();
}
