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
