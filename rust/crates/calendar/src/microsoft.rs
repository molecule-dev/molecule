use async_trait::async_trait;
use chrono::NaiveDate;
use http::Method;
use molecule_api::calendar::{
    Attendee, BusyBlock, CalendarCredentials, CalendarEvent, CalendarProvider, CalendarResult,
    CalendarSummary, EventUpdate, FindFreeSlotsOptions, FreeBusyResult, ListEventsOptions, OrderBy,
    Result, compute_free_slots,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::{Client, Options, RefreshFormat};

pub const DEFAULT_SCOPE: &str = "https://graph.microsoft.com/.default offline_access";

/// Register Microsoft Calendar OAuth secret definitions with the application secrets registry.
pub fn register_secrets(definitions: &Definitions) {
    let mut id = Definition::required(
        "OAUTH_MICROSOFT_CLIENT_ID",
        "Microsoft application (client) ID — Microsoft Entra ID → App registrations → New registration; copy the Application (client) ID.",
    );
    id.help_url = Some("https://entra.microsoft.com/".to_owned());
    definitions.register(id);

    let mut secret = Definition::required(
        "OAUTH_MICROSOFT_CLIENT_SECRET",
        "Microsoft client secret — App registration → Certificates & secrets → New client secret; copy the Value.",
    );
    secret.help_url = Some("https://entra.microsoft.com/".to_owned());
    definitions.register(secret);
}

pub struct MicrosoftCalendar(Client);

impl MicrosoftCalendar {
    /// Register Microsoft Calendar OAuth secret definitions with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        register_secrets(definitions);
    }

    pub fn new(options: Options) -> Result<Self> {
        Self::with_scope(options, DEFAULT_SCOPE)
    }

    pub fn with_scope(options: Options, scope: &str) -> Result<Self> {
        let scope = scope.trim();
        if scope.is_empty() {
            return Err(HttpError::InvalidConfiguration.into());
        }
        Ok(Self(Client::new(
            options,
            RefreshFormat::Microsoft {
                scope: scope.to_owned(),
            },
        )?))
    }
}

#[derive(Deserialize)]
struct Page<T> {
    value: Option<Vec<T>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphCalendar {
    id: String,
    name: Option<String>,
    description: Option<String>,
    is_default_calendar: Option<bool>,
    can_edit: Option<bool>,
}

impl From<GraphCalendar> for CalendarSummary {
    fn from(calendar: GraphCalendar) -> Self {
        let role = if calendar.can_edit.unwrap_or_default() {
            "writer"
        } else {
            "reader"
        };
        Self {
            id: calendar.id,
            summary: calendar.name.unwrap_or_default(),
            description: calendar.description,
            time_zone: None,
            primary: calendar.is_default_calendar,
            access_role: Some(role.to_owned()),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphTime {
    date_time: Option<String>,
    time_zone: Option<String>,
}

fn graph_time(time: Option<&GraphTime>, all_day: bool) -> String {
    let Some(GraphTime {
        date_time: Some(value),
        time_zone,
    }) = time
    else {
        return String::new();
    };
    let mut date = value.clone();
    if date.is_empty() {
        return date;
    }
    if all_day {
        return date.chars().take(10).collect();
    }
    let has_offset = date.get(10..).is_some_and(|tail| tail.contains(['+', '-']));
    if !date.ends_with('Z') && !has_offset && time_zone.as_deref() == Some("UTC") {
        date.push('Z');
    }
    date
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphEvent {
    id: Option<String>,
    subject: Option<String>,
    body: Option<GraphBody>,
    body_preview: Option<String>,
    location: Option<GraphLocation>,
    start: Option<GraphTime>,
    end: Option<GraphTime>,
    is_all_day: Option<bool>,
    attendees: Option<Vec<GraphGuest>>,
    show_as: Option<String>,
    online_meeting: Option<GraphMeeting>,
    online_meeting_url: Option<String>,
}

#[derive(Deserialize)]
struct GraphBody {
    content: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphLocation {
    display_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphMeeting {
    join_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphGuest {
    #[serde(rename = "type")]
    kind: Option<String>,
    email_address: Option<GraphAddress>,
    status: Option<GraphAttendeeStatus>,
}

#[derive(Deserialize)]
struct GraphAddress {
    address: Option<String>,
    name: Option<String>,
}

#[derive(Deserialize)]
struct GraphAttendeeStatus {
    response: Option<String>,
}

impl GraphGuest {
    fn into_attendee(self) -> Option<Attendee> {
        let address = self.email_address?;
        Some(Attendee {
            email: address.address.filter(|email| !email.is_empty())?,
            display_name: address.name,
            optional: (self.kind.as_deref() == Some("optional")).then_some(true),
            response_status: self.status.and_then(|status| status.response),
        })
    }
}

fn normalize(raw: Map<String, Value>) -> Result<CalendarEvent> {
    let event: GraphEvent = serde_json::from_value(Value::Object(raw.clone()))
        .map_err(|_| HttpError::InvalidResponse)?;
    let all_day = event.is_all_day.unwrap_or_default();
    let time_zone = event
        .start
        .as_ref()
        .and_then(|start| start.time_zone.clone())
        .or_else(|| event.end.as_ref().and_then(|end| end.time_zone.clone()));
    let status = match event.show_as.as_deref() {
        Some("free" | "workingElsewhere" | "tentative") => Some("tentative"),
        Some("busy" | "oof") => Some("confirmed"),
        _ => None,
    };
    let attendees = event
        .attendees
        .map(|guests| {
            guests
                .into_iter()
                .filter_map(GraphGuest::into_attendee)
                .collect::<Vec<_>>()
        })
        .filter(|guests| !guests.is_empty());
    Ok(CalendarEvent {
        id: event.id,
        summary: event.subject.unwrap_or_default(),
        description: event
            .body
            .and_then(|body| body.content)
            .or(event.body_preview),
        location: event.location.and_then(|location| location.display_name),
        start: graph_time(event.start.as_ref(), all_day),
        end: graph_time(event.end.as_ref(), all_day),
        time_zone,
        all_day: Some(all_day),
        attendees,
        status: status.map(str::to_owned),
        hangout_link: event
            .online_meeting
            .and_then(|meeting| meeting.join_url)
            .or(event.online_meeting_url),
        metadata: Some(raw),
    })
}

fn update_payload(update: EventUpdate) -> Value {
    let time_zone = if update.all_day.unwrap_or_default() {
        "UTC"
    } else {
        update.time_zone.as_deref().unwrap_or("UTC")
    };
    let time = |mut date: String| {
        if update.all_day.unwrap_or_default()
            && NaiveDate::parse_from_str(&date, "%Y-%m-%d").is_ok()
        {
            date.push_str("T00:00:00");
        }
        json!({ "dateTime": date, "timeZone": time_zone })
    };
    let guests = update.attendees.map(|guests| {
        guests
            .into_iter()
            .map(|guest| {
                let kind = if guest.optional.unwrap_or_default() {
                    "optional"
                } else {
                    "required"
                };
                let mut address = json!({ "address": guest.email });
                if let Some(name) = guest.display_name.filter(|name| !name.is_empty()) {
                    address["name"] = json!(name);
                }
                json!({ "type": kind, "emailAddress": address })
            })
            .collect::<Vec<_>>()
    });
    Value::Object(
        [
            ("subject", update.summary.map(Value::String)),
            (
                "body",
                update
                    .description
                    .map(|content| json!({ "contentType": "text", "content": content })),
            ),
            (
                "location",
                update
                    .location
                    .map(|display_name| json!({ "displayName": display_name })),
            ),
            ("start", update.start.map(time)),
            ("end", update.end.map(time)),
            ("isAllDay", update.all_day.map(Value::Bool)),
            ("attendees", guests.map(|guests| json!(guests))),
        ]
        .into_iter()
        .filter_map(|(key, value)| Some((key.to_owned(), value?)))
        .collect(),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Schedule {
    schedule_id: Option<String>,
    schedule_items: Option<Vec<ScheduleItem>>,
}

#[derive(Deserialize)]
struct ScheduleItem {
    status: Option<String>,
    start: Option<GraphTime>,
    end: Option<GraphTime>,
}

#[async_trait]
impl CalendarProvider for MicrosoftCalendar {
    async fn list_calendars(
        &self,
        credentials: &CalendarCredentials,
    ) -> Result<CalendarResult<Vec<CalendarSummary>>> {
        let result = self
            .0
            .json::<Page<GraphCalendar>>(credentials, || {
                self.0.api.request(Method::GET, &["me", "calendars"])
            })
            .await?;
        Ok(result.map(|page| {
            page.value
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
        let order = match options.order_by.unwrap_or_default() {
            OrderBy::StartTime => "start/dateTime",
            OrderBy::Updated => "lastModifiedDateTime",
        };
        let max_results = options.max_results.map(|max| max.to_string());
        let CalendarResult { data, credentials } = self
            .0
            .json::<Page<Map<String, Value>>>(credentials, || {
                let mut request = self
                    .0
                    .api
                    .request(
                        Method::GET,
                        &["me", "calendars", calendar_id, "calendarView"],
                    )?
                    .query(&[
                        ("startDateTime", options.time_min.as_str()),
                        ("endDateTime", options.time_max.as_str()),
                        ("$orderby", order),
                    ]);
                if let Some(max) = max_results.as_ref() {
                    request = request.query(&[("$top", max)]);
                }
                Ok(request)
            })
            .await?;
        let data = data
            .value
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
            &["me", "calendars", calendar_id, "events"],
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
            &["me", "calendars", calendar_id, "events", event_id],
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
                    &["me", "calendars", calendar_id, "events", event_id],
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
        let time_zone = options.time_zone.as_deref().unwrap_or("UTC");
        let payload = json!({
            "schedules": calendar_ids,
            "startTime": { "dateTime": options.time_min, "timeZone": time_zone },
            "endTime": { "dateTime": options.time_max, "timeZone": time_zone },
            "availabilityViewInterval": 30
        });
        let CalendarResult { data, credentials } = self
            .0
            .json::<Page<Schedule>>(credentials, || {
                Ok(self
                    .0
                    .api
                    .request(Method::POST, &["me", "calendar", "getSchedule"])?
                    .header("Prefer", "outlook.timezone=\"UTC\"")
                    .json(&payload))
            })
            .await?;
        let schedules = data.value.unwrap_or_default();
        let mut busy = Vec::new();
        for (index, id) in calendar_ids.iter().enumerate() {
            let schedule = schedules
                .iter()
                .find(|entry| entry.schedule_id.as_ref() == Some(id))
                .or_else(|| schedules.get(index));
            let items = schedule.and_then(|entry| entry.schedule_items.as_ref());
            for item in items.into_iter().flatten() {
                if item.status.as_deref() == Some("free") {
                    continue;
                }
                let start = graph_time(item.start.as_ref(), false);
                let end = graph_time(item.end.as_ref(), false);
                if !start.is_empty() && !end.is_empty() {
                    busy.push(BusyBlock {
                        start,
                        end,
                        calendar_id: id.clone(),
                    });
                }
            }
        }
        let free_slots = compute_free_slots(&busy, options)?;
        Ok(CalendarResult {
            data: FreeBusyResult { busy, free_slots },
            credentials,
        })
    }
}

impl MicrosoftCalendar {
    async fn write_event(
        &self,
        credentials: &CalendarCredentials,
        method: Method,
        path: &[&str],
        update: EventUpdate,
    ) -> Result<CalendarResult<CalendarEvent>> {
        let payload = update_payload(update);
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
