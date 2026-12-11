use std::collections::HashMap;

use async_trait::async_trait;
use http::Method;
use molecule_api::calendar::{
    Attendee, BusyBlock, CalendarCredentials, CalendarEvent, CalendarProvider, CalendarResult,
    CalendarSummary, EventUpdate, FindFreeSlotsOptions, FreeBusyResult, ListEventsOptions, OrderBy,
    Result, compute_free_slots,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::{Client, Options, RefreshFormat};

/// Register Google Calendar OAuth secret definitions with the application secrets registry.
pub fn register_secrets(definitions: &Definitions) {
    let mut id = Definition::required(
        "OAUTH_GOOGLE_CLIENT_ID",
        "Google OAuth client ID — Google Cloud Console → APIs & Services → Credentials → Create OAuth 2.0 Client ID (Web application); add your app origin and {apiUrl}/api/users/log-in/oauth as an authorized redirect URI.",
    );
    id.help_url = Some("https://console.cloud.google.com/apis/credentials".to_owned());
    id.example = Some("1234567890-abc.apps.googleusercontent.com".to_owned());
    definitions.register(id);

    let mut secret = Definition::required(
        "OAUTH_GOOGLE_CLIENT_SECRET",
        "Google OAuth client secret — Shown when creating the OAuth 2.0 Client ID in Google Cloud Console.",
    );
    secret.help_url = Some("https://console.cloud.google.com/apis/credentials".to_owned());
    secret.example = Some("GOCSPX-...".to_owned());
    definitions.register(secret);
}

pub struct GoogleCalendar(Client);

impl GoogleCalendar {
    /// Register Google Calendar OAuth secret definitions with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        register_secrets(definitions);
    }

    pub fn new(options: Options) -> Result<Self> {
        Ok(Self(Client::new(options, RefreshFormat::Google)?))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleCalendarListItem {
    id: String,
    #[serde(default)]
    summary: String,
    description: Option<String>,
    time_zone: Option<String>,
    primary: Option<bool>,
    access_role: Option<String>,
}

impl From<GoogleCalendarListItem> for CalendarSummary {
    fn from(item: GoogleCalendarListItem) -> Self {
        Self {
            id: item.id,
            summary: item.summary,
            description: item.description,
            time_zone: item.time_zone,
            primary: item.primary,
            access_role: item.access_role,
        }
    }
}

#[derive(Deserialize)]
struct Page<T> {
    items: Option<Vec<T>>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct EventTime {
    #[serde(skip_serializing_if = "Option::is_none")]
    date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    date_time: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    time_zone: Option<String>,
}

impl EventTime {
    fn new(value: String, all_day: bool, time_zone: Option<String>) -> Self {
        if all_day {
            Self {
                date: Some(value),
                date_time: None,
                time_zone: None,
            }
        } else {
            Self {
                date: None,
                date_time: Some(value),
                time_zone,
            }
        }
    }

    fn into_value(time: Option<Self>) -> String {
        time.and_then(|time| time.date_time.or(time.date))
            .unwrap_or_default()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Guest {
    email: Option<String>,
    display_name: Option<String>,
    optional: Option<bool>,
    response_status: Option<String>,
}

impl Guest {
    fn into_attendee(self) -> Option<Attendee> {
        Some(Attendee {
            email: self.email.filter(|email| !email.is_empty())?,
            display_name: self.display_name,
            optional: self.optional,
            response_status: self.response_status,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleEvent {
    id: Option<String>,
    summary: Option<String>,
    description: Option<String>,
    location: Option<String>,
    start: Option<EventTime>,
    end: Option<EventTime>,
    attendees: Option<Vec<Guest>>,
    status: Option<String>,
    hangout_link: Option<String>,
}

fn normalize(raw: Map<String, Value>) -> Result<CalendarEvent> {
    let event: GoogleEvent = serde_json::from_value(Value::Object(raw.clone()))
        .map_err(|_| HttpError::InvalidResponse)?;
    let all_day = event.start.as_ref().is_some_and(|start| {
        start.date.as_ref().is_some_and(|date| !date.is_empty()) && start.date_time.is_none()
    });
    let time_zone = event
        .start
        .as_ref()
        .and_then(|start| start.time_zone.clone())
        .or_else(|| event.end.as_ref().and_then(|end| end.time_zone.clone()));
    let attendees = event.attendees.map(|guests| {
        guests
            .into_iter()
            .filter_map(Guest::into_attendee)
            .collect()
    });
    Ok(CalendarEvent {
        id: event.id,
        summary: event.summary.unwrap_or_default(),
        description: event.description,
        location: event.location,
        start: EventTime::into_value(event.start),
        end: EventTime::into_value(event.end),
        time_zone,
        all_day: Some(all_day),
        attendees,
        status: event.status,
        hangout_link: event.hangout_link,
        metadata: Some(raw),
    })
}

#[derive(Serialize)]
struct GoogleUpdate {
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    location: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start: Option<EventTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    end: Option<EventTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attendees: Option<Vec<Attendee>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
}

impl From<EventUpdate> for GoogleUpdate {
    fn from(update: EventUpdate) -> Self {
        let all_day = update.all_day.unwrap_or_default();
        let time = |value: String| {
            EventTime::new(
                value,
                all_day,
                update
                    .time_zone
                    .as_ref()
                    .filter(|zone| !zone.is_empty())
                    .cloned(),
            )
        };
        Self {
            summary: update.summary,
            description: update.description,
            location: update.location,
            start: update.start.map(time),
            end: update.end.map(time),
            attendees: update.attendees,
            status: update.status,
        }
    }
}

#[derive(Deserialize)]
struct FreeBusy {
    calendars: Option<HashMap<String, CalendarBusy>>,
}

#[derive(Deserialize)]
struct CalendarBusy {
    busy: Option<Vec<TimeRange>>,
}

#[derive(Deserialize)]
struct TimeRange {
    start: String,
    end: String,
}

#[async_trait]
impl CalendarProvider for GoogleCalendar {
    async fn list_calendars(
        &self,
        credentials: &CalendarCredentials,
    ) -> Result<CalendarResult<Vec<CalendarSummary>>> {
        let result = self
            .0
            .json::<Page<GoogleCalendarListItem>>(credentials, || {
                self.0
                    .api
                    .request(Method::GET, &["users", "me", "calendarList"])
            })
            .await?;
        Ok(result.map(|page| {
            page.items
                .unwrap_or_default()
                .into_iter()
                .map(CalendarSummary::from)
                .collect()
        }))
    }

    async fn list_events(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        options: &ListEventsOptions,
    ) -> Result<CalendarResult<Vec<CalendarEvent>>> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Query<'a> {
            time_min: &'a str,
            time_max: &'a str,
            single_events: bool,
            order_by: OrderBy,
            #[serde(skip_serializing_if = "Option::is_none")]
            max_results: Option<u32>,
        }
        let query = Query {
            time_min: &options.time_min,
            time_max: &options.time_max,
            single_events: options.single_events.unwrap_or(true),
            order_by: options.order_by.unwrap_or_default(),
            max_results: options.max_results,
        };
        let result = self
            .0
            .json::<Page<Map<String, Value>>>(credentials, || {
                Ok(self
                    .0
                    .api
                    .request(Method::GET, &["calendars", calendar_id, "events"])?
                    .query(&query))
            })
            .await?;
        let CalendarResult { data, credentials } = result;
        let data = data
            .items
            .unwrap_or_default()
            .into_iter()
            .map(normalize)
            .collect::<Result<Vec<_>>>()?;
        Ok(CalendarResult { data, credentials })
    }

    async fn create_event(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        event: CalendarEvent,
    ) -> Result<CalendarResult<CalendarEvent>> {
        self.write_event(
            credentials,
            Method::POST,
            &["calendars", calendar_id, "events"],
            event.into(),
        )
        .await
    }

    async fn update_event(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        event_id: &str,
        update: EventUpdate,
    ) -> Result<CalendarResult<CalendarEvent>> {
        self.write_event(
            credentials,
            Method::PATCH,
            &["calendars", calendar_id, "events", event_id],
            update,
        )
        .await
    }

    async fn delete_event(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        event_id: &str,
    ) -> Result<CalendarResult<()>> {
        let result = self
            .0
            .response(credentials, || {
                self.0.api.request(
                    Method::DELETE,
                    &["calendars", calendar_id, "events", event_id],
                )
            })
            .await?;
        Ok(result.map(|_| ()))
    }

    async fn find_free_slots(
        &self,
        credentials: &CalendarCredentials,
        calendar_ids: &[String],
        options: &FindFreeSlotsOptions,
    ) -> Result<CalendarResult<FreeBusyResult>> {
        let mut payload = json!({
            "timeMin": options.time_min,
            "timeMax": options.time_max,
            "items": calendar_ids.iter().map(|id| json!({ "id": id })).collect::<Vec<_>>()
        });
        if let Some(time_zone) = options.time_zone.as_ref().filter(|zone| !zone.is_empty()) {
            payload["timeZone"] = json!(time_zone);
        }
        let CalendarResult { data, credentials } = self
            .0
            .json::<FreeBusy>(credentials, || {
                Ok(self
                    .0
                    .api
                    .request(Method::POST, &["freeBusy"])?
                    .json(&payload))
            })
            .await?;

        let calendars = data.calendars.unwrap_or_default();
        let busy = calendar_ids
            .iter()
            .flat_map(|id| {
                calendars
                    .get(id)
                    .and_then(|calendar| calendar.busy.as_ref())
                    .into_iter()
                    .flatten()
                    .map(|range| BusyBlock {
                        start: range.start.clone(),
                        end: range.end.clone(),
                        calendar_id: id.clone(),
                    })
            })
            .collect::<Vec<_>>();
        let free_slots = compute_free_slots(&busy, options)?;
        Ok(CalendarResult {
            data: FreeBusyResult { busy, free_slots },
            credentials,
        })
    }
}

impl GoogleCalendar {
    async fn write_event(
        &self,
        credentials: &CalendarCredentials,
        method: Method,
        path: &[&str],
        update: EventUpdate,
    ) -> Result<CalendarResult<CalendarEvent>> {
        let payload = GoogleUpdate::from(update);
        let CalendarResult { data, credentials } = self
            .0
            .json(credentials, || {
                Ok(self.0.api.request(method.clone(), path)?.json(&payload))
            })
            .await?;
        Ok(CalendarResult {
            data: normalize(data)?,
            credentials,
        })
    }
}
