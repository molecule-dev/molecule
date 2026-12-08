// Package microsoft implements Microsoft Graph Calendar with user-scoped OAuth.
package microsoft

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/calendar"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/calendarwire"
)

const (
	DefaultAPIBaseURL = "https://graph.microsoft.com/v1.0"
	DefaultTokenURL   = "https://login.microsoftonline.com/common/oauth2/v2.0/token"
	DefaultScope      = "https://graph.microsoft.com/.default offline_access"
)

type Config = calendarwire.Config

type Provider struct{ client *calendarwire.Client }

var _ calendar.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.APIBaseURL == "" {
		config.APIBaseURL = DefaultAPIBaseURL
	}
	if config.TokenURL == "" {
		config.TokenURL = DefaultTokenURL
	}
	if config.Scope == "" {
		config.Scope = DefaultScope
	}
	client, err := calendarwire.New(config, "OAUTH_MICROSOFT")
	if err != nil {
		return nil, err
	}
	return &Provider{client: client}, nil
}

func (p *Provider) ProbeClient(ctx context.Context) error { return p.client.ProbeClient(ctx) }

// ComputeFreeSlots returns available intervals fitting the duration in the supplied window.
func ComputeFreeSlots(busy []calendar.Slot, windowStart, windowEnd string, durationMinutes int) []calendar.Slot {
	return calendarwire.ComputeFreeSlots(busy, windowStart, windowEnd, durationMinutes)
}

func (p *Provider) ListCalendars(ctx context.Context, credentials calendar.Credentials) (calendar.Result[[]calendar.Summary], error) {
	result, err := calendarwire.Request[struct {
		Value []struct {
			ID, Name, Description string
			IsDefaultCalendar     *bool
			CanEdit               bool
		}
	}](ctx, p.client, credentials, httpclient.Request{Method: http.MethodGet, URL: "/me/calendars"})
	out := calendar.Result[[]calendar.Summary]{Data: make([]calendar.Summary, 0, len(result.Data.Value)), Credentials: result.Credentials}
	for _, item := range result.Data.Value {
		access := "reader"
		if item.CanEdit {
			access = "writer"
		}
		out.Data = append(out.Data, calendar.Summary{ID: item.ID, Summary: item.Name, Description: item.Description, Primary: item.IsDefaultCalendar, AccessRole: access})
	}
	return out, err
}

func calendarPath(calendarID string) (string, error) {
	id, err := calendarwire.Segment(calendarID)
	return "/me/calendars/" + id, err
}

func eventPath(calendarID, eventID string) (string, error) {
	base, err := calendarPath(calendarID)
	if err != nil {
		return "", err
	}
	id, err := calendarwire.Segment(eventID)
	return base + "/events/" + id, err
}

func (p *Provider) ListEvents(ctx context.Context, credentials calendar.Credentials, calendarID string, options calendar.ListOptions) (calendar.Result[[]calendar.Event], error) {
	base, err := calendarPath(calendarID)
	if err != nil || !calendarwire.ValidList(options) {
		return calendar.Result[[]calendar.Event]{}, calendar.ErrInput
	}
	order := "start/dateTime"
	if options.OrderBy == calendar.Updated {
		order = "lastModifiedDateTime"
	}
	query := url.Values{"startDateTime": {options.TimeMin}, "endDateTime": {options.TimeMax}, "$orderby": {order}}
	if options.MaxResults != nil {
		query.Set("$top", strconv.Itoa(*options.MaxResults))
	}
	result, err := calendarwire.Request[struct{ Value []event }](ctx, p.client, credentials,
		httpclient.Request{Method: http.MethodGet, URL: base + "/calendarView", Query: query})
	out := calendar.Result[[]calendar.Event]{Data: make([]calendar.Event, 0, len(result.Data.Value)), Credentials: result.Credentials}
	for _, item := range result.Data.Value {
		out.Data = append(out.Data, item.normalized())
	}
	return out, err
}

func (p *Provider) CreateEvent(ctx context.Context, credentials calendar.Credentials, calendarID string, input calendar.Event) (calendar.Result[calendar.Event], error) {
	base, err := calendarPath(calendarID)
	if err != nil {
		return calendar.Result[calendar.Event]{}, err
	}
	return p.save(ctx, credentials, http.MethodPost, base+"/events", calendarwire.ToUpdate(input))
}

func (p *Provider) UpdateEvent(ctx context.Context, credentials calendar.Credentials, calendarID, eventID string, input calendar.Update) (calendar.Result[calendar.Event], error) {
	path, err := eventPath(calendarID, eventID)
	if err != nil {
		return calendar.Result[calendar.Event]{}, err
	}
	return p.save(ctx, credentials, http.MethodPatch, path, input)
}

func (p *Provider) save(ctx context.Context, credentials calendar.Credentials, method, path string, input calendar.Update) (calendar.Result[calendar.Event], error) {
	if !calendarwire.ValidUpdate(input) {
		return calendar.Result[calendar.Event]{}, calendar.ErrInput
	}
	result, err := calendarwire.Request[event](ctx, p.client, credentials, httpclient.Request{Method: method, URL: path, Body: eventPayload(input)})
	out := calendar.Result[calendar.Event]{Credentials: result.Credentials}
	if err == nil {
		out.Data = result.Data.normalized()
	}
	return out, err
}

func (p *Provider) DeleteEvent(ctx context.Context, credentials calendar.Credentials, calendarID, eventID string) (calendar.Deleted, error) {
	path, err := eventPath(calendarID, eventID)
	if err != nil {
		return calendar.Deleted{}, err
	}
	result, err := calendarwire.Request[struct{}](ctx, p.client, credentials, httpclient.Request{Method: http.MethodDelete, URL: path})
	return calendar.Deleted{Credentials: result.Credentials}, err
}

type scheduleEntry struct {
	ScheduleID    string
	Error         json.RawMessage
	ScheduleItems []struct {
		Status     string
		Start, End date
	}
}

func (p *Provider) FindFreeSlots(ctx context.Context, credentials calendar.Credentials, ids []string, options calendar.FreeBusyOptions) (calendar.Result[calendar.FreeBusy], error) {
	if !calendarwire.ValidFreeBusy(ids, options) {
		return calendar.Result[calendar.FreeBusy]{}, calendar.ErrInput
	}
	zone := options.TimeZone
	if zone == "" {
		zone = "UTC"
	}
	body := map[string]any{"schedules": ids, "startTime": date{options.TimeMin, zone}, "endTime": date{options.TimeMax, zone}, "availabilityViewInterval": 30}
	result, err := calendarwire.Request[struct{ Value []scheduleEntry }](ctx, p.client, credentials,
		httpclient.Request{Method: http.MethodPost, URL: "/me/calendar/getSchedule", Body: body})
	out := calendar.Result[calendar.FreeBusy]{Credentials: result.Credentials}
	if err != nil {
		return out, err
	}
	busy := []calendar.BusyBlock{}
	for position, id := range ids {
		index := slices.IndexFunc(result.Data.Value, func(entry scheduleEntry) bool { return strings.EqualFold(entry.ScheduleID, id) })
		if index < 0 && position < len(result.Data.Value) && result.Data.Value[position].ScheduleID == "" {
			index = position
		}
		if index < 0 {
			return out, calendar.ErrResponse
		}
		entry := result.Data.Value[index]
		if len(entry.Error) != 0 && string(entry.Error) != "null" {
			return out, calendar.ErrResponse
		}
		for _, item := range entry.ScheduleItems {
			if item.Status == "free" {
				continue
			}
			start, end := item.Start.value(), item.End.value()
			parseStart, validStart := calendarwire.ParseTime(start, item.Start.TimeZone)
			parseEnd, validEnd := calendarwire.ParseTime(end, item.End.TimeZone)
			if !validStart || !validEnd || !parseStart.Before(parseEnd) {
				return out, calendar.ErrResponse
			}
			if !absoluteTime.MatchString(start) {
				start = parseStart.Format(time.RFC3339Nano)
			}
			if !absoluteTime.MatchString(end) {
				end = parseEnd.Format(time.RFC3339Nano)
			}
			busy = append(busy, calendar.BusyBlock{Slot: calendar.Slot{Start: start, End: end}, CalendarID: id})
		}
	}
	out.Data = calendar.FreeBusy{Busy: busy, FreeSlots: calendarwire.FreeSlots(busy, options)}
	return out, nil
}

var absoluteTime = regexp.MustCompile(`(?:Z|[+-]\d{2}:?\d{2})$`)

type date struct {
	DateTime string `json:"dateTime"`
	TimeZone string `json:"timeZone"`
}

func (d date) value() string {
	if d.DateTime != "" && d.TimeZone == "UTC" && !absoluteTime.MatchString(d.DateTime) {
		return d.DateTime + "Z"
	}
	return d.DateTime
}

type event struct {
	ID, Subject, ShowAs, OnlineMeetingURL string
	BodyPreview                           *string
	Body                                  struct{ Content *string }
	Location                              struct{ DisplayName *string }
	OnlineMeeting                         struct{ JoinURL *string }
	Start, End                            date
	IsAllDay                              bool
	Attendees                             []struct {
		Type         string
		EmailAddress struct{ Address, Name string }
		Status       struct{ Response string }
	}
	Metadata map[string]json.RawMessage
}

func (e *event) UnmarshalJSON(data []byte) error {
	type rawEvent event
	var decoded rawEvent
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	if err := json.Unmarshal(data, &decoded.Metadata); err != nil {
		return err
	}
	*e = event(decoded)
	return nil
}

func (e event) normalized() calendar.Event {
	result := calendar.Event{ID: e.ID, Summary: e.Subject, Description: e.Body.Content, Location: e.Location.DisplayName,
		Start: e.Start.value(), End: e.End.value(), TimeZone: e.Start.TimeZone, AllDay: &e.IsAllDay, Metadata: e.Metadata, HangoutLink: e.OnlineMeetingURL}
	if e.IsAllDay {
		result.Start, result.End = e.Start.DateTime[:min(10, len(e.Start.DateTime))], e.End.DateTime[:min(10, len(e.End.DateTime))]
	}
	if result.TimeZone == "" {
		result.TimeZone = e.End.TimeZone
	}
	if result.Description == nil {
		result.Description = e.BodyPreview
	}
	if e.OnlineMeeting.JoinURL != nil {
		result.HangoutLink = *e.OnlineMeeting.JoinURL
	}
	switch e.ShowAs {
	case "free", "workingElsewhere", "tentative":
		result.Status = "tentative"
	case "busy", "oof":
		result.Status = "confirmed"
	}
	for _, entry := range e.Attendees {
		if entry.EmailAddress.Address != "" {
			attendee := calendar.Attendee{Email: entry.EmailAddress.Address, DisplayName: entry.EmailAddress.Name, ResponseStatus: entry.Status.Response}
			if entry.Type == "optional" {
				optional := true
				attendee.Optional = &optional
			}
			result.Attendees = append(result.Attendees, attendee)
		}
	}
	return result
}

func eventPayload(update calendar.Update) map[string]any {
	payload := make(map[string]any)
	if update.Summary != nil {
		payload["subject"] = *update.Summary
	}
	if update.Description != nil {
		payload["body"] = map[string]string{"contentType": "text", "content": *update.Description}
	}
	if update.Location != nil {
		payload["location"] = map[string]string{"displayName": *update.Location}
	}
	zone := "UTC"
	if update.TimeZone != nil && *update.TimeZone != "" && (update.AllDay == nil || !*update.AllDay) {
		zone = *update.TimeZone
	}
	for key, value := range map[string]*string{"start": update.Start, "end": update.End} {
		if value != nil {
			payload[key] = date{*value, zone}
		}
	}
	if update.AllDay != nil {
		payload["isAllDay"] = *update.AllDay
	}
	if update.Attendees != nil {
		attendees := make([]map[string]any, 0, len(*update.Attendees))
		for _, entry := range *update.Attendees {
			kind := "required"
			if entry.Optional != nil && *entry.Optional {
				kind = "optional"
			}
			address := map[string]string{"address": entry.Email}
			if entry.DisplayName != "" {
				address["name"] = entry.DisplayName
			}
			attendees = append(attendees, map[string]any{"type": kind, "emailAddress": address})
		}
		payload["attendees"] = attendees
	}
	return payload
}
