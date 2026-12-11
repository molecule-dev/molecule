use std::{net::SocketAddr, pin::Pin, process::Command, sync::Arc, time::Duration};

use axum::{
    body::Bytes,
    http::{HeaderMap, HeaderValue, StatusCode, header},
};
use futures_util::{Stream, StreamExt};
use molecule_api_realtime::{
    Provider,
    sse::{Options, Sse},
    ws,
};
use reqwest::{Client, Method, Response, Url};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc, time::timeout};

const ROOM: &str = "rust-sse-room";
const ORIGIN: &str = "https://app.example.test";

#[tokio::test]
#[ignore = "requires the pinned published Molecule SSE provider"]
async fn sse_http_events_match_the_published_provider() {
    let provider = Sse::new(
        Options {
            keep_alive: Duration::from_millis(25),
            cors_origin: Some(HeaderValue::from_static(ORIGIN)),
            stream_headers: HeaderMap::from_iter([(
                header::HeaderName::from_static("x-rust-stream"),
                HeaderValue::from_static("fixture"),
            )]),
            ..Options::default()
        },
        ws::Options::default(),
    );
    let hub = provider.provider();
    hub.on_join_request(Arc::new(|request| {
        Box::pin(async move {
            Ok(request.auth["token"] == "rust-sse-fixture" && request.room == "rust-sse-allowed")
        })
    }));
    let (sender, mut received) = mpsc::unbounded_channel();
    hub.on_message(Arc::new(move |room, _, event, data| {
        sender.send(json!([room, event, data])).unwrap();
    }));
    let (peer_sender, mut remote_addresses) = mpsc::unbounded_channel();
    hub.on_connection(Arc::new(move |_, metadata| {
        peer_sender.send(metadata["remoteAddress"].clone()).unwrap();
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/rust-sse", listener.local_addr().unwrap());
    let router = provider.router("/rust-sse");
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let module = std::env::var_os("MOLECULE_TEST_SSE_JS_MODULE").unwrap();
    let result = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/sse-reference.mjs"
            ))
            .arg(module)
            .arg(endpoint)
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let expected: Value = serde_json::from_slice(&result.stdout).unwrap();
    let mut messages = Vec::new();
    while let Ok(message) = received.try_recv() {
        messages.push(message);
    }
    assert_eq!(json!(messages), expected["messages"]);
    assert_eq!(
        json!([remote_addresses.try_recv().unwrap()]),
        expected["remoteAddresses"]
    );
    assert!(remote_addresses.try_recv().is_err());
    hub.close().await;
    server.abort();
}

#[tokio::test]
async fn sse_stream_scopes_http_posts_to_the_connected_session_and_enforces_membership() {
    let provider = Sse::new(
        Options {
            cors_origin: Some(HeaderValue::from_static(ORIGIN)),
            ..Options::default()
        },
        ws::Options::default(),
    );
    let hub = provider.provider();
    hub.on_join_request(Arc::new(|request| {
        Box::pin(async move {
            let authenticated = request
                .headers
                .get(header::COOKIE)
                .and_then(|value| value.to_str().ok())
                == Some("rust-session=owner");
            let authorized = request.auth["ticket"] == "rust-valid"
                && request.auth["authorization"] == "Bearer rust-sse-owner";
            Ok(authenticated && authorized && request.room == ROOM)
        })
    }));
    let (tx, mut seen) = mpsc::unbounded_channel();
    hub.on_message(Arc::new(move |room, client, event, data| {
        tx.send((
            room.to_owned(),
            client.to_owned(),
            event.to_owned(),
            data.clone(),
        ))
        .unwrap();
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/rust-sse", listener.local_addr().unwrap());
    let router = provider.router("/rust-sse");
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let http = Client::builder().no_proxy().build().unwrap();

    let preflight = http
        .request(Method::OPTIONS, &endpoint)
        .header(header::ORIGIN, ORIGIN)
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        preflight.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        ORIGIN
    );
    assert_eq!(
        preflight.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS],
        "true"
    );

    let mut url = Url::parse(&endpoint).unwrap();
    url.query_pairs_mut()
        .append_pair("ticket", "rust-valid")
        .append_pair("room", &format!("{ROOM},{ROOM}"))
        .append_pair("rooms", "rust-sse-denied");
    let owner_response = http
        .get(url)
        .header(header::COOKIE, "rust-session=owner")
        .bearer_auth("rust-sse-owner")
        .send()
        .await
        .unwrap();
    assert_eq!(owner_response.status(), StatusCode::OK);
    assert_eq!(
        owner_response.headers()[header::CONTENT_TYPE],
        "text/event-stream"
    );
    assert_eq!(owner_response.headers()["x-accel-buffering"], "no");
    let mut owner = Subscription::new(owner_response);
    let (name, details) = owner.next().await;
    assert_eq!(name, "connected");
    let owner_id = details["clientId"].as_str().unwrap().to_owned();
    assert_eq!(
        owner.next().await,
        ("molecule:joined".into(), json!({"room":ROOM}))
    );
    assert_eq!(
        owner.next().await,
        (
            "molecule:presence".into(),
            json!({"room":ROOM,"presence":[{"clientId":owner_id}]})
        )
    );
    assert_eq!(
        owner.next().await,
        (
            "molecule:join-denied".into(),
            json!({"room":"rust-sse-denied","reason":"denied"})
        )
    );

    let outsider_response = http
        .get(&endpoint)
        .header(header::COOKIE, "rust-session=outsider")
        .send()
        .await
        .unwrap();
    let mut outsider = Subscription::new(outsider_response);
    let (name, details) = outsider.next().await;
    assert_eq!(name, "connected");
    let outsider_id = details["clientId"].as_str().unwrap();
    let message = json!({"clientId":owner_id,"event":"molecule:room-send","data":{"room":ROOM,"event":"rust-comment","data":{"content":"fixture"}}});
    let stolen = http
        .post(&endpoint)
        .header(header::COOKIE, "rust-session=outsider")
        .json(&message)
        .send()
        .await
        .unwrap();
    assert_eq!(stolen.status(), StatusCode::NOT_FOUND);
    let denied=http.post(&endpoint).header(header::COOKIE,"rust-session=outsider").json(&json!({
        "clientId": outsider_id,"event":"molecule:room-send","data":{"room":ROOM,"event":"rust-forged"}
    })).send().await.unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert!(seen.try_recv().is_err());

    let sent = as_owner(http.post(&endpoint))
        .json(&message)
        .send()
        .await
        .unwrap();
    assert_eq!(sent.status(), StatusCode::OK);
    assert_eq!(sent.json::<Value>().await.unwrap(), json!({"ok":true}));
    let emitted = timeout(Duration::from_secs(2), seen.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        emitted,
        (
            ROOM.into(),
            owner_id.clone(),
            "rust-comment".into(),
            json!({"content":"fixture"})
        )
    );
    hub.broadcast(ROOM, "rust-broadcast", json!(123))
        .await
        .unwrap();
    assert_eq!(owner.next().await, ("rust-broadcast".into(), json!(123)));
    let left = as_owner(http.post(&endpoint))
        .json(&json!({"clientId":owner_id,"event":"molecule:leave","data":{"room":ROOM}}))
        .send()
        .await
        .unwrap();
    assert_eq!(left.status(), StatusCode::ACCEPTED);
    assert_eq!(
        owner.next().await,
        ("molecule:left".into(), json!({"room":ROOM}))
    );
    assert!(hub.get_presence(ROOM).await.is_err());
    hub.close().await;
    server.abort();
}

fn as_owner(request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    request
        .header(header::COOKIE, "rust-session=owner")
        .bearer_auth("rust-sse-owner")
}

type BodyStream = Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send>>;

struct Subscription {
    body: BodyStream,
    buffer: Vec<u8>,
}

impl Subscription {
    fn new(response: Response) -> Self {
        Self {
            body: Box::pin(response.bytes_stream()),
            buffer: Vec::new(),
        }
    }

    async fn next(&mut self) -> (String, Value) {
        timeout(Duration::from_secs(3), async {
            loop {
                if let Some(boundary) = self.buffer.windows(2).position(|bytes| bytes == b"\n\n") {
                    let encoded: Vec<_> = self.buffer.drain(..boundary + 2).collect();
                    let event = String::from_utf8(encoded).unwrap();
                    if let Some(name) = event.lines().find_map(|line| line.strip_prefix("event:")) {
                        let data = event
                            .lines()
                            .find_map(|line| line.strip_prefix("data:"))
                            .unwrap();
                        return (
                            name.trim().into(),
                            serde_json::from_str(data.trim()).unwrap(),
                        );
                    }
                } else {
                    let chunk = self.body.next().await.unwrap().unwrap();
                    self.buffer.extend_from_slice(&chunk);
                }
            }
        })
        .await
        .unwrap()
    }
}
