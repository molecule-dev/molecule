use std::{collections::BTreeMap, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    body::to_bytes,
    extract::Request,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use molecule_api::{
    bond::{Configure, Registry},
    calendar::{
        Attendee, BusyBlock, CALENDAR, CalendarClient, CalendarClientError, CalendarCredentials,
        CalendarError, CalendarEvent, CalendarProvider, EventUpdate, FindFreeSlotsOptions,
        ListEventsOptions, OrderBy, compute_free_slots, provider,
    },
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_calendar_providers::{GoogleCalendar, MicrosoftCalendar, Options};
use serde_json::{Value, json};
use tokio::{net::TcpListener, task::JoinHandle};

const START: &str = "2026-05-12T08:00:00Z";
const END: &str = "2026-05-12T11:00:00Z";
const CALENDAR_ID: &str = "rust-calendar/one";
const EVENT_ID: &str = "rust-event/one";

#[tokio::test]
#[ignore = "requires configured Google OAuth application credentials and submits a synthetic grant"]
async fn google_calendar_live_rejects_synthetic_refresh_grant() {
    let provider = GoogleCalendar::new(Options::google()).unwrap();
    rejected_synthetic_refresh(&provider, "rust-calendar-google-invalid-refresh").await;
}

#[tokio::test]
#[ignore = "requires configured Microsoft OAuth application credentials and submits a synthetic grant"]
async fn microsoft_calendar_live_rejects_synthetic_refresh_grant() {
    let provider = MicrosoftCalendar::new(Options::microsoft()).unwrap();
    rejected_synthetic_refresh(&provider, "rust-calendar-microsoft-invalid-refresh").await;
}

async fn rejected_synthetic_refresh(provider: &dyn CalendarProvider, fixture: &str) {
    let result = provider
        .list_calendars(&CalendarCredentials {
            access_token: SecretValue::new("rust-expired-calendar-access"),
            refresh_token: SecretValue::new(fixture),
            expires_at: Some(0),
        })
        .await;
    let error =
        result.expect_err("a synthetic expired calendar grant cannot issue an access token");
    assert!(
        matches!(error, CalendarError::Refresh(HttpError::Rejected(400))),
        "calendar grant was rejected outside the expected token response: {error}"
    );
}

struct Fixture {
    origin: String,
    task: JoinHandle<()>,
}

impl Fixture {
    async fn start(router: Router) -> Self {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", socket.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
        Self { origin, task }
    }

    fn options(&self, api_prefix: &str) -> Options {
        Options {
            api_endpoint: format!("{}{api_prefix}", self.origin),
            token_endpoint: format!("{}/token", self.origin),
            client_id: Some("rust-fixture-client".to_owned()),
            client_secret: Some(SecretValue::new("rust-fixture-config")),
            timeout: Duration::from_secs(4),
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn creds(access: &str, expires_at: Option<i64>) -> CalendarCredentials {
    CalendarCredentials {
        access_token: SecretValue::new(access),
        refresh_token: SecretValue::new("rust-fixture-refresh"),
        expires_at,
    }
}

fn list_options() -> ListEventsOptions {
    ListEventsOptions {
        time_min: START.to_owned(),
        time_max: END.to_owned(),
        single_events: None,
        order_by: Some(OrderBy::Updated),
        max_results: Some(3),
    }
}

fn availability_options() -> FindFreeSlotsOptions {
    FindFreeSlotsOptions {
        time_min: START.to_owned(),
        time_max: END.to_owned(),
        duration_minutes: 30.0,
        time_zone: Some("UTC".to_owned()),
    }
}

fn event() -> CalendarEvent {
    CalendarEvent {
        id: Some("rust-client-id-ignored".to_owned()),
        summary: "rust-fixture-event".to_owned(),
        description: Some(String::new()),
        start: "2026-05-12".to_owned(),
        end: "2026-05-13".to_owned(),
        all_day: Some(true),
        time_zone: Some("America/Toronto".to_owned()),
        attendees: Some(vec![Attendee {
            email: "rust-fixture@example.invalid".to_owned(),
            display_name: Some("Rust Fixture".to_owned()),
            optional: Some(true),
            response_status: None,
        }]),
        ..CalendarEvent::default()
    }
}

fn json_response(value: Value) -> Response {
    Json(value).into_response()
}

fn query(raw: Option<&str>) -> BTreeMap<String, String> {
    url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
        .into_owned()
        .collect()
}

async fn google_fixture(request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let body = to_bytes(body, 4096).await.unwrap();
    let path = parts.uri.path();
    if path == "/token" {
        assert_eq!(parts.method, "POST");
        assert_eq!(
            parts.headers["content-type"],
            "application/x-www-form-urlencoded"
        );
        let fields = query(Some(std::str::from_utf8(&body).unwrap()));
        assert_eq!(fields.len(), 4);
        assert_eq!(fields["client_id"], "rust-fixture-client");
        assert_eq!(fields["client_secret"], "rust-fixture-config");
        assert_eq!(fields["refresh_token"], "rust-fixture-refresh");
        assert_eq!(fields["grant_type"], "refresh_token");
        return json_response(json!({
            "access_token": "rust-google-access",
            "refresh_token": "rust-google-ignored",
            "expires_in": 120
        }));
    }
    if parts.headers["authorization"] == "Bearer rust-expired" {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let method = parts.method.as_str();
    if path == "/calendar/v3/users/me/calendarList" {
        assert_eq!(method, "GET");
        assert!(
            parts.headers["authorization"] == "Bearer rust-google-access"
                || parts.headers["authorization"] == "Bearer rust-separate-user"
        );
        return json_response(json!({ "items": [{
            "id": CALENDAR_ID, "summary": "Rust Calendar", "primary": true, "timeZone": "UTC"
        }] }));
    }

    assert_eq!(parts.headers["authorization"], "Bearer rust-google-access");
    let raw_event = json!({
        "id": EVENT_ID,
        "summary": "Rust provider event",
        "start": { "date": "2026-05-12" },
        "end": { "date": "2026-05-13" },
        "organizer": { "self": true },
        "attendees": [{ "email": "rust-fixture@example.invalid", "responseStatus": "accepted" }, {}]
    });
    match (method, path) {
        ("GET", "/calendar/v3/calendars/rust-calendar%2Fone/events") => {
            let query = query(parts.uri.query());
            assert_eq!(query["timeMin"], START);
            assert_eq!(query["timeMax"], END);
            assert_eq!(query["singleEvents"], "true");
            assert_eq!(query["orderBy"], "updated");
            assert_eq!(query["maxResults"], "3");
            json_response(json!({ "items": [raw_event] }))
        }
        ("POST", "/calendar/v3/calendars/rust-calendar%2Fone/events") => {
            let body = serde_json::from_slice::<Value>(&body).unwrap();
            assert_eq!(
                body,
                json!({
                    "summary": "rust-fixture-event",
                    "description": "",
                    "start": { "date": "2026-05-12" },
                    "end": { "date": "2026-05-13" },
                    "attendees": [{
                        "email": "rust-fixture@example.invalid", "optional": true, "displayName": "Rust Fixture"
                    }]
                })
            );
            json_response(raw_event)
        }
        ("PATCH", "/calendar/v3/calendars/rust-calendar%2Fone/events/rust-event%2Fone") => {
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({ "attendees": [] })
            );
            json_response(raw_event)
        }
        ("DELETE", "/calendar/v3/calendars/rust-calendar%2Fone/events/rust-event%2Fone") => {
            StatusCode::NO_CONTENT.into_response()
        }
        ("POST", "/calendar/v3/freeBusy") => {
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({
                    "timeMin": START, "timeMax": END, "timeZone": "UTC", "items": [{ "id": CALENDAR_ID }]
                })
            );
            json_response(json!({ "calendars": { (CALENDAR_ID): { "busy": [
                {"start":"2026-05-12T08:30:00Z","end":"2026-05-12T09:30:00Z"}
            ] } } }))
        }
        _ => panic!("unexpected calendar fixture request"),
    }
}

#[tokio::test]
async fn google_calendar_contract_isolates_users_and_retries_unauthorized_once() {
    let fixture = Fixture::start(Router::new().fallback(google_fixture)).await;
    let google = Arc::new(GoogleCalendar::new(fixture.options("/calendar/v3")).unwrap());
    let registry = Registry::default();
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    let other_application = Registry::default();
    let calendar = CalendarClient::new(&registry);
    let other_calendar = CalendarClient::new(&other_application);
    let expired = creds("rust-expired", None);
    assert!(provider(&registry).is_err());
    assert!(!calendar.has_provider());
    assert!(calendar.optional_provider().is_none());
    let missing = calendar.list_calendars(&expired).await.unwrap_err();
    assert!(matches!(missing, CalendarClientError::NotConfigured { .. }));
    assert_eq!(
        missing.to_string(),
        "Calendar provider not configured. Call setProvider() first."
    );
    calendar.set_provider(google.clone()).unwrap();
    assert!(calendar.set_provider(google.clone()).is_err());
    registry.bond_named(CALENDAR, "google", google);
    assert!(calendar.has_provider());
    assert!(!other_calendar.has_provider());
    assert!(Arc::ptr_eq(
        &calendar.optional_provider().unwrap(),
        &registry.require_named(CALENDAR, "google").unwrap()
    ));
    let calendars = calendar.list_calendars(&expired).await.unwrap();
    assert_eq!(calendars.data[0].primary, Some(true));
    let active = calendars.credentials.unwrap();
    assert_eq!(active.access_token.expose(), "rust-google-access");
    assert_eq!(active.refresh_token.expose(), "rust-fixture-refresh");
    assert!(
        active
            .expires_at
            .is_some_and(|value| value > chrono::Utc::now().timestamp_millis())
    );
    assert!(!format!("{active:?}").contains(active.access_token.expose()));
    let separate = calendar
        .list_calendars(&creds("rust-separate-user", None))
        .await
        .unwrap();
    assert!(separate.credentials.is_none());

    let result = calendar
        .list_events(&active, CALENDAR_ID, &list_options())
        .await
        .unwrap();
    assert!(result.credentials.is_none());
    assert_eq!(
        result.data[0].metadata.as_ref().unwrap()["organizer"]["self"],
        true
    );
    assert_eq!(result.data[0].start, "2026-05-12");
    assert_eq!(result.data[0].all_day, Some(true));
    assert_eq!(result.data[0].attendees.as_ref().unwrap().len(), 1);
    assert_eq!(
        calendar
            .create_event(&active, CALENDAR_ID, event())
            .await
            .unwrap()
            .data
            .id
            .as_deref(),
        Some(EVENT_ID)
    );
    let update = EventUpdate {
        attendees: Some(Vec::new()),
        ..EventUpdate::default()
    };
    calendar
        .update_event(&active, CALENDAR_ID, EVENT_ID, update)
        .await
        .unwrap();
    calendar
        .delete_event(&active, CALENDAR_ID, EVENT_ID)
        .await
        .unwrap();
    let busy = calendar
        .find_free_slots(&active, &[CALENDAR_ID.to_owned()], &availability_options())
        .await
        .unwrap();
    assert_eq!(busy.data.busy.len(), 1);
    assert_eq!(busy.data.free_slots.len(), 4);
    assert_eq!(busy.data.free_slots[1].start, "2026-05-12T09:30:00.000Z");
}

async fn microsoft_fixture(request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let body = to_bytes(body, 4096).await.unwrap();
    let path = parts.uri.path();
    if path == "/token" {
        assert_eq!(parts.method, "POST");
        assert_eq!(
            parts.headers["content-type"],
            "application/x-www-form-urlencoded"
        );
        let fields = query(Some(std::str::from_utf8(&body).unwrap()));
        assert_eq!(fields["client_id"], "rust-fixture-client");
        assert_eq!(fields["client_secret"], "rust-fixture-config");
        assert_eq!(fields["refresh_token"], "rust-fixture-refresh");
        assert_eq!(fields["grant_type"], "refresh_token");
        assert_eq!(
            fields["scope"],
            "https://graph.microsoft.com/.default offline_access"
        );
        return json_response(json!({
            "access_token": "rust-microsoft-access",
            "refresh_token": "rust-microsoft-rotated",
            "expires_in": 120
        }));
    }
    assert_eq!(
        parts.headers["authorization"],
        "Bearer rust-microsoft-access"
    );
    let raw_event = json!({
        "id": EVENT_ID,
        "subject": "Rust Graph event",
        "bodyPreview": "Rust event preview",
        "start": { "dateTime": "2026-05-12T08:00:00.0000000", "timeZone": "UTC" },
        "end": { "dateTime": "2026-05-12T09:00:00+02:00", "timeZone": "UTC" },
        "onlineMeeting": { "joinUrl": "https://example.invalid/rust-meeting" },
        "showAs": "oof",
        "attendees": [{ "type": "required", "emailAddress": { "address": "rust-fixture@example.invalid" }, "status": { "response": "accepted" } }, {}]
    });
    match (parts.method.as_str(), path) {
        ("GET", "/v1.0/me/calendars") => json_response(json!({ "value": [{
            "id": CALENDAR_ID, "name": "Rust Calendar", "isDefaultCalendar": true, "canEdit": true
        }] })),
        ("GET", "/v1.0/me/calendars/rust-calendar%2Fone/calendarView") => {
            let query = query(parts.uri.query());
            assert_eq!(query["startDateTime"], START);
            assert_eq!(query["endDateTime"], END);
            assert_eq!(query["$orderby"], "lastModifiedDateTime");
            assert_eq!(query["$top"], "3");
            json_response(json!({ "value": [raw_event] }))
        }
        ("POST", "/v1.0/me/calendars/rust-calendar%2Fone/events") => {
            let body = serde_json::from_slice::<Value>(&body).unwrap();
            assert_eq!(
                body,
                json!({
                    "subject": "rust-fixture-event",
                    "body": { "contentType": "text", "content": "" },
                    "start": { "dateTime": "2026-05-12T00:00:00", "timeZone": "UTC" },
                    "end": { "dateTime": "2026-05-13T00:00:00", "timeZone": "UTC" },
                    "isAllDay": true,
                    "attendees": [{
                        "type": "optional",
                        "emailAddress": { "address": "rust-fixture@example.invalid", "name": "Rust Fixture" }
                    }]
                })
            );
            json_response(raw_event)
        }
        ("PATCH", "/v1.0/me/calendars/rust-calendar%2Fone/events/rust-event%2Fone") => {
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({ "attendees": [] })
            );
            json_response(raw_event)
        }
        ("DELETE", "/v1.0/me/calendars/rust-calendar%2Fone/events/rust-event%2Fone") => {
            StatusCode::NO_CONTENT.into_response()
        }
        ("POST", "/v1.0/me/calendar/getSchedule") => {
            assert_eq!(parts.headers["prefer"], "outlook.timezone=\"UTC\"");
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({
                    "schedules": [CALENDAR_ID],
                    "startTime": { "dateTime": START, "timeZone":"UTC" },
                    "endTime": { "dateTime": END, "timeZone":"UTC" },
                    "availabilityViewInterval": 30
                })
            );
            json_response(
                json!({ "value": [{ "scheduleId": CALENDAR_ID, "scheduleItems": [
                {
                    "status":"workingElsewhere",
                    "start":{"dateTime":"2026-05-12T08:30:00","timeZone":"UTC"},
                    "end":{"dateTime":"2026-05-12T09:30:00","timeZone":"UTC"}
                },
                {"status":"free","start":{"dateTime":START},"end":{"dateTime":END}}
            ] }] }),
            )
        }
        _ => panic!("unexpected calendar fixture request"),
    }
}

#[tokio::test]
async fn microsoft_calendar_contract_refreshes_early_and_preserves_graph_status() {
    let fixture = Fixture::start(Router::new().fallback(microsoft_fixture)).await;
    let microsoft = MicrosoftCalendar::new(fixture.options("/v1.0")).unwrap();
    let expired = creds("rust-must-not-send", Some(0));
    let calendars = microsoft.list_calendars(&expired).await.unwrap();
    assert_eq!(calendars.data[0].access_role.as_deref(), Some("writer"));
    let active = calendars.credentials.unwrap();
    assert_eq!(active.refresh_token.expose(), "rust-microsoft-rotated");
    let result = microsoft
        .list_events(&active, CALENDAR_ID, &list_options())
        .await
        .unwrap();
    assert!(result.credentials.is_none());
    let event_view = &result.data[0];
    assert_eq!(event_view.start, "2026-05-12T08:00:00.0000000Z");
    assert_eq!(event_view.end, "2026-05-12T09:00:00+02:00");
    assert_eq!(
        event_view.description.as_deref(),
        Some("Rust event preview")
    );
    assert_eq!(event_view.status.as_deref(), Some("confirmed"));
    assert_eq!(event_view.attendees.as_ref().unwrap()[0].optional, None);
    assert_eq!(
        event_view.hangout_link.as_deref(),
        Some("https://example.invalid/rust-meeting")
    );
    microsoft
        .create_event(&active, CALENDAR_ID, event())
        .await
        .unwrap();
    let update = EventUpdate {
        attendees: Some(Vec::new()),
        ..EventUpdate::default()
    };
    microsoft
        .update_event(&active, CALENDAR_ID, EVENT_ID, update)
        .await
        .unwrap();
    microsoft
        .delete_event(&active, CALENDAR_ID, EVENT_ID)
        .await
        .unwrap();
    let availability = microsoft
        .find_free_slots(&active, &[CALENDAR_ID.to_owned()], &availability_options())
        .await
        .unwrap();
    assert_eq!(availability.data.busy.len(), 1);
    assert_eq!(availability.data.free_slots.len(), 4);
}

#[tokio::test]
async fn calendar_errors_are_redacted_and_retry_is_bounded() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let count = Arc::new(AtomicUsize::new(0));
    let request_count = count.clone();
    let fixture = Fixture::start(Router::new().fallback(move |request: Request| {
        let request_count = request_count.clone();
        async move {
            if request.uri().path() == "/token" {
                return json_response(json!({ "access_token": "rust-still-unauthorized" }));
            }
            request_count.fetch_add(1, Ordering::Relaxed);
            (
                StatusCode::UNAUTHORIZED,
                "rust-provider-should-remain-private",
            )
                .into_response()
        }
    }))
    .await;
    let google = GoogleCalendar::new(fixture.options("/calendar/v3")).unwrap();
    let error = google
        .list_calendars(&creds("rust-invalid", None))
        .await
        .unwrap_err();
    assert_eq!(error, CalendarError::Transport(HttpError::Rejected(401)));
    assert!(!error.to_string().contains("rust-"));
    assert_eq!(count.load(Ordering::Relaxed), 2);

    let mut settings = fixture.options("/calendar/v3");
    settings.token_endpoint = "http://example.invalid/token-with-secret".to_owned();
    assert!(matches!(
        GoogleCalendar::new(settings),
        Err(CalendarError::Transport(HttpError::InvalidConfiguration))
    ));
    let mut settings = fixture.options("/calendar/v3");
    settings.client_secret = None;
    let unconfigured = GoogleCalendar::new(settings).unwrap();
    assert_eq!(
        unconfigured
            .list_calendars(&creds("rust-expired", Some(0)))
            .await
            .unwrap_err(),
        CalendarError::MissingOAuthClient("OAUTH_GOOGLE_CLIENT_SECRET"),
    );
}

#[test]
fn free_slots_clip_and_coalesce_busy_times_without_leaking_partial_slots() {
    let block = |start: &str, end: &str| BusyBlock {
        start: start.to_owned(),
        end: end.to_owned(),
        calendar_id: CALENDAR_ID.to_owned(),
    };
    let busy = [
        block("2026-05-12T10:31:00Z", "2026-05-12T12:00:00Z"),
        block("2026-05-12T09:15:00+01:00", "2026-05-12T10:30:00+01:00"),
        block("2026-05-12T07:00:00Z", "2026-05-12T08:30:00Z"),
        block("invalid", "2026-05-12T10:30:00Z"),
    ];
    let mut options = availability_options();
    let free = compute_free_slots(&busy, &options).unwrap();
    assert_eq!(free.len(), 2);
    assert_eq!(free[0].start, "2026-05-12T09:30:00.000Z");
    assert_eq!(free[1].end, "2026-05-12T10:30:00.000Z");
    options.duration_minutes = f64::INFINITY;
    assert!(compute_free_slots(&busy, &options).unwrap().is_empty());
}

#[test]
fn calendar_providers_register_required_oauth_secrets() {
    use molecule_api::secrets::Definitions;
    use molecule_api_calendar_providers::{
        MICROSOFT_DEFAULT_SCOPE, register_google_secrets, register_microsoft_secrets,
    };

    let defs = Definitions::default();
    register_google_secrets(&defs);
    register_microsoft_secrets(&defs);
    GoogleCalendar::register_secrets(&defs);
    MicrosoftCalendar::register_secrets(&defs);

    for key in [
        "OAUTH_GOOGLE_CLIENT_ID",
        "OAUTH_GOOGLE_CLIENT_SECRET",
        "OAUTH_MICROSOFT_CLIENT_ID",
        "OAUTH_MICROSOFT_CLIENT_SECRET",
    ] {
        let def = defs.get(key).expect(key);
        assert!(def.required);
        assert!(def.help_url.is_some());
    }
    assert_eq!(
        MICROSOFT_DEFAULT_SCOPE,
        "https://graph.microsoft.com/.default offline_access"
    );
    let google_defaults = Options::google();
    assert_eq!(
        google_defaults.api_endpoint,
        "https://www.googleapis.com/calendar/v3"
    );
    assert_eq!(
        google_defaults.token_endpoint,
        "https://oauth2.googleapis.com/token"
    );
    assert_eq!(google_defaults.timeout, Duration::from_secs(15));
    let ms_defaults = Options::microsoft();
    assert_eq!(ms_defaults.api_endpoint, "https://graph.microsoft.com/v1.0");
    assert_eq!(
        ms_defaults.token_endpoint,
        "https://login.microsoftonline.com/common/oauth2/v2.0/token"
    );
    assert_eq!(ms_defaults.timeout, Duration::from_secs(15));
}

#[tokio::test]
async fn google_calendar_handles_timed_events_future_expiry_and_non_401_errors() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let refresh_calls = Arc::new(AtomicUsize::new(0));
    let refresh_counter = refresh_calls.clone();
    let fixture = Fixture::start(Router::new().fallback(move |request: Request| {
        let refresh_counter = refresh_counter.clone();
        async move {
            let (parts, body) = request.into_parts();
            let body = to_bytes(body, 4096).await.unwrap();
            let path = parts.uri.path();
            if path == "/token" {
                refresh_counter.fetch_add(1, Ordering::Relaxed);
                return json_response(json!({ "access_token": "" }));
            }
            if parts.headers["authorization"] == "Bearer trigger-500" {
                return (StatusCode::INTERNAL_SERVER_ERROR, "secret-token-leak").into_response();
            }
            match (parts.method.as_str(), path) {
                ("GET", "/calendar/v3/users/me/calendarList") => {
                    json_response(json!({ "items": [{ "id": "primary" }] }))
                }
                ("GET", "/calendar/v3/calendars/primary/events") => {
                    let q = query(parts.uri.query());
                    assert_eq!(q["singleEvents"], "false");
                    assert_eq!(q["orderBy"], "startTime");
                    assert!(!q.contains_key("maxResults"));
                    json_response(json!({}))
                }
                ("POST", "/calendar/v3/calendars/primary/events") => {
                    let payload: Value = serde_json::from_slice(&body).unwrap();
                    assert_eq!(
                        payload["start"],
                        json!({ "dateTime": START, "timeZone": "America/New_York" })
                    );
                    assert_eq!(
                        payload["end"],
                        json!({ "dateTime": END, "timeZone": "America/New_York" })
                    );
                    assert_eq!(payload["location"], "Room 1");
                    assert_eq!(payload["status"], "confirmed");
                    json_response(json!({
                        "id": "timed-1",
                        "summary": "Standup",
                        "location": "Room 1",
                        "status": "confirmed",
                        "hangoutLink": "https://meet.google.com/abc",
                        "start": { "dateTime": START, "timeZone": "America/New_York" },
                        "end": { "dateTime": END, "timeZone": "America/New_York" }
                    }))
                }
                _ => StatusCode::NOT_FOUND.into_response(),
            }
        }
    }))
    .await;

    let google = GoogleCalendar::new(fixture.options("/calendar/v3")).unwrap();
    let future = creds(
        "rust-valid-access",
        Some(chrono::Utc::now().timestamp_millis() + 60_000),
    );
    let cals = google.list_calendars(&future).await.unwrap();
    assert_eq!(cals.data.len(), 1);
    assert_eq!(cals.data[0].summary, "");
    assert!(cals.credentials.is_none());
    assert_eq!(refresh_calls.load(Ordering::Relaxed), 0);

    let events = google
        .list_events(
            &future,
            "primary",
            &ListEventsOptions {
                time_min: START.into(),
                time_max: END.into(),
                max_results: None,
                single_events: Some(false),
                order_by: None,
            },
        )
        .await
        .unwrap();
    assert!(events.data.is_empty());

    let created = google
        .create_event(
            &future,
            "primary",
            CalendarEvent {
                summary: "Standup".into(),
                location: Some("Room 1".into()),
                start: START.into(),
                end: END.into(),
                time_zone: Some("America/New_York".into()),
                status: Some("confirmed".into()),
                ..CalendarEvent::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(created.data.all_day, Some(false));
    assert_eq!(created.data.time_zone.as_deref(), Some("America/New_York"));
    assert_eq!(
        created.data.hangout_link.as_deref(),
        Some("https://meet.google.com/abc")
    );

    // Non-401 error does NOT refresh and redacts upstream body.
    let err = google
        .list_calendars(&creds("trigger-500", None))
        .await
        .unwrap_err();
    assert_eq!(err, CalendarError::Transport(HttpError::Rejected(500)));
    assert!(!err.to_string().contains("secret-token-leak"));
    assert_eq!(refresh_calls.load(Ordering::Relaxed), 0);

    // Empty access_token from refresh endpoint returns Refresh(InvalidResponse).
    let empty_err = google
        .list_calendars(&creds("rust-expired", Some(0)))
        .await
        .unwrap_err();
    assert_eq!(
        empty_err,
        CalendarError::Refresh(HttpError::InvalidResponse)
    );
    assert_eq!(refresh_calls.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn microsoft_calendar_handles_custom_scope_unrotated_refresh_and_graph_variants() {
    let fixture = Fixture::start(Router::new().fallback(|request: Request| async move {
        let (parts, body) = request.into_parts();
        let body = to_bytes(body, 4096).await.unwrap();
        let path = parts.uri.path();
        if path == "/token" {
            let fields = query(Some(std::str::from_utf8(&body).unwrap()));
            assert_eq!(fields["scope"], "custom-scope");
            // Omit refresh_token to verify original refresh_token is preserved.
            return json_response(json!({
                "access_token": "ms-fresh-token",
                "expires_in": 3600
            }));
        }
        assert_eq!(parts.headers["authorization"], "Bearer ms-fresh-token");
        match (parts.method.as_str(), path) {
            ("GET", "/v1.0/me/calendars") => json_response(json!({
                "value": [{ "id": "cal-ro", "name": "Shared", "canEdit": false }]
            })),
            ("GET", "/v1.0/me/calendars/cal-ro/calendarView") => {
                let q = query(parts.uri.query());
                assert_eq!(q["$orderby"], "start/dateTime");
                assert!(!q.contains_key("$top"));
                json_response(json!({
                    "value": [{
                        "id": "ev-ms",
                        "subject": "All Day",
                        "body": { "contentType": "text", "content": "Full body" },
                        "bodyPreview": "Preview",
                        "isAllDay": true,
                        "showAs": "free",
                        "onlineMeetingUrl": "https://teams.example.invalid/fallback",
                        "start": { "dateTime": "2026-05-04T00:00:00.0000000", "timeZone": "UTC" },
                        "end": { "dateTime": "2026-05-05T00:00:00.0000000", "timeZone": "UTC" }
                    }]
                }))
            }
            _ => StatusCode::NOT_FOUND.into_response(),
        }
    }))
    .await;

    assert!(matches!(
        MicrosoftCalendar::with_scope(fixture.options("/v1.0"), "   "),
        Err(CalendarError::Transport(HttpError::InvalidConfiguration))
    ));
    let ms = MicrosoftCalendar::with_scope(fixture.options("/v1.0"), "custom-scope").unwrap();
    let res = ms.list_calendars(&creds("old", Some(0))).await.unwrap();
    assert_eq!(res.data[0].access_role.as_deref(), Some("reader"));
    let rotated = res.credentials.unwrap();
    assert_eq!(rotated.access_token.expose(), "ms-fresh-token");
    assert_eq!(rotated.refresh_token.expose(), "rust-fixture-refresh");

    let events = ms
        .list_events(
            &rotated,
            "cal-ro",
            &ListEventsOptions {
                time_min: START.into(),
                time_max: END.into(),
                max_results: None,
                single_events: None,
                order_by: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(events.data.len(), 1);
    let ev = &events.data[0];
    assert_eq!(ev.all_day, Some(true));
    assert_eq!(ev.start, "2026-05-04");
    assert_eq!(ev.end, "2026-05-05");
    assert_eq!(ev.description.as_deref(), Some("Full body"));
    assert_eq!(ev.status.as_deref(), Some("tentative"));
    assert_eq!(
        ev.hangout_link.as_deref(),
        Some("https://teams.example.invalid/fallback")
    );

    let mut missing_id = fixture.options("/v1.0");
    missing_id.client_id = None;
    let ms_missing = MicrosoftCalendar::new(missing_id).unwrap();
    assert_eq!(
        ms_missing
            .list_calendars(&creds("old", Some(0)))
            .await
            .unwrap_err(),
        CalendarError::MissingOAuthClient("OAUTH_MICROSOFT_CLIENT_ID")
    );
}
