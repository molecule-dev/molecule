use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{Router, routing::get};
use futures_util::{SinkExt, StreamExt};
use molecule_api_realtime::{Provider, RealtimeError, RoomOptions};
use molecule_api_realtime_socketio::{Config, SocketRealtime};
use serde_json::{Value, json};
use tokio::{
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[tokio::test]
async fn socketio_axum_protocol_authors_guards_rooms_presence_and_management() {
    let (provider, address) = server().await;
    let (mut allowed, client_id) = connect(address, "rust-allowed").await;
    let (mut denied, denied_id) = connect(address, "rust-fallback").await;

    send(&mut denied, "molecule:join", json!({"room":"rust-private"})).await;
    assert_eq!(
        event(&mut denied, "molecule:join-denied").await,
        json!({"room":"rust-private","reason":"denied"})
    );
    assert_eq!(
        provider.get_presence("rust-private").await,
        Err(RealtimeError::RoomNotFound)
    );
    send(
        &mut allowed,
        "molecule:join",
        json!({"room":"rust-private"}),
    )
    .await;
    assert_eq!(
        event(&mut allowed, "molecule:joined").await,
        json!({"room":"rust-private"})
    );
    assert_eq!(
        event(&mut allowed, "molecule:presence").await["presence"][0]["clientId"],
        client_id
    );
    provider
        .broadcast("rust-private", "news", json!({"number":7}))
        .await
        .unwrap();
    provider
        .send_to(&denied_id, "sentinel", json!({}))
        .await
        .unwrap();
    assert_eq!(event(&mut allowed, "news").await["number"], 7);
    assert_eq!(next_event(&mut denied).await.0, "sentinel");

    let seen = Arc::new(Mutex::new(None));
    let callback = seen.clone();
    provider.on_message(Arc::new(move |room, client, event, data| {
        *callback.lock().unwrap() = Some((
            room.to_owned(),
            client.to_owned(),
            event.to_owned(),
            data.clone(),
        ));
    }));
    send(
        &mut allowed,
        "molecule:room-send",
        json!({"room":"rust-private","event":"chat","data":{"text":"hello"}}),
    )
    .await;
    timeout(Duration::from_secs(3), async {
        while seen.lock().unwrap().is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(seen.lock().unwrap().as_ref().unwrap().2, "chat");

    let managed = provider
        .create_room(
            "rust-managed".into(),
            RoomOptions {
                max_clients: Some(1),
                ..RoomOptions::default()
            },
        )
        .await
        .unwrap();
    provider.join_room(&managed.id, &client_id).await.unwrap();
    assert_eq!(
        provider.join_room(&managed.id, &denied_id).await,
        Err(RealtimeError::RoomFull)
    );
    provider
        .broadcast(&managed.id, "managed", json!({"value":true}))
        .await
        .unwrap();
    assert_eq!(event(&mut allowed, "managed").await["value"], true);
    provider.leave_room(&managed.id, &client_id).await.unwrap();
    assert_eq!(
        provider.get_presence(&managed.id).await,
        Err(RealtimeError::RoomNotFound)
    );

    send(
        &mut allowed,
        "molecule:leave",
        json!({"room":"rust-private"}),
    )
    .await;
    assert_eq!(
        event(&mut allowed, "molecule:left").await,
        json!({"room":"rust-private"})
    );
    assert_eq!(
        provider.get_presence("rust-private").await,
        Err(RealtimeError::RoomNotFound)
    );
    provider.close().await;
}

#[tokio::test]
#[ignore = "requires the repository-pinned socket.io-client npm package"]
async fn socketio_live_javascript_client_connects_to_axum_and_receives_guarded_fanout() {
    let package = std::env::var_os("MOLECULE_TEST_SOCKETIO_CLIENT")
        .expect("configure the pinned socket.io-client package directory");
    let (provider, address) = server().await;
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/socketio-client.mjs");
    let mut command = tokio::process::Command::new("node");
    command.env_clear();
    if let Some(path) = std::env::var_os("PATH") {
        command.env("PATH", path);
    }
    let status = command
        .arg(file)
        .arg(package)
        .arg(address.to_string())
        .status()
        .await
        .unwrap();
    assert!(status.success());
    provider.close().await;
}

async fn server() -> (Arc<SocketRealtime>, std::net::SocketAddr) {
    let (layer, provider) = SocketRealtime::new(Config::default()).unwrap();
    let provider = Arc::new(provider);
    provider.on_join_request(Arc::new(|request| {
        Box::pin(async move {
            Ok(request.room != "rust-private"
                || request.auth.get("membership") == Some(&json!("rust-allowed")))
        })
    }));
    let publish = Arc::downgrade(&provider);
    provider.on_message(Arc::new(move |room, _, event, data| {
        let Some(provider) = publish.upgrade() else {
            return;
        };
        let room = room.to_owned();
        let event = event.to_owned();
        let data = data.clone();
        tokio::spawn(async move {
            provider.broadcast(&room, &event, data).await.unwrap();
        });
    }));
    let app = Router::new()
        .route("/health", get(|| async { "ok" }))
        .layer(layer);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (provider, address)
}

async fn connect(address: std::net::SocketAddr, membership: &str) -> (Client, String) {
    let (mut socket, _) = connect_async(format!(
        "ws://{address}/socket.io/?EIO=4&transport=websocket"
    ))
    .await
    .unwrap();
    assert!(frame(&mut socket).await.starts_with('0'));
    socket
        .send(Message::Text(
            format!("40{}", json!({"membership": membership})).into(),
        ))
        .await
        .unwrap();
    let reply = frame(&mut socket).await;
    let body: Value = serde_json::from_str(reply.strip_prefix("40").unwrap()).unwrap();
    (socket, body["sid"].as_str().unwrap().into())
}

async fn send(socket: &mut Client, event: &str, data: Value) {
    socket
        .send(Message::Text(format!("42{}", json!([event, data])).into()))
        .await
        .unwrap();
}

async fn frame(socket: &mut Client) -> String {
    timeout(Duration::from_secs(3), async {
        loop {
            let message = socket.next().await.unwrap().unwrap();
            if let Message::Text(message) = message {
                if message == "2" {
                    socket.send(Message::Text("3".into())).await.unwrap();
                } else {
                    return message.to_string();
                }
            }
        }
    })
    .await
    .unwrap()
}

async fn next_event(socket: &mut Client) -> (String, Value) {
    let raw = frame(socket).await;
    let event: Value = serde_json::from_str(raw.strip_prefix("42").unwrap()).unwrap();
    (event[0].as_str().unwrap().into(), event[1].clone())
}

async fn event(socket: &mut Client, name: &str) -> Value {
    timeout(Duration::from_secs(3), async {
        loop {
            let (event, data) = next_event(socket).await;
            if event == name {
                return data;
            }
        }
    })
    .await
    .unwrap()
}
