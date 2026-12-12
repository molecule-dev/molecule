use std::{ffi::OsStr, path::Path, process::Command, sync::Arc, time::Duration};

use chrono::{TimeZone, Utc};
use futures_util::{SinkExt, StreamExt};
use molecule_api::{bond::Registry, database::Database};
use molecule_api_realtime::{
    JoinRequest, Realtime, RealtimeError,
    rooms::{Create, Error, Role, Rooms, channel_for},
    ws::Ws,
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tokio::{
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};
use uuid::Uuid;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[tokio::test]
async fn sqlite_rooms_guard_the_real_websocket_and_serialize_membership() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a rust-prefixed PostgreSQL conformance database"]
async fn postgres_rooms_guard_the_real_websocket_and_serialize_membership() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires the pinned published room provider and a rust-prefixed local PostgreSQL database"]
async fn rooms_share_the_native_postgresql_schema_with_the_published_service() {
    let fixture = std::env::var_os("MOLECULE_TEST_ROOMS_PACKAGE_DIR").unwrap();
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database = Postgres::open(&address, FailureReporter::default())
        .await
        .unwrap();
    let realtime = Arc::new(Realtime::new(Arc::new(Registry::default())));
    let rooms = Rooms::open(
        Arc::new(database),
        realtime.clone(),
        Arc::new(|request| Box::pin(identify_from_fixture_header(request))),
    )
    .await
    .unwrap();
    let ws = Arc::new(Ws::default());
    realtime.set_provider(ws.clone());

    let owner = Uuid::new_v4();
    let guest = Uuid::new_v4();
    let outsider = Uuid::new_v4();
    let seeded = published_rooms(&fixture, &address, &["seed", &owner.to_string()]);
    let payload: Value = serde_json::from_slice(&seeded).unwrap();
    let room = Uuid::parse_str(payload["id"].as_str().unwrap()).unwrap();
    let host = rooms
        .assert_can_act(room, owner, Some(Role::Host))
        .await
        .unwrap();
    assert_eq!(host.room_id, room);
    let joined = rooms
        .join_room(room, guest, Some("rust-published-code"))
        .await
        .unwrap();
    assert_eq!(joined.role, Role::Guest);
    assert_eq!(rooms.list_members(room, owner).await.unwrap().len(), 2);
    let errors = [
        rooms
            .join_room(room, outsider, Some("rust-invalid-code"))
            .await
            .unwrap_err()
            .to_string(),
        rooms
            .join_room(room, outsider, Some("rust-published-code"))
            .await
            .unwrap_err()
            .to_string(),
        rooms
            .assert_can_act(room, guest, Some(Role::Host))
            .await
            .unwrap_err()
            .to_string(),
    ];
    let (url, server) = serve_fixture_websocket(ws).await;
    let mut socket = connect(&url, guest).await;
    let channel = channel_for(room);
    socket
        .send(Message::Text(
            json!({"event":"molecule:join","data":{"room":channel}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    assert_eq!(next(&mut socket).await["event"], "molecule:joined");
    assert_eq!(next(&mut socket).await["event"], "molecule:presence");
    let mut subscription = rooms.subscribe(room, guest).await.unwrap();
    let event = rooms
        .broadcast(
            room,
            owner,
            Role::Host,
            "rust-room-event".to_owned(),
            json!({"value":"rust-room-payload"}),
            Some(Utc.with_ymd_and_hms(2026, 6, 1, 7, 30, 0).unwrap()),
        )
        .await
        .unwrap();
    let frame = next(&mut socket).await;
    assert_eq!(
        timeout(Duration::from_secs(3), subscription.receive())
            .await
            .unwrap()
            .unwrap(),
        event
    );
    drop(subscription);
    let verified = published_rooms(
        &fixture,
        &address,
        &[
            "verify",
            &owner.to_string(),
            &room.to_string(),
            &guest.to_string(),
            &outsider.to_string(),
        ],
    );
    let published: Value = serde_json::from_slice(&verified).unwrap();
    let event = json!(event);
    assert_eq!(published["event"], event);
    assert_eq!(published["errors"], json!(errors));
    assert_eq!(
        published["frames"],
        json!([{
            "channel": channel,
            "kind": frame["event"],
            "data": frame["data"],
        }])
    );
    assert!(
        matches!(rooms.join_room(room, guest, None).await, Err(Error::NotFound(id)) if id == room)
    );
    server.abort();
}

fn published_rooms(fixture: &OsStr, address: &str, arguments: &[&str]) -> Vec<u8> {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/rooms-reference.mjs");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("DATABASE_URL", address)
        .arg(script)
        .arg(fixture)
        .args(arguments)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published room fixture failed during {}",
        arguments[0]
    );
    output.stdout
}

async fn contract(database: Arc<dyn Database>) {
    let (owner, first, second, outsider) = (
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    );
    let realtime = Arc::new(Realtime::new(Arc::new(Registry::default())));
    let rooms = Rooms::open(
        database.clone(),
        realtime.clone(),
        Arc::new(|request| Box::pin(identify_from_fixture_header(request))),
    )
    .await
    .unwrap();
    let ws = Arc::new(Ws::default());
    realtime.set_provider(ws.clone());
    let public = rooms
        .create_room(Create {
            id: None,
            kind: "rust-empty-code".into(),
            owner_id: owner,
            capacity: None,
            join_code: Some(String::new()),
            is_public: None,
        })
        .await
        .unwrap();
    assert!(public.is_public);
    assert_eq!(json!(public)["joinCode"], "");
    assert_eq!(
        rooms
            .join_room(public.id, outsider, None)
            .await
            .unwrap()
            .role,
        Role::Guest
    );
    rooms.close_room(public.id, owner).await.unwrap();
    let room = rooms
        .create_room(Create {
            id: None,
            kind: "rust-room".into(),
            owner_id: owner,
            capacity: Some(2),
            join_code: Some("rust-code".into()),
            is_public: Some(true),
        })
        .await
        .unwrap();
    assert!(!room.is_public);
    assert!(matches!(
        rooms.join_room(room.id, outsider, None).await,
        Err(Error::InvalidJoinCode(_))
    ));
    assert!(matches!(
        rooms.list_members(room.id, outsider).await,
        Err(Error::Unauthorized { .. })
    ));
    let (a, b) = tokio::join!(
        rooms.join_room(room.id, first, Some("rust-code")),
        rooms.join_room(room.id, second, Some("rust-code")),
    );
    let (member, full) = match (a, b) {
        (Ok(member), Err(full)) | (Err(full), Ok(member)) => (member, full),
        values => panic!("expected one admitted guest and one rejection: {values:?}"),
    };
    assert!(matches!(full, Error::AtCapacity { capacity: 2, .. }));
    assert_eq!(
        rooms
            .join_room(room.id, member.user_id, Some("rust-code"))
            .await
            .unwrap(),
        member
    );
    assert_eq!(
        rooms
            .list_members(room.id, owner)
            .await
            .unwrap()
            .iter()
            .map(|entry| entry.role)
            .collect::<Vec<_>>(),
        [Role::Host, Role::Guest]
    );

    let (url, server) = serve_fixture_websocket(ws).await;
    let mut socket = connect(&url, member.user_id).await;
    let mut stranger = connect(&url, outsider).await;
    let room_channel = channel_for(room.id);
    for connection in [&mut socket, &mut stranger] {
        connection
            .send(Message::Text(
                json!({"event":"molecule:join","data":{"room":room_channel}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
    }
    assert_eq!(next(&mut socket).await["event"], "molecule:joined");
    assert_eq!(next(&mut socket).await["event"], "molecule:presence");
    assert_eq!(next(&mut stranger).await["event"], "molecule:join-denied");

    let mut subscription = rooms.subscribe(room.id, member.user_id).await.unwrap();
    assert!(matches!(
        rooms
            .broadcast(
                room.id,
                member.user_id,
                Role::Host,
                "rust-notice".into(),
                Value::Null,
                None
            )
            .await,
        Err(Error::Unauthorized { .. })
    ));
    let exact_second = Utc.with_ymd_and_hms(2026, 6, 1, 7, 30, 0).unwrap();
    let sent = rooms
        .broadcast(
            room.id,
            owner,
            Role::Host,
            "rust-notice".into(),
            json!({"text":"hello"}),
            Some(exact_second),
        )
        .await
        .unwrap();
    let received = next(&mut socket).await;
    assert_eq!(received["event"], "rust-notice");
    assert_eq!(received["data"]["roomId"], json!(room.id));
    assert_eq!(received["data"]["payload"], sent.payload);
    assert_eq!(received["data"]["sentAt"], "2026-06-01T07:30:00.000Z");
    assert_eq!(json!(sent)["sentAt"], "2026-06-01T07:30:00.000Z");
    assert_eq!(
        timeout(Duration::from_secs(3), subscription.receive())
            .await
            .unwrap()
            .unwrap(),
        sent
    );
    socket
        .send(Message::Text(
            json!({
                "event":"molecule:room-send",
                "data":{"room":room_channel,"event":"rust-raw","data":"rust-payload"}
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let raw = timeout(Duration::from_secs(3), subscription.receive())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(raw.kind, "rust-raw");
    assert_eq!(raw.payload, "rust-payload");
    assert_eq!(raw.sent_at.timestamp_subsec_nanos() % 1_000_000, 0);

    assert!(matches!(
        rooms.close_room(room.id, member.user_id).await,
        Err(Error::Unauthorized { .. })
    ));
    rooms.leave_room(room.id, member.user_id).await.unwrap();
    rooms.leave_room(room.id, member.user_id).await.unwrap();
    assert!(matches!(
        subscription.receive().await,
        Err(Error::Unauthorized { .. })
    ));
    rooms.close_room(room.id, owner).await.unwrap();
    assert!(matches!(
        rooms
            .join_room(room.id, member.user_id, Some("rust-code"))
            .await,
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        rooms.list_members(room.id, owner).await,
        Err(Error::Unauthorized { .. })
    ));
    server.abort();
    database.close().await;
}

#[tokio::test]
async fn rooms_validates_inputs_enforces_private_rooms_error_messages_and_subscriber_cleanup() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let realtime = Arc::new(Realtime::new(Arc::new(Registry::default())));
    let rooms = Rooms::open(
        database.clone(),
        realtime.clone(),
        Arc::new(|request| Box::pin(identify_from_fixture_header(request))),
    )
    .await
    .unwrap();

    let host = Uuid::new_v4();
    let guest = Uuid::new_v4();
    let outsider = Uuid::new_v4();
    let explicit_id = Uuid::new_v4();

    // Validation errors on create_room.
    for invalid in [
        Create {
            id: None,
            kind: String::new(),
            owner_id: host,
            capacity: None,
            join_code: None,
            is_public: None,
        },
        Create {
            id: None,
            kind: "k".repeat(65),
            owner_id: host,
            capacity: None,
            join_code: None,
            is_public: None,
        },
        Create {
            id: None,
            kind: "quiz".into(),
            owner_id: host,
            capacity: Some(0),
            join_code: None,
            is_public: None,
        },
        Create {
            id: None,
            kind: "quiz".into(),
            owner_id: host,
            capacity: None,
            join_code: Some("c".repeat(65)),
            is_public: None,
        },
    ] {
        assert!(matches!(
            rooms.create_room(invalid).await,
            Err(Error::InvalidInput)
        ));
    }

    // Explicit id + private room without join code.
    let private_room = rooms
        .create_room(Create {
            id: Some(explicit_id),
            kind: "private-quiz".into(),
            owner_id: host,
            capacity: Some(1),
            join_code: None,
            is_public: Some(false),
        })
        .await
        .unwrap();
    assert_eq!(private_room.id, explicit_id);
    assert!(!private_room.is_public);
    assert!(matches!(
        rooms.join_room(private_room.id, outsider, None).await,
        Err(Error::InvalidJoinCode(id)) if id == private_room.id
    ));
    // Host re-join is idempotent even on private room at capacity 1.
    let host_member = rooms.join_room(private_room.id, host, None).await.unwrap();
    assert_eq!(host_member.role, Role::Host);
    // Host cannot leave via leave_room (must close_room).
    rooms.leave_room(private_room.id, host).await.unwrap();
    assert_eq!(
        rooms
            .assert_can_act(private_room.id, host, Some(Role::Host))
            .await
            .unwrap()
            .role,
        Role::Host
    );

    // Exact TS error Display strings.
    let missing = Uuid::new_v4();
    assert_eq!(
        Error::NotFound(missing).to_string(),
        format!("Room not found: {missing}")
    );
    assert_eq!(
        Error::AtCapacity {
            room: explicit_id,
            capacity: 3
        }
        .to_string(),
        format!("Room {explicit_id} is at capacity (3)")
    );
    assert_eq!(
        Error::InvalidJoinCode(explicit_id).to_string(),
        format!("Invalid join code for room {explicit_id}")
    );
    assert_eq!(
        Error::Unauthorized {
            room: explicit_id,
            user: outsider,
            required: Some(Role::Host)
        }
        .to_string(),
        format!("User {outsider} is not authorised as host on room {explicit_id}")
    );
    assert_eq!(
        Error::Unauthorized {
            room: explicit_id,
            user: outsider,
            required: None
        }
        .to_string(),
        format!("User {outsider} is not a member of room {explicit_id}")
    );

    // Broadcast before realtime provider is set returns MissingProvider.
    assert!(matches!(
        rooms
            .broadcast(
                private_room.id,
                host,
                Role::Host,
                "question".into(),
                json!({}),
                None
            )
            .await,
        Err(Error::Transport(RealtimeError::MissingProvider))
    ));
    // Invalid broadcast event names rejected before transport.
    for bad_kind in ["", "molecule:join"] {
        assert!(matches!(
            rooms
                .broadcast(
                    private_room.id,
                    host,
                    Role::Host,
                    bad_kind.into(),
                    json!({}),
                    None
                )
                .await,
            Err(Error::InvalidInput)
        ));
    }

    // Wire WS transport and test public room, guest broadcast, guard non-room pass-through, and subscriber cleanup.
    let ws = Arc::new(Ws::default());
    realtime.set_provider(ws.clone());
    let public_room = rooms
        .create_room(Create {
            id: None,
            kind: "open-quiz".into(),
            owner_id: host,
            capacity: Some(3),
            join_code: None,
            is_public: None,
        })
        .await
        .unwrap();
    rooms.join_room(public_room.id, guest, None).await.unwrap();
    // Host satisfies required Role::Guest (host >= guest).
    assert_eq!(
        rooms
            .assert_can_act(public_room.id, host, Some(Role::Guest))
            .await
            .unwrap()
            .role,
        Role::Host
    );

    let (url, server) = serve_fixture_websocket(ws).await;
    let mut socket = connect(&url, guest).await;

    // Non-room channel passes rooms guard; malformed realtime-rooms UUID is denied.
    socket
        .send(Message::Text(
            json!({"event":"molecule:join","data":{"room":"other-channel"}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    assert_eq!(next(&mut socket).await["event"], "molecule:joined");
    assert_eq!(next(&mut socket).await["event"], "molecule:presence");

    socket
        .send(Message::Text(
            json!({"event":"molecule:join","data":{"room":"realtime-rooms:not-a-uuid"}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    assert_eq!(next(&mut socket).await["event"], "molecule:join-denied");

    let channel = channel_for(public_room.id);
    socket
        .send(Message::Text(
            json!({"event":"molecule:join","data":{"room":channel}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    assert_eq!(next(&mut socket).await["event"], "molecule:joined");
    assert_eq!(next(&mut socket).await["event"], "molecule:presence");

    // Multiple subscribers receive once; dropping all subscribers cleans up channel cleanly.
    let mut sub1 = rooms.subscribe(public_room.id, host).await.unwrap();
    let mut sub2 = rooms.subscribe(public_room.id, guest).await.unwrap();
    let sent = rooms
        .broadcast(
            public_room.id,
            guest,
            Role::Guest,
            "answer".into(),
            json!({"choice":2}),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        timeout(Duration::from_secs(2), sub1.receive())
            .await
            .unwrap()
            .unwrap(),
        sent
    );
    assert_eq!(
        timeout(Duration::from_secs(2), sub2.receive())
            .await
            .unwrap()
            .unwrap(),
        sent
    );
    drop(sub1);
    drop(sub2);

    // Fresh subscription after full cleanup starts clean and receives subsequent broadcasts.
    let mut fresh = rooms.subscribe(public_room.id, host).await.unwrap();
    let second = rooms
        .broadcast(
            public_room.id,
            host,
            Role::Guest,
            "reveal".into(),
            json!(true),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        timeout(Duration::from_secs(2), fresh.receive())
            .await
            .unwrap()
            .unwrap(),
        second
    );

    rooms.close_room(public_room.id, host).await.unwrap();
    rooms.close_room(private_room.id, host).await.unwrap();
    assert!(matches!(
        fresh.receive().await,
        Err(Error::Unauthorized { .. })
    ));
    server.abort();
    database.close().await;
}

async fn identify_from_fixture_header(request: JoinRequest) -> Result<Option<Uuid>, RealtimeError> {
    Ok(request
        .headers
        .get("x-rust-account")
        .and_then(|header| header.to_str().ok())
        .and_then(|value| Uuid::parse_str(value).ok()))
}

async fn serve_fixture_websocket(ws: Arc<Ws>) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/rust-rooms", listener.local_addr().unwrap());
    let router = ws.router("/rust-rooms");
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (url, server)
}

async fn connect(url: &str, user: Uuid) -> Socket {
    let mut request = url.into_client_request().unwrap();
    request
        .headers_mut()
        .insert("x-rust-account", user.to_string().parse().unwrap());
    connect_async(request).await.unwrap().0
}

async fn next(socket: &mut Socket) -> Value {
    let message = timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}
