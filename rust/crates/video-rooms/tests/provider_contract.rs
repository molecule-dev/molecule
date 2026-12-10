use std::sync::Arc;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, TimeDelta, Utc};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode};
use molecule_api::{
    bond::Registry,
    http::HttpError,
    video_rooms::{
        CreateMeetingTokenOptions, CreateRoomOptions, Privacy, RecordingStatus, VIDEO_ROOMS,
        VideoRoomError, VideoRoomsProvider,
    },
};
use molecule_api_video_rooms::{Daily, DailyConfig, LiveKit, LiveKitConfig, RecordingOutput};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};
use uuid::Uuid;

const LIVEKIT_FIXTURE_SECRET: &str = "rust-livekit-signing-fixture";
const LIVEKIT_FIXTURE_KEY: &str = "rust-livekit-key-fixture";

struct Call {
    method: Method,
    target: String,
    headers: HeaderMap,
    body: Value,
}

async fn vendor(
    State(observed): State<mpsc::UnboundedSender<Call>>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let path = uri.path();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    let reply = match (path, &method) {
        ("/v1/rooms", &Method::POST) if body["name"] == "rust-disable-recording" => Json(json!({
            "name":body["name"],"url":"https://demo.daily.example/rust-disable-recording","config":{}
        })).into_response(),
        ("/v1/rooms", &Method::POST) => Json(json!({
            "name":body["name"],"url":"https://demo.daily.example/rust-room","privacy":"private",
            "config":{"exp":1_767_225_600,"max_participants":6,"enable_recording":"cloud"}
        })).into_response(),
        ("/v1/rooms/rust%2Froom", &Method::GET) => Json(json!({
            "name":"rust/room","url":"https://demo.daily.example/rust-room","config":{"enable_recording":"off"}
        })).into_response(),
        ("/v1/rooms/rust-disable-recording", &Method::GET) => Json(json!({
            "name":"rust-disable-recording","url":"https://demo.daily.example/rust-disable-recording",
            "config":{"enable_recording":null}
        })).into_response(),
        ("/v1/rooms/rust%2Froom", &Method::DELETE) => StatusCode::NO_CONTENT.into_response(),
        ("/v1/rooms/rust-missing", _) => StatusCode::NOT_FOUND.into_response(),
        ("/v1/meeting-tokens", _) => Json(json!({"token":"rust-meeting-credential"})).into_response(),
        ("/v1/recordings", _) => Json(json!({"data":[
            {"id":"rust-recording","room_name":"rust/room","start_ts":1_767_225_600,"duration":2.5,"status":"finished","download_link":"https://recording.example/rust"},
            {"id":"rust-canceled","room_name":"rust/room","status":"canceled"},
            {"id":"rust-deleted","room_name":"rust/room","status":"deleted"}
        ]})).into_response(),
        ("/kit/twirp/livekit.RoomService/CreateRoom", _) => Json(json!({
            "name":body["name"],"maxParticipants":5,"activeRecording":false
        })).into_response(),
        ("/kit/twirp/livekit.RoomService/ListRooms", _) => Json(json!({"rooms":[
            {"name":"rust-different"},{"name":"rust-livekit","max_participants":3,"active_recording":true}
        ]})).into_response(),
        ("/kit/twirp/livekit.RoomService/DeleteRoom", _) if body["room"] == "rust-missing" => (
            StatusCode::NOT_FOUND, Json(json!({"code":"not_found","msg":"Room not found"}))
        ).into_response(),
        ("/kit/twirp/livekit.RoomService/DeleteRoom", _) => Json(json!({})).into_response(),
        ("/kit/twirp/livekit.Egress/ListEgress", _) => Json(json!({"items":[
            {"egressId":"rust-ready","roomName":"rust-livekit","status":"EGRESS_COMPLETE","startedAt":"1767225600000000000",
             "fileResults":[{"location":"https://recording.example/rust","duration":"2250000000"},{"location":"https://recording.example/rust-secondary"}]},
            {"egress_id":"rust-aborted","room_name":"rust-livekit","status":5,"started_at":1_767_225_600},
            {"egressId":"rust-pending","roomName":"rust-livekit"}
        ]})).into_response(),
        _ => (StatusCode::FORBIDDEN, "rust-credential-echo").into_response(),
    };
    observed
        .send(Call {
            method,
            target: uri.path_and_query().unwrap().as_str().to_owned(),
            headers,
            body,
        })
        .unwrap();
    reply
}

async fn fixture() -> (
    String,
    mpsc::UnboundedReceiver<Call>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, calls) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/v1/rooms", post(vendor))
        .route("/v1/rooms/{name}", get(vendor).delete(vendor))
        .route("/v1/meeting-tokens", post(vendor))
        .route("/v1/recordings", get(vendor))
        .route("/kit/twirp/{service}/{operation}", post(vendor))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (url, calls, server)
}

#[tokio::test]
async fn daily_disables_recording_with_explicit_null_and_reads_both_response_shapes() {
    let (url, mut calls, server) = fixture().await;
    let provider = Daily::new(
        "rust-daily-key",
        DailyConfig {
            base_url: format!("{url}/v1"),
            ..DailyConfig::default()
        },
    )
    .unwrap();
    let result = provider
        .create_room(&CreateRoomOptions {
            name: Some("rust-disable-recording".to_owned()),
            recording: Some(false),
            ..CreateRoomOptions::default()
        })
        .await
        .unwrap();
    assert_eq!(result.room.recording, Some(false));
    let call = calls.recv().await.unwrap();
    assert_eq!(call.body["properties"], json!({"enable_recording":null}));
    let room = provider
        .get_room("rust-disable-recording")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(room.recording, Some(false));
    assert_eq!(calls.recv().await.unwrap().method, Method::GET);
    server.abort();
}

#[tokio::test]
async fn daily_rooms_use_provider_wire_shapes_and_encode_room_handles() {
    let (url, mut calls, server) = fixture().await;
    let provider = Daily::new(
        "rust-daily-key",
        DailyConfig {
            base_url: format!("{url}/v1/"),
            ..DailyConfig::default()
        },
    )
    .unwrap();
    let registry = Registry::default();
    assert!(registry.get(VIDEO_ROOMS).is_none());
    registry.bond(VIDEO_ROOMS, Arc::new(provider));
    let provider = registry.require(VIDEO_ROOMS).unwrap();
    let expiry = DateTime::from_timestamp(1_767_225_600, 999_000_000);
    let created = provider
        .create_room(&CreateRoomOptions {
            name: Some("rust/room".to_owned()),
            privacy: Some(Privacy::Private),
            recording: Some(true),
            max_participants: Some(6),
            expires_at: expiry,
        })
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(created).unwrap(),
        json!({
            "name":"rust/room","url":"https://demo.daily.example/rust-room","privacy":"private","recording":true,
            "maxParticipants":6,"expiresAt":"2026-01-01T00:00:00.000Z"
        })
    );
    let call = calls.try_recv().unwrap();
    assert_eq!(call.method, Method::POST);
    assert_eq!(call.headers[header::AUTHORIZATION], "Bearer rust-daily-key");
    assert_eq!(
        call.body,
        json!({
            "name":"rust/room","privacy":"private","properties":{"exp":1_767_225_600,"max_participants":6,"enable_recording":"cloud"}
        })
    );
    let room = provider.get_room("rust/room").await.unwrap().unwrap();
    assert_eq!(room.recording, Some(false));
    assert_eq!(calls.try_recv().unwrap().target, "/v1/rooms/rust%2Froom");
    let token = provider
        .create_meeting_token(
            "rust/room",
            &CreateMeetingTokenOptions {
                is_owner: Some(false),
                user_name: Some("Rust Guest".to_owned()),
                expires_at: expiry,
            },
        )
        .await
        .unwrap();
    assert_eq!(token.expose(), "rust-meeting-credential");
    assert!(!format!("{token:?}").contains("rust-meeting-credential"));
    assert_eq!(
        calls.try_recv().unwrap().body,
        json!({
            "properties":{"room_name":"rust/room","is_owner":false,"user_name":"Rust Guest","exp":1_767_225_600}
        })
    );
    let recordings = provider.list_recordings("rust/room").await.unwrap();
    assert_eq!(
        calls.try_recv().unwrap().target,
        "/v1/recordings?room_name=rust%2Froom"
    );
    assert_eq!(
        recordings
            .iter()
            .map(|recording| recording.status)
            .collect::<Vec<_>>(),
        [
            Some(RecordingStatus::Ready),
            Some(RecordingStatus::Failed),
            Some(RecordingStatus::Deleted),
        ]
    );
    assert_eq!(recordings[0].duration, Some(2.5));
    assert_eq!(
        recordings[0].started_at,
        DateTime::from_timestamp(1_767_225_600, 0)
    );
    provider.delete_room("rust/room").await.unwrap();
    assert_eq!(calls.try_recv().unwrap().method, Method::DELETE);
    provider.delete_room("rust-missing").await.unwrap();
    assert!(provider.get_room("rust-missing").await.unwrap().is_none());
    let error = provider.get_room("rust-denied").await.unwrap_err();
    assert_eq!(error, VideoRoomError::Transport(HttpError::Rejected(403)));
    assert!(!format!("{error:?}").contains("rust-credential-echo"));
    server.abort();
}

fn livekit_claims(token: &str) -> Value {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.set_issuer(&[LIVEKIT_FIXTURE_KEY]);
    validation.validate_nbf = true;
    decode::<Value>(
        token,
        &DecodingKey::from_secret(LIVEKIT_FIXTURE_SECRET.as_bytes()),
        &validation,
    )
    .unwrap()
    .claims
}

fn service_grant(call: &Call) -> Value {
    let token = call.headers[header::AUTHORIZATION]
        .to_str()
        .unwrap()
        .strip_prefix("Bearer ")
        .unwrap();
    let claims = livekit_claims(token);
    assert!(claims.get("sub").is_none());
    assert_eq!(
        claims["exp"].as_i64().unwrap() - claims["nbf"].as_i64().unwrap(),
        600
    );
    claims["video"].clone()
}

#[tokio::test]
async fn livekit_enforces_private_rooms_signs_scoped_tokens_and_maps_egress() {
    let (url, mut calls, server) = fixture().await;
    let host = url.replacen("http://", "ws://", 1) + "/kit/";
    let config = LiveKitConfig::new(&host);
    let provider = LiveKit::new(
        LIVEKIT_FIXTURE_KEY,
        LIVEKIT_FIXTURE_SECRET,
        LiveKitConfig {
            recording_egress: Some(RecordingOutput::PerRoom(Arc::new(|name| {
                json!({"room":{"fileOutputs":[{"filepath":format!("rust-e2e/{name}.mp4")}]}})
                    .as_object()
                    .unwrap()
                    .clone()
            }))),
            ..config
        },
    )
    .unwrap();
    let public = CreateRoomOptions {
        privacy: Some(Privacy::Public),
        ..CreateRoomOptions::default()
    };
    assert_eq!(
        provider.create_room(&public).await.unwrap_err(),
        VideoRoomError::UnsupportedPublicRoom
    );
    assert!(calls.try_recv().is_err());
    let expires_at = Some(Utc::now() + TimeDelta::minutes(2));
    let request = CreateRoomOptions {
        name: Some("rust-livekit".to_owned()),
        recording: Some(true),
        max_participants: Some(5),
        expires_at,
        ..CreateRoomOptions::default()
    };
    let created = provider.create_room(&request).await.unwrap();
    assert_eq!(created.room.privacy, Some(Privacy::Private));
    assert_eq!(created.room.recording, Some(true));
    assert_eq!(created.room.url, host.trim_end_matches('/'));
    assert_eq!(created.room.expires_at, expires_at);
    let owner = created.token.as_ref().unwrap();
    let claims = livekit_claims(owner.expose());
    assert!(
        claims["sub"]
            .as_str()
            .is_some_and(|identity| Uuid::parse_str(identity).is_ok())
    );
    assert_eq!(
        claims["video"],
        json!({
            "room":"rust-livekit","roomJoin":true,"roomAdmin":true,"canPublish":true,"canSubscribe":true,
            "canPublishData":true,"canUpdateOwnMetadata":true
        })
    );
    assert!(!format!("{created:?}").contains(owner.expose()));
    let wire = serde_json::to_value(&created).unwrap();
    assert_eq!(wire["token"].as_str(), Some(owner.expose()));
    let call = calls.try_recv().unwrap();
    assert_eq!(call.target, "/kit/twirp/livekit.RoomService/CreateRoom");
    assert_eq!(service_grant(&call), json!({"roomCreate":true}));
    assert_eq!(call.body["name"], "rust-livekit");
    assert_eq!(call.body["maxParticipants"], 5);
    assert!((118..=120).contains(&call.body["emptyTimeout"].as_i64().unwrap()));
    assert_eq!(
        call.body["egress"]["room"]["fileOutputs"][0]["filepath"],
        "rust-e2e/rust-livekit.mp4"
    );
    let guest = provider
        .create_meeting_token(
            "rust-livekit",
            &CreateMeetingTokenOptions {
                user_name: Some("Rust Guest".to_owned()),
                ..CreateMeetingTokenOptions::default()
            },
        )
        .await
        .unwrap();
    let claims = livekit_claims(guest.expose());
    assert_eq!(claims["sub"], "Rust Guest");
    assert_eq!(claims["video"]["roomAdmin"], false);
    assert_eq!(
        claims["exp"].as_i64().unwrap() - claims["nbf"].as_i64().unwrap(),
        21600
    );
    let room = provider.get_room("rust-livekit").await.unwrap().unwrap();
    assert_eq!(room.max_participants, Some(3));
    let call = calls.try_recv().unwrap();
    assert_eq!(call.body, json!({"names":["rust-livekit"]}));
    assert_eq!(service_grant(&call), json!({"roomList":true}));
    assert!(provider.get_room("rust-missing").await.unwrap().is_none());
    calls.try_recv().unwrap();
    provider.delete_room("rust-missing").await.unwrap();
    let call = calls.try_recv().unwrap();
    assert_eq!(call.body, json!({"room":"rust-missing"}));
    assert_eq!(service_grant(&call), json!({"roomCreate":true}));
    let recordings = provider.list_recordings("rust-livekit").await.unwrap();
    let call = calls.try_recv().unwrap();
    assert_eq!(call.body, json!({"roomName":"rust-livekit"}));
    assert_eq!(service_grant(&call), json!({"roomRecord":true}));
    assert_eq!(recordings[0].duration, Some(2.25));
    assert_eq!(
        recordings[0].started_at,
        DateTime::from_timestamp(1_767_225_600, 0)
    );
    assert_eq!(recordings[0].started_at, recordings[1].started_at);
    assert_eq!(
        recordings[0].download_url.as_deref(),
        Some("https://recording.example/rust")
    );
    assert_eq!(
        recordings
            .iter()
            .map(|recording| recording.status)
            .collect::<Vec<_>>(),
        [
            Some(RecordingStatus::Ready),
            Some(RecordingStatus::Failed),
            Some(RecordingStatus::Processing)
        ]
    );
    let no_storage = LiveKit::new(
        LIVEKIT_FIXTURE_KEY,
        LIVEKIT_FIXTURE_SECRET,
        LiveKitConfig::new(host),
    )
    .unwrap();
    assert_eq!(
        no_storage.create_room(&request).await.unwrap_err(),
        VideoRoomError::MissingRecordingOutput
    );
    assert!(calls.try_recv().is_err());
    server.abort();
}

async fn isolate_live_room(provider: &dyn VideoRoomsProvider, recording: Option<bool>) {
    let name = format!("rust-{}", Uuid::new_v4().simple());
    let expiry = Utc::now() + TimeDelta::minutes(10);
    let created = provider
        .create_room(&CreateRoomOptions {
            name: Some(name.clone()),
            expires_at: Some(expiry),
            max_participants: Some(2),
            privacy: Some(Privacy::Private),
            recording,
        })
        .await;
    if created.is_err() {
        let _ = provider.delete_room(&name).await;
    }
    let created = created.unwrap();
    let found = provider.get_room(&name).await;
    let token = provider
        .create_meeting_token(
            &name,
            &CreateMeetingTokenOptions {
                is_owner: Some(false),
                user_name: Some("Rust Conformance".to_owned()),
                expires_at: Some(expiry),
            },
        )
        .await;
    let recordings = provider.list_recordings(&name).await;
    let deleted = provider.delete_room(&name).await;
    if deleted.is_err() {
        provider.delete_room(&name).await.unwrap();
    }
    let absent = provider.get_room(&name).await;
    assert_eq!(created.room.name, name);
    if let Some(recording) = recording {
        assert_eq!(created.room.recording, Some(recording));
    }
    assert_eq!(found.unwrap().unwrap().name, name);
    assert!(!token.unwrap().expose().is_empty());
    assert!(recordings.unwrap().is_empty());
    assert!(absent.unwrap().is_none());
}

#[tokio::test]
#[ignore = "requires an explicitly configured Daily.co test account"]
async fn daily_live_creates_reads_lists_and_removes_an_isolated_room() {
    let provider = Daily::from_env().unwrap();
    isolate_live_room(&provider, Some(false)).await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured LiveKit test project"]
async fn livekit_live_creates_reads_lists_and_removes_an_isolated_room() {
    let provider = LiveKit::from_env().unwrap();
    isolate_live_room(&provider, None).await;
}

#[tokio::test]
#[ignore = "requires the published provider and an explicitly configured LiveKit test project"]
async fn livekit_live_room_and_signed_join_claims_match_the_published_provider() {
    let module = std::env::var_os("MOLECULE_TEST_LIVEKIT_JS_MODULE").unwrap();
    let provider = LiveKit::from_env().unwrap();
    let room_name = format!("rust-livekit-{}", Uuid::new_v4().simple());
    let expiry = Utc::now() + TimeDelta::minutes(5);
    let expiry_text = expiry.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let result = async {
        provider
            .create_room(&CreateRoomOptions {
                name: Some(room_name.clone()),
                expires_at: Some(expiry),
                max_participants: Some(2),
                privacy: Some(Privacy::Private),
                ..Default::default()
            })
            .await
            .map_err(|_| "creation of the isolated LiveKit room failed")?;
        let room = provider
            .get_room(&room_name)
            .await
            .map_err(|_| "native room lookup failed")?
            .ok_or("isolated LiveKit room was missing")?;
        let recordings = provider
            .list_recordings(&room_name)
            .await
            .map_err(|_| "native scoped recording lookup failed")?;
        let token = provider
            .create_meeting_token(
                &room_name,
                &CreateMeetingTokenOptions {
                    is_owner: Some(false),
                    user_name: Some("Rust LiveKit fixture".into()),
                    expires_at: Some(expiry),
                },
            )
            .await
            .map_err(|_| "native token issue failed")?;
        let key = std::env::var("LIVEKIT_API_KEY").map_err(|_| "LiveKit API key is unavailable")?;
        let secret =
            std::env::var("LIVEKIT_API_SECRET").map_err(|_| "LiveKit API secret is unavailable")?;
        let mut validation = Validation::new(Algorithm::HS256);
        validation.set_issuer(&[key]);
        let claims = decode::<Value>(
            token.expose(),
            &DecodingKey::from_secret(secret.as_bytes()),
            &validation,
        )
        .map_err(|_| "native token verification failed")?
        .claims;
        let grant = &claims["video"];
        let native = json!({
            "roomMatches": room.name == room_name,
            "secureJoin": room.url.starts_with("wss://"),
            "maxParticipants": room.max_participants,
            "recording": room.recording,
            "recordingCount": recordings.len(),
            "grant": {
                "scoped": grant["room"] == room_name,
                "join": grant["roomJoin"],
                "publish": grant["canPublish"],
                "subscribe": grant["canSubscribe"],
                "admin": grant["roomAdmin"].as_bool().unwrap_or(false),
                "identityMatches": claims["sub"] == "Rust LiveKit fixture",
                "expiresOnTime": claims["exp"].as_i64().is_some_and(|actual| actual.abs_diff(expiry.timestamp()) <= 2),
            },
        });

        let mut node = tokio::process::Command::new("node");
        node.env_clear()
            .kill_on_drop(true)
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/livekit-reference.mjs"
            ))
            .arg(module)
            .arg(&room_name)
            .arg(&expiry_text);
        for name in [
            "PATH",
            "LIVEKIT_URL",
            "LIVEKIT_API_KEY",
            "LIVEKIT_API_SECRET",
        ] {
            node.env(
                name,
                std::env::var_os(name).ok_or("LiveKit reference input is unavailable")?,
            );
        }
        for name in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "no_proxy",
            "NODE_EXTRA_CA_CERTS",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
        ] {
            if let Some(value) = std::env::var_os(name) {
                node.env(name, value);
            }
        }
        node.env("NODE_USE_SYSTEM_CA", "1")
            .env("NODE_USE_ENV_PROXY", "1");
        let output = tokio::time::timeout(std::time::Duration::from_secs(35), node.output())
            .await
            .map_err(|_| "published LiveKit reference timed out")?
            .map_err(|_| "published LiveKit reference failed to start")?;
        if !output.status.success() {
            let failure: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
            return Err(match failure["stage"].as_str() {
                Some("room") => "published LiveKit room lookup failed",
                Some("recordings") => "published LiveKit recording lookup failed",
                Some("token") => "published LiveKit token verification failed",
                _ => "published LiveKit reference failed to initialize",
            });
        }
        let reference: Value = serde_json::from_slice(&output.stdout)
            .map_err(|_| "published LiveKit reference emitted an invalid report")?;
        Ok((native, reference))
    }
    .await;

    if provider.delete_room(&room_name).await.is_err() {
        provider
            .delete_room(&room_name)
            .await
            .expect("isolated LiveKit room cleanup failed");
    }
    assert!(provider.get_room(&room_name).await.unwrap().is_none());
    let (native, reference) = result.unwrap();
    assert_eq!(native, reference);
    assert_eq!(
        native,
        json!({
            "roomMatches": true,
            "secureJoin": true,
            "maxParticipants": 2,
            "recording": false,
            "recordingCount": 0,
            "grant": {"scoped": true, "join": true, "publish": true, "subscribe": true,
                      "admin": false, "identityMatches": true, "expiresOnTime": true},
        })
    );
}
