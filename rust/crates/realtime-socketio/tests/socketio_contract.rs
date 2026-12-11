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

#[tokio::test]
async fn socketio_guards_presence_idempotence_disconnect_and_app_events_match_contract() {
    use molecule_api_realtime_socketio::{create_provider, resolve_port};

    assert_eq!(resolve_port(Some(4567)), 4567);

    let (layer, provider) = create_provider(Config {
        namespace: "/".into(),
        application_events: vec!["cursor".into()],
    })
    .unwrap();
    let provider = Arc::new(provider);
    assert!(provider.supports_join_guards());

    let connected = Arc::new(Mutex::new(Vec::<String>::new()));
    let disconnected = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let messages = Arc::new(Mutex::new(Vec::<(String, String, String, Value)>::new()));
    {
        let c = Arc::clone(&connected);
        provider.on_connection(Arc::new(move |id, _meta| {
            c.lock().unwrap().push(id.to_owned());
        }));
        let d = Arc::clone(&disconnected);
        provider.on_disconnection(Arc::new(move |id, reason| {
            d.lock().unwrap().push((id.to_owned(), reason.to_owned()));
        }));
        let m = Arc::clone(&messages);
        provider.on_message(Arc::new(move |room, client, ev, data| {
            m.lock().unwrap().push((
                room.to_owned(),
                client.to_owned(),
                ev.to_owned(),
                data.clone(),
            ));
        }));
    }

    // Two guards (AND semantics + erroring guard -> "guard error")
    provider.on_join_request(Arc::new(|req| {
        Box::pin(async move {
            if req.room == "boom" {
                return Err(RealtimeError::InvalidInput);
            }
            Ok(true)
        })
    }));
    provider.on_join_request(Arc::new(|req| {
        Box::pin(async move {
            Ok(req.room != "vip" || req.auth.get("membership") == Some(&json!("vip")))
        })
    }));

    let app = Router::new()
        .route("/health", get(|| async { "ok" }))
        .layer(layer);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let (mut alice, alice_id) = connect(address, "vip").await;
    let (mut bob, bob_id) = connect(address, "guest").await;

    // Invalid payload & throwing guard
    send(&mut alice, "molecule:join", json!({})).await;
    assert_eq!(
        event(&mut alice, "molecule:join-denied").await,
        json!({ "room": "", "reason": "invalid payload" })
    );
    send(&mut alice, "molecule:join", json!({ "room": "boom" })).await;
    assert_eq!(
        event(&mut alice, "molecule:join-denied").await,
        json!({ "room": "boom", "reason": "guard error" })
    );
    send(&mut bob, "molecule:join", json!({ "room": "vip" })).await;
    assert_eq!(
        event(&mut bob, "molecule:join-denied").await,
        json!({ "room": "vip", "reason": "denied" })
    );

    // Multi-client join & presence fanout + idempotent re-join
    send(&mut alice, "molecule:join", json!({ "room": "lobby" })).await;
    assert_eq!(
        event(&mut alice, "molecule:joined").await,
        json!({ "room": "lobby" })
    );
    let p1 = event(&mut alice, "molecule:presence").await;
    assert_eq!(p1["presence"].as_array().unwrap().len(), 1);

    // Re-join acks molecule:joined without duplicating presence
    send(&mut alice, "molecule:join", json!({ "room": "lobby" })).await;
    assert_eq!(
        event(&mut alice, "molecule:joined").await,
        json!({ "room": "lobby" })
    );

    send(&mut bob, "molecule:join", json!({ "room": "lobby" })).await;
    assert_eq!(
        event(&mut bob, "molecule:joined").await,
        json!({ "room": "lobby" })
    );
    let p2_alice = event(&mut alice, "molecule:presence").await;
    assert_eq!(p2_alice["presence"].as_array().unwrap().len(), 2);
    let p2_bob = event(&mut bob, "molecule:presence").await;
    assert_eq!(p2_bob["presence"].as_array().unwrap().len(), 2);

    // Unjoined room-send ignored; application_event dispatches to joined rooms
    send(
        &mut bob,
        "molecule:room-send",
        json!({ "room": "unjoined", "event": "chat", "data": 1 }),
    )
    .await;
    send(&mut bob, "cursor", json!({ "x": 42 })).await;
    timeout(Duration::from_secs(3), async {
        while messages.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    {
        let m = messages.lock().unwrap();
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].0, "lobby");
        assert_eq!(m[0].1, bob_id);
        assert_eq!(m[0].2, "cursor");
        assert_eq!(m[0].3, json!({ "x": 42 }));
    }

    // Persistent managed room survives leave_room; get_rooms returns both managed and protocol rooms
    let persistent = provider
        .create_room(
            "docs".into(),
            RoomOptions {
                persistent: true,
                ..RoomOptions::default()
            },
        )
        .await
        .unwrap();
    provider.join_room(&persistent.id, &alice_id).await.unwrap();
    let all_rooms = provider.get_rooms().await.unwrap();
    assert!(all_rooms.iter().any(|r| r.id == persistent.id));
    assert!(
        all_rooms
            .iter()
            .any(|r| r.id == "lobby" && r.name == "lobby")
    );
    provider
        .leave_room(&persistent.id, &alice_id)
        .await
        .unwrap();
    assert!(
        provider
            .get_presence(&persistent.id)
            .await
            .unwrap()
            .is_empty()
    );

    // Broadcast to unknown/empty room is a safe no-op
    provider
        .broadcast("nobody-here", "ping", json!({}))
        .await
        .unwrap();

    // Idempotent leave of non-joined room still acks
    send(
        &mut alice,
        "molecule:leave",
        json!({ "room": "never-joined" }),
    )
    .await;
    assert_eq!(
        event(&mut alice, "molecule:left").await,
        json!({ "room": "never-joined" })
    );

    // Disconnect removes bob from lobby and emits updated presence to alice
    drop(bob);
    let p3 = event(&mut alice, "molecule:presence").await;
    assert_eq!(p3["presence"], json!([{ "clientId": alice_id }]));
    timeout(Duration::from_secs(3), async {
        while disconnected.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(connected.lock().unwrap().len() >= 2);
    assert_eq!(disconnected.lock().unwrap()[0].0, bob_id);

    provider.close().await;
}
