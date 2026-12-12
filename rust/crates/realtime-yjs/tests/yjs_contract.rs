use std::sync::{Arc, Mutex};

use molecule_api::{
    bond::Registry,
    logger::{Entry, LOGGER, Level, Logger},
};
use molecule_api_realtime::{Provider, Realtime, RealtimeError, RoomOptions};
use molecule_api_realtime_yjs::{
    Config, Payload, YJS_AWARENESS_EVENT, YJS_UPDATE_EVENT, Yjs, client_id_to_awareness_id,
};
use serde_json::{Value, json};
use yrs::{
    Doc, GetString, Transact, Update,
    sync::{Awareness, AwarenessUpdate},
    updates::decoder::Decode,
};

#[tokio::test]
async fn yjs_merges_real_javascript_updates_and_sends_room_snapshots() {
    let fixture: Value = serde_json::from_str(include_str!("yjs-v1-fixture.json")).unwrap();
    let provider = Yjs::default();
    let room = provider
        .create_room(
            "rust-collaboration".into(),
            RoomOptions {
                max_clients: Some(3),
                ..RoomOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(room.id, "room_1");
    provider.join_room(&room.id, "rust-left").await.unwrap();
    provider.join_room(&room.id, "rust-right").await.unwrap();
    assert_eq!(provider.pending().len(), 2);
    for (client, bytes) in [
        ("rust-left", "base"),
        ("rust-right", "secondEdit"),
        ("rust-left", "firstEdit"),
    ] {
        provider
            .apply_inbound(&room.id, client, YJS_UPDATE_EVENT, payload(&fixture, bytes))
            .unwrap();
        let messages = provider.pending();
        assert_eq!(messages.len(), 1);
        assert_ne!(messages[0].client_id, client);
        assert_eq!(messages[0].event, YJS_UPDATE_EVENT);
    }
    assert_eq!(
        provider.apply_inbound(
            &room.id,
            "rust-other",
            YJS_UPDATE_EVENT,
            payload(&fixture, "base")
        ),
        Err(RealtimeError::ClientNotFound),
    );
    provider.join_room(&room.id, "rust-reader").await.unwrap();
    let messages = provider.pending();
    let snapshot = match &messages[0].data {
        Payload::Bytes(bytes) => bytes,
        Payload::Json(_) => panic!("expected binary document state"),
    };
    let doc = Doc::new();
    let text = doc.get_or_insert_text("document");
    doc.transact_mut()
        .apply_update(Update::decode_v1(snapshot).unwrap())
        .unwrap();
    assert_eq!(
        text.get_string(&doc.transact()),
        fixture["expected"].as_str().unwrap()
    );
    assert_eq!(
        provider.join_room(&room.id, "rust-fourth").await,
        Err(RealtimeError::RoomFull)
    );
    if let Some(path) = std::env::var_os("MOLECULE_TEST_YJS_SNAPSHOT") {
        std::fs::write(path, snapshot).unwrap();
    }
}

#[tokio::test]
async fn yjs_tracks_javascript_awareness_ids_and_cleans_up_on_departure() {
    let fixture: Value = serde_json::from_str(include_str!("yjs-v1-fixture.json")).unwrap();
    let provider = Yjs::default();
    let room = provider
        .create_room("rust-awareness".into(), RoomOptions::default())
        .await
        .unwrap();
    provider.join_room(&room.id, "rust-peer").await.unwrap();
    provider.join_room(&room.id, "rust-other").await.unwrap();
    provider.pending();
    provider
        .apply_inbound(
            &room.id,
            "rust-peer",
            YJS_AWARENESS_EVENT,
            payload(&fixture, "awareness"),
        )
        .unwrap();
    assert_ne!(client_id_to_awareness_id("rust-peer"), 202);
    let presence = provider.get_presence(&room.id).await.unwrap();
    assert_eq!(
        presence[0].metadata.as_ref().unwrap()["awareness"]["cursor"],
        3
    );
    assert_eq!(
        provider.apply_inbound(
            &room.id,
            "rust-other",
            YJS_AWARENESS_EVENT,
            payload(&fixture, "awareness")
        ),
        Err(RealtimeError::InvalidInput),
    );
    let peers = Awareness::new(Doc::new());
    peers
        .apply_update(
            AwarenessUpdate::decode_v1(&provider.awareness_snapshot(&room.id).unwrap()).unwrap(),
        )
        .unwrap();
    assert!(peers.state::<Value>(202).is_some());
    provider.pending();
    provider.leave_room(&room.id, "rust-peer").await.unwrap();
    let messages = provider.pending();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].client_id, "rust-other");
    let update = match &messages[0].data {
        Payload::Bytes(bytes) => AwarenessUpdate::decode_v1(bytes).unwrap(),
        Payload::Json(_) => panic!("expected binary awareness frame"),
    };
    peers.apply_update(update).unwrap();
    assert!(peers.state::<Value>(202).is_none());
    provider.leave_room(&room.id, "rust-other").await.unwrap();
    assert!(provider.get_rooms().await.unwrap().is_empty());
}

#[tokio::test]
async fn yjs_transport_application_events_and_room_lifecycle_use_core_provider() {
    let delivered = Arc::new(Mutex::new(Vec::new()));
    let seen = delivered.clone();
    let provider = Yjs::new(Config {
        transport: Some(Arc::new(move |event| seen.lock().unwrap().push(event))),
        ..Config::default()
    });
    let received = Arc::new(Mutex::new(Vec::new()));
    let seen = received.clone();
    provider.on_message(Arc::new(move |room, client, event, data| {
        seen.lock().unwrap().push((
            room.to_owned(),
            client.to_owned(),
            event.to_owned(),
            data.clone(),
        ));
    }));
    let room = provider
        .create_room(
            "rust-service".into(),
            RoomOptions {
                persistent: true,
                ..RoomOptions::default()
            },
        )
        .await
        .unwrap();
    provider.join_room(&room.id, "rust-peer").await.unwrap();
    provider
        .apply_inbound(&room.id, "rust-peer", "position", Payload::Json(json!(3)))
        .unwrap();
    provider
        .broadcast(&room.id, "title", json!({"title":"example"}))
        .await
        .unwrap();
    provider
        .send_to("rust-peer", "notice", json!("hello"))
        .await
        .unwrap();
    assert_eq!(received.lock().unwrap()[0].2, "position");
    assert_eq!(delivered.lock().unwrap()[2].event, "notice");
    assert!(provider.pending().is_empty());
    provider.leave_room(&room.id, "rust-peer").await.unwrap();
    assert_eq!(provider.get_rooms().await.unwrap().len(), 1);
    provider.close().await;
    assert!(provider.get_rooms().await.unwrap().is_empty());
}

#[derive(Default)]
struct Warnings(Mutex<Vec<String>>);

impl Logger for Warnings {
    fn emit(&self, entry: Entry<'_>) {
        assert_eq!(entry.level, Level::Warn);
        assert!(entry.fields.is_empty());
        self.0.lock().unwrap().push(entry.message.to_owned());
    }
}

#[tokio::test]
async fn an_unsupported_realtime_transport_reports_scoped_join_guard_warnings() {
    let app = Arc::new(Registry::default());
    let separate = Arc::new(Registry::default());
    let warnings = Arc::new(Warnings::default());
    let beside = Arc::new(Warnings::default());
    app.bond(LOGGER, warnings.clone());
    separate.bond(LOGGER, beside.clone());
    let realtime = Realtime::new(app.clone());
    realtime.on_join_request(Arc::new(|_| Box::pin(async { Ok(false) })));
    assert!(warnings.0.lock().unwrap().is_empty());
    Realtime::new(app).set_provider(Arc::new(Yjs::default()));
    realtime.on_join_request(Arc::new(|_| Box::pin(async { Ok(false) })));

    let expected = "The realtime provider does not advertise support for room join guards.";
    assert_eq!(*warnings.0.lock().unwrap(), [expected, expected]);
    assert!(beside.0.lock().unwrap().is_empty());
    realtime.close().await.unwrap();
}

fn payload(fixture: &Value, key: &str) -> Payload {
    let frame: Vec<u8> = serde_json::from_value(fixture[key].clone()).unwrap();
    Payload::Bytes(frame.into())
}

#[tokio::test]
async fn yjs_lifecycle_callbacks_awareness_filtering_with_doc_and_two_provider_convergence() {
    use std::collections::HashMap;
    use yrs::{
        ReadTxn, StateVector, Text, sync::awareness::AwarenessUpdateEntry, updates::encoder::Encode,
    };

    // Callback ordering: on_connection fires ONCE before snapshot delivery to transport.
    let timeline = Arc::new(Mutex::new(Vec::<String>::new()));
    let tl_transport = timeline.clone();
    let tl_connect = timeline.clone();
    let tl_disconnect = timeline.clone();
    let provider = Yjs::new(Config {
        transport: Some(Arc::new(move |msg| {
            tl_transport
                .lock()
                .unwrap()
                .push(format!("send:{}:{}", msg.client_id, msg.event));
        })),
        generate_room_id: Some(Arc::new({
            let n = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            move || {
                format!(
                    "custom_{}",
                    n.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
                )
            }
        })),
        max_rooms: 2,
        ..Config::default()
    });
    provider.on_connection(Arc::new(move |client, _| {
        tl_connect.lock().unwrap().push(format!("connect:{client}"));
    }));
    provider.on_disconnection(Arc::new(move |client, reason| {
        tl_disconnect
            .lock()
            .unwrap()
            .push(format!("disconnect:{client}:{reason}"));
    }));

    // RoomOptions max_clients=Some(0) treated as unlimited; custom room id generator honored.
    let room = provider
        .create_room(
            "persistent-doc".into(),
            RoomOptions {
                max_clients: Some(0),
                persistent: true,
                ..RoomOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(room.id, "custom_1");

    // Mutate room Doc via with_doc and set server-local awareness via with_awareness (must be excluded).
    provider
        .with_doc(&room.id, |doc| {
            let text = doc.get_or_insert_text("notes");
            let mut txn = doc.transact_mut();
            text.push(&mut txn, "seed");
        })
        .unwrap();
    provider
        .with_awareness(&room.id, |awareness| {
            awareness.set_local_state(json!({"server": true})).unwrap();
        })
        .unwrap();

    // First join triggers on_connection BEFORE snapshot send; server-local awareness is excluded.
    provider.join_room(&room.id, "alice").await.unwrap();
    provider.join_room(&room.id, "alice").await.unwrap(); // idempotent no-op
    assert_eq!(
        *timeline.lock().unwrap(),
        vec!["connect:alice", "send:alice:yjs:update"]
    );

    // Legacy aligned awareness ID via broadcast_wire + UTF-16 hash parity (incl. emoji surrogate pair).
    assert_ne!(client_id_to_awareness_id("user-🦀"), 0);
    let alice_aid = u64::from(client_id_to_awareness_id("alice"));
    let legacy_frame = AwarenessUpdate {
        clients: HashMap::from([(
            alice_aid,
            AwarenessUpdateEntry {
                clock: 1,
                json: r#"{"cursor":7}"#.into(),
            },
        )]),
    }
    .encode_v1();
    provider
        .broadcast_wire(
            &room.id,
            YJS_AWARENESS_EVENT,
            Payload::Bytes(legacy_frame.into()),
        )
        .unwrap();
    let presence = provider.get_presence(&room.id).await.unwrap();
    assert_eq!(
        presence[0].metadata.as_ref().unwrap()["awareness"]["cursor"],
        7
    );

    // Late joiner while alice is live receives BOTH yjs:update and yjs:awareness.
    timeline.lock().unwrap().clear();
    provider.join_room(&room.id, "bob").await.unwrap();
    assert_eq!(
        *timeline.lock().unwrap(),
        vec![
            "connect:bob",
            "send:bob:yjs:update",
            "send:bob:yjs:awareness",
        ]
    );

    // Both depart persistent room; next joiner sees NO spurious tombstone yjs:awareness frame.
    provider.leave_room(&room.id, "alice").await.unwrap();
    provider.leave_room(&room.id, "alice").await.unwrap(); // idempotent no-op
    provider.leave_room(&room.id, "bob").await.unwrap();
    timeline.lock().unwrap().clear();
    provider.join_room(&room.id, "carol").await.unwrap();
    assert_eq!(
        *timeline.lock().unwrap(),
        vec!["connect:carol", "send:carol:yjs:update"]
    );

    // Validation & error paths: wrong payload kinds, missing room, missing client, clock==u32::MAX, bad JSON, spoofed server id.
    assert_eq!(
        provider
            .broadcast(&room.id, YJS_UPDATE_EVENT, json!({}))
            .await,
        Err(RealtimeError::InvalidInput)
    );
    assert_eq!(
        provider.broadcast_wire(&room.id, "custom", Payload::Bytes(vec![1].into())),
        Err(RealtimeError::InvalidInput)
    );
    assert_eq!(
        provider.apply_inbound(
            &room.id,
            "carol",
            YJS_AWARENESS_EVENT,
            Payload::Json(json!({}))
        ),
        Err(RealtimeError::InvalidInput)
    );
    assert_eq!(
        provider.send_to("ghost", "ping", json!(1)).await,
        Err(RealtimeError::ClientNotFound)
    );
    assert_eq!(
        provider.join_room("missing", "carol").await,
        Err(RealtimeError::RoomNotFound)
    );
    assert_eq!(
        provider.snapshot("missing"),
        Err(RealtimeError::RoomNotFound)
    );
    let max_clock = AwarenessUpdate {
        clients: HashMap::from([(
            999,
            AwarenessUpdateEntry {
                clock: u32::MAX,
                json: "{}".into(),
            },
        )]),
    }
    .encode_v1();
    assert_eq!(
        provider.apply_inbound(
            &room.id,
            "carol",
            YJS_AWARENESS_EVENT,
            Payload::Bytes(max_clock.into())
        ),
        Err(RealtimeError::InvalidInput)
    );
    let bad_json = AwarenessUpdate {
        clients: HashMap::from([(
            999,
            AwarenessUpdateEntry {
                clock: 1,
                json: "{broken".into(),
            },
        )]),
    }
    .encode_v1();
    assert_eq!(
        provider.apply_inbound(
            &room.id,
            "carol",
            YJS_AWARENESS_EVENT,
            Payload::Bytes(bad_json.into())
        ),
        Err(RealtimeError::InvalidInput)
    );

    // send_to after client left all rooms uses room_id == "".
    provider.leave_room(&room.id, "carol").await.unwrap();
    provider.send_to("carol", "dm", json!("hi")).await.unwrap();

    // close() fires on_disconnection("close") and rejects subsequent operations with Closed.
    timeline.lock().unwrap().clear();
    provider.close().await;
    assert_eq!(timeline.lock().unwrap().len(), 3);
    assert!(
        timeline
            .lock()
            .unwrap()
            .iter()
            .all(|entry| entry.ends_with(":close"))
    );
    assert_eq!(
        provider.join_room(&room.id, "carol").await,
        Err(RealtimeError::Closed)
    );
    assert_eq!(
        provider.send_to("carol", "dm", json!(1)).await,
        Err(RealtimeError::Closed)
    );

    // Backpressure on pending buffer + two-provider convergence via relay.
    let bounded = Yjs::new(Config {
        max_pending_messages: 1,
        ..Config::default()
    });
    let r = bounded
        .create_room("bp".into(), RoomOptions::default())
        .await
        .unwrap();
    bounded.join_room(&r.id, "u1").await.unwrap();
    assert_eq!(
        bounded.join_room(&r.id, "u2").await,
        Err(RealtimeError::Backpressure)
    );

    let node_a = Yjs::default();
    let node_b = Yjs::default();
    let ra = node_a
        .create_room("sync".into(), RoomOptions::default())
        .await
        .unwrap();
    let rb = node_b
        .create_room("sync".into(), RoomOptions::default())
        .await
        .unwrap();
    node_a.join_room(&ra.id, "p1").await.unwrap();
    node_a.join_room(&ra.id, "p2").await.unwrap();
    node_b.join_room(&rb.id, "p1").await.unwrap();
    node_b.join_room(&rb.id, "p2").await.unwrap();
    node_a.pending();
    node_b.pending();

    let doc1 = Doc::with_client_id(11);
    {
        let t = doc1.get_or_insert_text("shared");
        let mut txn = doc1.transact_mut();
        t.push(&mut txn, "hello ");
    }
    let u1 = doc1
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let doc2 = Doc::with_client_id(22);
    {
        let t = doc2.get_or_insert_text("shared");
        let mut txn = doc2.transact_mut();
        t.push(&mut txn, "world");
    }
    let u2 = doc2
        .transact()
        .encode_state_as_update_v1(&StateVector::default());

    node_a
        .apply_inbound(
            &ra.id,
            "p1",
            YJS_UPDATE_EVENT,
            Payload::Bytes(u1.clone().into()),
        )
        .unwrap();
    node_b
        .apply_inbound(
            &rb.id,
            "p2",
            YJS_UPDATE_EVENT,
            Payload::Bytes(u2.clone().into()),
        )
        .unwrap();
    for msg in node_a.pending() {
        node_b
            .apply_inbound(&rb.id, "p1", &msg.event, msg.data)
            .unwrap();
    }
    for msg in node_b.pending() {
        node_a
            .apply_inbound(&ra.id, "p2", &msg.event, msg.data)
            .unwrap();
    }
    let text_a = node_a
        .with_doc(&ra.id, |d| {
            d.get_or_insert_text("shared").get_string(&d.transact())
        })
        .unwrap();
    let text_b = node_b
        .with_doc(&rb.id, |d| {
            d.get_or_insert_text("shared").get_string(&d.transact())
        })
        .unwrap();
    assert_eq!(text_a, text_b);
    assert!(text_a.contains("hello ") && text_a.contains("world"));
}
