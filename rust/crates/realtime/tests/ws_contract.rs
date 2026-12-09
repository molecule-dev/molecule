use std::{sync::Arc, time::Duration};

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
    tungstenite::{Message, client::IntoClientRequest},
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
