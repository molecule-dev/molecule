use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use async_trait::async_trait;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    bond::Registry,
    http::HttpError,
    video_meetings::{
        CreateMeeting, ListMeetings, ListType, MeetingFields, MeetingType, Recording, Settings,
        UpdateMeeting, VIDEO_MEETINGS, VideoMeetingsProvider, provider,
    },
};
use molecule_api_video_meetings_zoom::{
    AccessTokenResolver, AccountCredentials, Config, Credentials, Zoom,
};
use serde_json::{Value, json};
use zeroize::Zeroizing;

#[tokio::test]
async fn zoom_uses_cached_account_credentials_for_full_meeting_lifecycle() {
    let fixture = Fixture::new().await;
    let registry = Registry::default();
    assert!(provider(&registry).is_err());
    let zoom = Zoom::new(
        fixture.config(),
        Credentials::Account(AccountCredentials {
            account_id: "rust-account=zoom".into(),
            client_id: "rust-zoom-client".into(),
            client_secret: Zeroizing::new("rust-zoom-fixture-secret".into()),
        }),
    )
    .unwrap();
    registry.bond(VIDEO_MEETINGS, Arc::new(zoom));
    let provider = provider(&registry).unwrap();
    let start_time = "2026-05-04T09:00:00-04:00".parse().unwrap();
    let options = CreateMeeting {
        topic: "rust-video-appointment".into(),
        kind: Some(MeetingType::Recurring),
        fields: MeetingFields {
            start_time: Some(start_time),
            duration_minutes: Some(25),
            timezone: Some("America/New_York".into()),
            settings: Some(Settings {
                waiting_room: Some(true),
                host_video: Some(false),
                auto_recording: Some(Recording::Local),
                extra: BTreeMap::from([("approval_type".into(), json!(2))]),
                ..Settings::default()
            }),
            ..MeetingFields::default()
        },
    };
    let meeting = provider.create_meeting(options, None).await.unwrap();
    assert_eq!(meeting.id, "585701");
    assert_eq!(meeting.meeting_code.as_deref(), Some("585701"));
    assert_eq!(meeting.kind, Some(MeetingType::Recurring));
    assert_eq!(meeting.join_url, "https://zoom.example.test/rust-join");
    assert!(meeting.start_url.is_some());
    assert_eq!(meeting.fields.start_time, Some(start_time));
    let settings = meeting.fields.settings.unwrap();
    assert_eq!(settings.host_video, Some(false));
    assert_eq!(settings.auto_recording, Some(Recording::Local));
    assert_eq!(settings.extra["approval_type"], 2);

    let expected = json!({
        "topic": "rust-video-appointment", "type": 8, "start_time": "2026-05-04T13:00:00.000Z",
        "duration": 25, "timezone": "America/New_York",
        "settings": {"waiting_room": true, "host_video": false, "auto_recording": "local", "approval_type": 2},
    });
    assert_eq!(
        fixture.state.create.lock().unwrap().as_ref(),
        Some(&expected)
    );
    let patch = UpdateMeeting {
        topic: Some("rust-video-edited".into()),
        ..UpdateMeeting::default()
    };
    let edited = provider.update_meeting("585701", patch).await.unwrap();
    assert_eq!(edited.topic, "rust-video-edited");
    assert_eq!(
        fixture.state.patch.lock().unwrap().as_ref(),
        Some(&json!({"topic":"rust-video-edited"}))
    );
    let page = provider
        .list_meetings(
            "rust-host+me@example.test",
            ListMeetings {
                kind: Some(ListType::Upcoming),
                page_size: Some(5),
                page_token: Some("rust-page: a+b=".into()),
            },
        )
        .await
        .unwrap();
    assert_eq!(page.next_page_token.as_deref(), Some("rust-next"));
    assert_eq!(page.meetings[0].kind, Some(MeetingType::Recurring));
    assert_eq!(page.meetings[1].id, "rust-spare-meeting");
    assert_eq!(
        page.meetings[1]
            .fields
            .settings
            .as_ref()
            .unwrap()
            .auto_recording,
        Some(Recording::None)
    );
    assert!(provider.get_meeting("rust-absent").await.unwrap().is_none());
    provider.delete_meeting("585701").await.unwrap();
    provider.delete_meeting("585701").await.unwrap();
    assert!(provider.get_meeting("585701").await.unwrap().is_none());
    assert_eq!(fixture.state.token_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn zoom_resolves_user_tokens_and_never_leaks_provider_error_payloads() {
    let fixture = Fixture::new().await;
    let resolver = Arc::new(Resolver::default());
    let zoom = Zoom::new(fixture.config(), Credentials::Resolver(resolver.clone())).unwrap();
    let (first, second) = tokio::join!(
        zoom.get_meeting("rust-absent"),
        zoom.get_meeting("rust-refused")
    );
    assert!(first.unwrap().is_none());
    let failure = second.err().unwrap();
    assert_eq!(failure, HttpError::Rejected(403));
    assert!(!failure.to_string().contains("rust-private-vendor-secret"));
    assert_eq!(resolver.calls.load(Ordering::SeqCst), 2);
    assert_eq!(fixture.state.token_calls.load(Ordering::SeqCst), 0);
    let config = Config {
        api_url: "http://example.test/rust-api".into(),
        ..Config::default()
    };
    assert!(matches!(
        Zoom::new(config, Credentials::Resolver(resolver)),
        Err(HttpError::InvalidConfiguration)
    ));
}

#[derive(Default)]
struct Resolver {
    calls: AtomicUsize,
}

#[async_trait]
impl AccessTokenResolver for Resolver {
    async fn access_token(&self) -> Result<Zeroizing<String>, HttpError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(Zeroizing::new("rust-zoom-user-token".into()))
    }
}

#[derive(Default)]
struct FixtureState {
    token_calls: AtomicUsize,
    create: Mutex<Option<Value>>,
    patch: Mutex<Option<Value>>,
    meeting: Mutex<Option<Value>>,
}

struct Fixture {
    state: Arc<FixtureState>,
    endpoint: String,
    task: tokio::task::JoinHandle<()>,
}

impl Fixture {
    async fn new() -> Self {
        let state = Arc::new(FixtureState::default());
        let app = Router::new()
            .route("/oauth/token", post(account_token))
            .route("/v2/users/{user}/meetings", post(create).get(list))
            .route("/v2/meetings/{id}", get(read).patch(patch).delete(remove))
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            state,
            endpoint,
            task,
        }
    }

    fn config(&self) -> Config {
        Config {
            api_url: format!("{}/v2", self.endpoint),
            oauth_url: format!("{}/oauth/token", self.endpoint),
            ..Config::default()
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn account_token(
    State(state): State<Arc<FixtureState>>,
    Query(query): Query<BTreeMap<String, String>>,
    headers: HeaderMap,
) -> Json<Value> {
    assert_eq!(query["grant_type"], "account_credentials");
    assert_eq!(query["account_id"], "rust-account=zoom");
    let basic = STANDARD.encode("rust-zoom-client:rust-zoom-fixture-secret");
    assert!(headers[header::AUTHORIZATION] == format!("Basic {basic}"));
    state.token_calls.fetch_add(1, Ordering::SeqCst);
    Json(json!({"access_token":"rust-zoom-account-token","expires_in":3600}))
}

async fn create(
    Path(user): Path<String>,
    State(state): State<Arc<FixtureState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> (StatusCode, Json<Value>) {
    require_bearer(&headers);
    assert_eq!(user, "me");
    *state.create.lock().unwrap() = Some(payload.clone());
    let response = json!({
        "id":585701, "topic":payload["topic"], "duration":payload["duration"],
        "join_url":"https://zoom.example.test/rust-join", "start_url":"https://zoom.example.test/rust-host-only",
        "start_time":payload["start_time"], "timezone":payload["timezone"],
        "type":payload["type"], "settings":payload["settings"],
    });
    *state.meeting.lock().unwrap() = Some(response.clone());
    (StatusCode::CREATED, Json(response))
}

async fn read(
    Path(id): Path<String>,
    State(state): State<Arc<FixtureState>>,
    headers: HeaderMap,
) -> Response {
    require_bearer(&headers);
    if id == "rust-refused" {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"message":"rust-private-vendor-secret"})),
        )
            .into_response();
    }
    if id == "585701"
        && let Some(meeting) = state.meeting.lock().unwrap().as_ref()
    {
        return Json(meeting.clone()).into_response();
    }
    StatusCode::NOT_FOUND.into_response()
}

async fn patch(
    Path(id): Path<String>,
    State(state): State<Arc<FixtureState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> StatusCode {
    require_bearer(&headers);
    assert_eq!(id, "585701");
    state.meeting.lock().unwrap().as_mut().unwrap()["topic"] = payload["topic"].clone();
    *state.patch.lock().unwrap() = Some(payload);
    StatusCode::NO_CONTENT
}

async fn remove(
    Path(id): Path<String>,
    State(state): State<Arc<FixtureState>>,
    headers: HeaderMap,
) -> StatusCode {
    require_bearer(&headers);
    if id == "585701" && state.meeting.lock().unwrap().take().is_some() {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    }
}

async fn list(
    Path(user): Path<String>,
    State(state): State<Arc<FixtureState>>,
    Query(params): Query<BTreeMap<String, String>>,
    headers: HeaderMap,
) -> Json<Value> {
    require_bearer(&headers);
    assert_eq!(user, "rust-host+me@example.test");
    assert_eq!(params["type"], "upcoming");
    assert_eq!(params["page_size"], "5");
    assert_eq!(params["next_page_token"], "rust-page: a+b=");
    let meeting = state.meeting.lock().unwrap().clone().unwrap();
    Json(json!({
        "meetings": [meeting, {"id":"rust-spare-meeting","type":3,"settings":{"auto_recording":"none"}}],
        "next_page_token": "rust-next",
    }))
}

fn require_bearer(headers: &HeaderMap) {
    let bearer = &headers[header::AUTHORIZATION];
    assert!(bearer == "Bearer rust-zoom-user-token" || bearer == "Bearer rust-zoom-account-token");
}
