use std::{sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use molecule_api::bond::Registry;
use molecule_api_realtime::{Provider, Realtime, RealtimeError, RoomOptions, ws::Ws};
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
    let shared = Realtime::new(Arc::new(Registry::default()));
    assert!(!shared.has_provider());
    assert!(matches!(
        shared.get_provider(),
        Err(RealtimeError::MissingProvider)
    ));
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
    shared.set_provider(ws.clone());
    assert!(shared.has_provider());
    let bonded = shared.get_provider().unwrap();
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
    bonded
        .broadcast(ROOM, "rust-server", json!({"ok":true}))
        .await
        .unwrap();
    let server_event = json!({"event":"rust-server","data":{"ok":true}});
    assert_eq!(read(&mut first).await, server_event);
    assert_eq!(read(&mut second).await, server_event);
    assert_eq!(bonded.get_presence(ROOM).await.unwrap().len(), 2);
    assert_eq!(
        bonded.get_rooms().await.unwrap()[0].clients,
        [first_id.clone(), second_id.clone()]
    );

    bonded
        .send_to(&second_id, "rust-direct", json!(123))
        .await
        .unwrap();
    assert_eq!(
        read(&mut second).await,
        json!({"event":"rust-direct","data":123})
    );
    first.close(None).await.unwrap();
    assert_eq!(read(&mut second).await, presence([&second_id]));
    bonded.close().await;
    bonded.close().await;
    assert!(bonded.get_rooms().await.unwrap().is_empty());
    server.abort();
}

#[tokio::test]
async fn websocket_defaults_reject_unconfigured_joins_and_managed_rooms_enforce_limits() {
    let ws = Arc::new(Ws::default());
    let (url, server) = serve(ws.clone()).await;
    let mut visitor = client(&url, "deny").await;
    write(&mut visitor, "molecule:join", json!({"room":ROOM})).await;
    assert_eq!(
        read(&mut visitor).await,
        json!({"event":"molecule:join-denied","data":{"room":ROOM,"reason":"denied"}})
    );

    let room = ws
        .create_room(
            "rust-managed".into(),
            RoomOptions {
                max_clients: Some(1),
                metadata: Some(serde_json::from_value(json!({"scope":"rust-test"})).unwrap()),
                ..RoomOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(room.id, "room_1");
    ws.join_room(&room.id, "rust-member").await.unwrap();
    ws.join_room(&room.id, "rust-member").await.unwrap();
    assert_eq!(
        ws.join_room(&room.id, "rust-other").await,
        Err(RealtimeError::RoomFull)
    );
    assert_eq!(
        ws.get_presence(&room.id).await.unwrap()[0].client_id,
        "rust-member"
    );
    ws.leave_room(&room.id, "rust-member").await.unwrap();
    assert!(matches!(
        ws.get_presence(&room.id).await,
        Err(RealtimeError::RoomNotFound)
    ));
    let persistent = ws
        .create_room(
            "rust-persistent".into(),
            RoomOptions {
                persistent: true,
                ..RoomOptions::default()
            },
        )
        .await
        .unwrap();
    ws.join_room(&persistent.id, "rust-member").await.unwrap();
    ws.leave_room(&persistent.id, "rust-member").await.unwrap();
    assert_eq!(ws.get_rooms().await.unwrap(), [persistent]);
    ws.close().await;
    assert!(matches!(
        ws.create_room("rust-closed".into(), RoomOptions::default())
            .await,
        Err(RealtimeError::Closed)
    ));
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
