use std::{net::SocketAddr, num::NonZeroUsize, sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use molecule_api::bond::Registry;
use molecule_api_realtime::{
    Realtime, RealtimeError, RoomOptions,
    ws::{Options, Ws},
};
use serde_json::{Value, json};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::mpsc,
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{
        Message,
        client::IntoClientRequest,
        protocol::{CloseFrame, frame::coding::CloseCode},
    },
};

const ROOM: &str = "rust-channel";
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[tokio::test]
async fn websocket_same_port_enforces_guards_presence_and_room_only_message_dispatch() {
    let (tx, mut messages) = mpsc::unbounded_channel();
    let registry = Arc::new(Registry::default());
    let shared = Realtime::new(registry.clone());
    assert!(!shared.has_provider());
    assert!(matches!(
        shared.get_provider(),
        Err(RealtimeError::MissingProvider)
    ));
    assert_eq!(
        shared.get_rooms().await,
        Err(RealtimeError::MissingProvider)
    );
    shared.on_message(Arc::new(move |room, client, event, data| {
        tx.send((
            room.to_owned(),
            client.to_owned(),
            event.to_owned(),
            data.clone(),
        ))
        .unwrap();
    }));
    let (tx, mut clients) = mpsc::unbounded_channel();
    shared.on_connection(Arc::new(move |id, _| {
        tx.send(id.to_owned()).unwrap();
    }));
    let (tx, mut departures) = mpsc::unbounded_channel();
    shared.on_disconnection(Arc::new(move |id, _| {
        let _ = tx.send(id.to_owned());
    }));
    shared.on_join_request(Arc::new(|request| {
        Box::pin(async move {
            if request.room == "rust-guard-error" {
                return Err(RealtimeError::InvalidInput);
            }
            Ok(request
                .headers
                .get("cookie")
                .and_then(|cookie| cookie.to_str().ok())
                == Some("rust-session=allow")
                && request.auth["ticket"] == "rust-verified")
        })
    }));
    shared.on_join_request(Arc::new(|request| {
        Box::pin(async move { Ok(request.room != "rust-guard-denied") })
    }));
    let ws = Arc::new(Ws::default());
    Realtime::new(registry).set_provider(ws.clone());
    assert!(shared.has_provider());
    let (url, server) = serve(ws).await;
    let mut first = client(&url, "allow").await;
    let first_id = receive(&mut clients).await;
    let mut second = client(&url, "allow").await;
    let second_id = receive(&mut clients).await;
    let mut stranger = client(&url, "deny").await;
    let _stranger_id = receive(&mut clients).await;

    write(&mut first, "molecule:join", json!({"room":ROOM})).await;
    assert_eq!(
        read(&mut first).await,
        json!({"event":"molecule:joined","data":{"room":ROOM}})
    );
    assert_eq!(read(&mut first).await, presence([&first_id]));
    write(&mut second, "molecule:join", json!({"room":ROOM})).await;
    assert_eq!(
        read(&mut second).await,
        json!({"event":"molecule:joined","data":{"room":ROOM}})
    );
    assert_eq!(read(&mut first).await, presence([&first_id, &second_id]));
    assert_eq!(read(&mut second).await, presence([&first_id, &second_id]));

    for (client, room, reason) in [
        (&mut stranger, ROOM, "denied"),
        (&mut first, "rust-guard-denied", "denied"),
        (&mut second, "rust-guard-error", "guard error"),
    ] {
        write(client, "molecule:join", json!({"room":room})).await;
        assert_eq!(
            read(client).await,
            json!({"event":"molecule:join-denied","data":{"room":room,"reason":reason}})
        );
    }
    write(
        &mut stranger,
        "molecule:room-send",
        json!({"room":ROOM,"event":"rust-forged","data":false}),
    )
    .await;
    write(&mut stranger, "molecule:leave", json!({"room":ROOM})).await;
    assert_eq!(
        read(&mut stranger).await,
        json!({"event":"molecule:left","data":{"room":ROOM}})
    );
    assert!(messages.try_recv().is_err());

    write(
        &mut first,
        "molecule:room-send",
        json!({"room":ROOM,"event":"rust-message","data":{"body":"example"}}),
    )
    .await;
    let (room, sender, event, payload) = receive(&mut messages).await;
    assert_eq!(room, ROOM);
    assert_eq!(sender, first_id);
    assert_eq!(event, "rust-message");
    assert_eq!(payload, json!({"body":"example"}));
    shared
        .broadcast(ROOM, "rust-server", json!({"ok":true}))
        .await
        .unwrap();
    let server_event = json!({"event":"rust-server","data":{"ok":true}});
    assert_eq!(read(&mut first).await, server_event);
    assert_eq!(read(&mut second).await, server_event);
    assert_eq!(shared.get_presence(ROOM).await.unwrap().len(), 2);
    assert_eq!(
        shared.get_rooms().await.unwrap()[0].clients,
        [first_id.clone(), second_id.clone()]
    );

    shared
        .send_to(&second_id, "rust-direct", json!(123))
        .await
        .unwrap();
    assert_eq!(
        read(&mut second).await,
        json!({"event":"rust-direct","data":123})
    );
    first.close(None).await.unwrap();
    assert_eq!(read(&mut second).await, presence([&second_id]));
    assert_eq!(receive(&mut departures).await, first_id);
    shared.close().await.unwrap();
    shared.close().await.unwrap();
    assert!(shared.get_rooms().await.unwrap().is_empty());
    server.abort();
}

#[tokio::test]
async fn websocket_defaults_reject_unconfigured_joins_and_managed_rooms_enforce_limits() {
    let ws = Arc::new(Ws::default());
    let realtime = Realtime::new(Arc::new(Registry::default()));
    realtime.set_provider(ws.clone());
    let (url, server) = serve(ws).await;
    let mut visitor = client(&url, "deny").await;
    write(&mut visitor, "molecule:join", json!({"room":ROOM})).await;
    assert_eq!(
        read(&mut visitor).await,
        json!({"event":"molecule:join-denied","data":{"room":ROOM,"reason":"denied"}})
    );

    let room = realtime
        .create_room(
            "rust-managed",
            RoomOptions {
                max_clients: Some(1),
                metadata: Some(serde_json::from_value(json!({"scope":"rust-test"})).unwrap()),
                ..RoomOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(room.id, "room_1");
    realtime.join_room(&room.id, "rust-member").await.unwrap();
    realtime.join_room(&room.id, "rust-member").await.unwrap();
    assert_eq!(
        realtime.join_room(&room.id, "rust-other").await,
        Err(RealtimeError::RoomFull)
    );
    assert_eq!(
        realtime.get_presence(&room.id).await.unwrap()[0].client_id,
        "rust-member"
    );
    realtime.leave_room(&room.id, "rust-member").await.unwrap();
    assert!(matches!(
        realtime.get_presence(&room.id).await,
        Err(RealtimeError::RoomNotFound)
    ));
    let persistent = realtime
        .create_room(
            "rust-persistent",
            RoomOptions {
                persistent: true,
                ..RoomOptions::default()
            },
        )
        .await
        .unwrap();
    realtime
        .join_room(&persistent.id, "rust-member")
        .await
        .unwrap();
    realtime
        .leave_room(&persistent.id, "rust-member")
        .await
        .unwrap();
    assert_eq!(realtime.get_rooms().await.unwrap(), [persistent]);
    realtime.close().await.unwrap();
    assert!(matches!(
        realtime
            .create_room("rust-closed", RoomOptions::default())
            .await,
        Err(RealtimeError::Closed)
    ));
    server.abort();
}

#[tokio::test]
async fn websocket_public_rooms_require_opt_in_and_late_guards_apply() {
    let ws = Arc::new(Ws::new(Options {
        allow_public_rooms: true,
        ..Options::default()
    }));
    let realtime = Realtime::new(Arc::new(Registry::default()));
    realtime.set_provider(ws.clone());
    let (connected, mut ids) = mpsc::unbounded_channel();
    realtime.on_connection(Arc::new(move |id, _| {
        connected.send(id.to_owned()).unwrap();
    }));
    let (url, server) = serve(ws).await;
    let mut visitor = client(&url, "deny").await;
    let id = receive(&mut ids).await;

    write(&mut visitor, "molecule:join", json!({"room":ROOM})).await;
    assert_eq!(
        read(&mut visitor).await,
        json!({"event":"molecule:joined","data":{"room":ROOM}})
    );
    assert_eq!(read(&mut visitor).await, presence([&id]));

    realtime.on_join_request(Arc::new(|request| {
        Box::pin(async move { Ok(request.room != "rust-private") })
    }));
    write(
        &mut visitor,
        "molecule:join",
        json!({"room":"rust-private"}),
    )
    .await;
    assert_eq!(
        read(&mut visitor).await,
        json!({"event":"molecule:join-denied","data":{"room":"rust-private","reason":"denied"}})
    );
    assert_eq!(realtime.get_presence(ROOM).await.unwrap()[0].client_id, id);
    realtime.close().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn websocket_reports_peer_metadata_close_codes_handles_malformed_frames_and_room_scoping() {
    let ws = Arc::new(Ws::new(Options {
        allow_public_rooms: true,
        max_clients: NonZeroUsize::new(2).unwrap(),
        ..Options::default()
    }));
    let realtime = Realtime::new(Arc::new(Registry::default()));
    realtime.set_provider(ws.clone());

    let (conn_tx, mut conns) = mpsc::unbounded_channel();
    realtime.on_connection(Arc::new(move |id, meta| {
        conn_tx
            .send((id.to_owned(), meta["remoteAddress"].clone()))
            .unwrap();
    }));
    let (disc_tx, mut discs) = mpsc::unbounded_channel();
    realtime.on_disconnection(Arc::new(move |id, reason| {
        let _ = disc_tx.send((id.to_owned(), reason.to_owned()));
    }));
    let (msg_tx, mut msgs) = mpsc::unbounded_channel();
    realtime.on_message(Arc::new(move |room, client, event, data| {
        msg_tx
            .send((
                room.to_owned(),
                client.to_owned(),
                event.to_owned(),
                data.clone(),
            ))
            .unwrap();
    }));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    let router = ws.router("/ws");
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });

    let mut c1 = client(&url, "a").await;
    let (id1, addr1) = receive(&mut conns).await;
    assert_eq!(addr1, json!("127.0.0.1"));

    let mut c2 = client(&url, "b").await;
    let (_id2, _) = receive(&mut conns).await;

    // 3rd client hits max_clients=2 and is closed immediately.
    let mut c3 = client(&url, "c").await;
    let closed_frame = timeout(Duration::from_secs(2), c3.next()).await.unwrap();
    assert!(matches!(closed_frame, None | Some(Ok(Message::Close(_)))));

    // Malformed molecule:join -> invalid payload denial.
    write(&mut c1, "molecule:join", json!("not-an-object")).await;
    assert_eq!(
        read(&mut c1).await,
        json!({"event":"molecule:join-denied","data":{"room":"","reason":"invalid payload"}})
    );

    // Join r1 and r2; re-join r1 is idempotent (only molecule:joined, no duplicate presence).
    write(&mut c1, "molecule:join", json!({"room":"r1"})).await;
    assert_eq!(
        read(&mut c1).await,
        json!({"event":"molecule:joined","data":{"room":"r1"}})
    );
    assert_eq!(
        read(&mut c1).await,
        json!({"event":"molecule:presence","data":{"room":"r1","presence":[{"clientId":id1}]}})
    );
    write(&mut c1, "molecule:join", json!({"room":"r2"})).await;
    assert_eq!(
        read(&mut c1).await,
        json!({"event":"molecule:joined","data":{"room":"r2"}})
    );
    assert_eq!(
        read(&mut c1).await,
        json!({"event":"molecule:presence","data":{"room":"r2","presence":[{"clientId":id1}]}})
    );
    write(&mut c1, "molecule:join", json!({"room":"r1"})).await;
    assert_eq!(
        read(&mut c1).await,
        json!({"event":"molecule:joined","data":{"room":"r1"}})
    );

    // Malformed JSON, empty event, reserved bogus event, and reserved room-send inner event are ignored.
    c1.send(Message::Text("{not-json".into())).await.unwrap();
    write(&mut c1, "", json!({"ignored":true})).await;
    write(&mut c1, "molecule:bogus", json!({"room":"r1"})).await;
    write(
        &mut c1,
        "molecule:room-send",
        json!({"room":"r1","event":"molecule:spoof","data":1}),
    )
    .await;

    // Scoped room frame goes only to r2; empty room + omitted event defaults to "message" across r1 & r2.
    c1.send(Message::Text(
        json!({"event":"scoped","room":"r2","data":42})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    assert_eq!(
        receive(&mut msgs).await,
        ("r2".into(), id1.clone(), "scoped".into(), json!(42))
    );

    c1.send(Message::Text(
        json!({"room":"","data":"broadcast-all"}).to_string().into(),
    ))
    .await
    .unwrap();
    let d1 = receive(&mut msgs).await;
    let d2 = receive(&mut msgs).await;
    assert_eq!(
        [d1, d2],
        [
            (
                "r1".into(),
                id1.clone(),
                "message".into(),
                json!("broadcast-all")
            ),
            (
                "r2".into(),
                id1.clone(),
                "message".into(),
                json!("broadcast-all")
            ),
        ]
    );

    // Unknown room/client errors.
    assert_eq!(
        realtime.broadcast("missing-room", "ev", json!({})).await,
        Err(RealtimeError::RoomNotFound)
    );
    assert_eq!(
        realtime.get_presence("missing-room").await,
        Err(RealtimeError::RoomNotFound)
    );
    assert_eq!(
        realtime.send_to("missing-client", "ev", json!({})).await,
        Err(RealtimeError::ClientNotFound)
    );

    // Close frame with code propagates `close:1000` to on_disconnection.
    c1.close(Some(CloseFrame {
        code: CloseCode::Normal,
        reason: "bye".into(),
    }))
    .await
    .unwrap();
    assert_eq!(receive(&mut discs).await, (id1, "close:1000".into()));

    let _ = c2.close(None).await;
    realtime.close().await.unwrap();
    server.abort();
}

fn presence<const N: usize>(clients: [&String; N]) -> Value {
    let members: Vec<_> = clients
        .into_iter()
        .map(|id| json!({"clientId":id}))
        .collect();
    json!({"event":"molecule:presence","data":{"room":ROOM,"presence":members}})
}

async fn serve(ws: Arc<Ws>) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "ws://{}/rust-realtime?ticket=rust-verified",
        listener.local_addr().unwrap()
    );
    let router = ws.router("/rust-realtime");
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (url, server)
}

async fn client(url: &str, cookie: &str) -> Socket {
    let mut request = url.into_client_request().unwrap();
    request
        .headers_mut()
        .insert("cookie", format!("rust-session={cookie}").parse().unwrap());
    connect_async(request).await.unwrap().0
}

async fn write(socket: &mut Socket, event: &str, data: Value) {
    socket
        .send(Message::Text(
            json!({"event":event,"data":data}).to_string().into(),
        ))
        .await
        .unwrap();
}

async fn read(socket: &mut Socket) -> Value {
    let incoming = timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(incoming.to_text().unwrap()).unwrap()
}

async fn receive<T>(channel: &mut mpsc::UnboundedReceiver<T>) -> T {
    timeout(Duration::from_secs(3), channel.recv())
        .await
        .unwrap()
        .unwrap()
}
