// Package google implements Calendar v3 using user-scoped credentials.
package google

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/core/calendar"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/calendarwire"
)

const (
	DefaultAPIBaseURL = "https://www.googleapis.com/calendar/v3"
	DefaultTokenURL   = "https://oauth2.googleapis.com/token"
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
	client, err := calendarwire.New(config, "OAUTH_GOOGLE")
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
	result, err := calendarwire.Request[struct{ Items []calendar.Summary }](ctx, p.client, credentials,
		httpclient.Request{Method: http.MethodGet, URL: "/users/me/calendarList"})
	return calendar.Result[[]calendar.Summary]{Data: append([]calendar.Summary{}, result.Data.Items...), Credentials: result.Credentials}, err
}

func eventsPath(calendarID string) (string, error) {
	id, err := calendarwire.Segment(calendarID)
	return "/calendars/" + id + "/events", err
}

func singleEventPath(calendarID, eventID string) (string, error) {
	base, err := eventsPath(calendarID)
	if err != nil {
		return "", err
	}
	id, err := calendarwire.Segment(eventID)
	return base + "/" + id, err
}

func (p *Provider) ListEvents(ctx context.Context, credentials calendar.Credentials, calendarID string, options calendar.ListOptions) (calendar.Result[[]calendar.Event], error) {
	path, err := eventsPath(calendarID)
	if err != nil || !calendarwire.ValidList(options) {
		return calendar.Result[[]calendar.Event]{}, calendar.ErrInput
	}
	single := options.SingleEvents == nil || *options.SingleEvents
	order := options.OrderBy
	if !single && order == calendar.StartTime {
		return calendar.Result[[]calendar.Event]{}, calendar.ErrInput
	}
	if single && order == "" {
		order = calendar.StartTime
	}
	query := url.Values{"timeMin": {options.TimeMin}, "timeMax": {options.TimeMax}, "singleEvents": {strconv.FormatBool(single)}}
	if order != "" {
		query.Set("orderBy", string(order))
	}
	if options.MaxResults != nil {
		query.Set("maxResults", strconv.Itoa(*options.MaxResults))
	}
	result, err := calendarwire.Request[struct{ Items []event }](ctx, p.client, credentials, httpclient.Request{Method: http.MethodGet, URL: path, Query: query})
	out := calendar.Result[[]calendar.Event]{Data: make([]calendar.Event, 0, len(result.Data.Items)), Credentials: result.Credentials}
	for _, item := range result.Data.Items {
		out.Data = append(out.Data, item.normalized())
	}
	return out, err
}

func (p *Provider) CreateEvent(ctx context.Context, credentials calendar.Credentials, calendarID string, input calendar.Event) (calendar.Result[calendar.Event], error) {
	path, err := eventsPath(calendarID)
	if err != nil {
		return calendar.Result[calendar.Event]{}, err
	}
	return p.save(ctx, credentials, http.MethodPost, path, calendarwire.ToUpdate(input))
}

func (p *Provider) UpdateEvent(ctx context.Context, credentials calendar.Credentials, calendarID, eventID string, input calendar.Update) (calendar.Result[calendar.Event], error) {
	path, err := singleEventPath(calendarID, eventID)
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
	path, err := singleEventPath(calendarID, eventID)
	if err != nil {
		return calendar.Deleted{}, err
	}
	result, err := calendarwire.Request[struct{}](ctx, p.client, credentials, httpclient.Request{Method: http.MethodDelete, URL: path})
	return calendar.Deleted{Credentials: result.Credentials}, err
}

func (p *Provider) FindFreeSlots(ctx context.Context, credentials calendar.Credentials, ids []string, options calendar.FreeBusyOptions) (calendar.Result[calendar.FreeBusy], error) {
	if !calendarwire.ValidFreeBusy(ids, options) {
		return calendar.Result[calendar.FreeBusy]{}, calendar.ErrInput
	}
	items := make([]struct {
		ID string `json:"id"`
	}, len(ids))
	for index, id := range ids {
		items[index].ID = id
	}
	body := map[string]any{"timeMin": options.TimeMin, "timeMax": options.TimeMax, "items": items}
	if options.TimeZone != "" {
		body["timeZone"] = options.TimeZone
	}
	result, err := calendarwire.Request[struct {
		Calendars map[string]struct {
			Busy   []calendar.Slot
			Errors []json.RawMessage
		}
	}](ctx, p.client, credentials, httpclient.Request{Method: http.MethodPost, URL: "/freeBusy", Body: body})
	out := calendar.Result[calendar.FreeBusy]{Credentials: result.Credentials}
	if err != nil {
		return out, err
	}
	busy := []calendar.BusyBlock{}
	for _, id := range ids {
		entry, found := result.Data.Calendars[id]
		if !found || len(entry.Errors) > 0 {
			return out, calendar.ErrResponse
		}
		for _, interval := range entry.Busy {
			if !calendarwire.ValidWindow(interval.Start, interval.End, options.TimeZone) {
				return out, calendar.ErrResponse
			}
			busy = append(busy, calendar.BusyBlock{Slot: interval, CalendarID: id})
		}
	}
	out.Data = calendar.FreeBusy{Busy: busy, FreeSlots: calendarwire.FreeSlots(busy, options)}
	return out, nil
}

type date struct {
	Date     string `json:"date,omitempty"`
	DateTime string `json:"dateTime,omitempty"`
	TimeZone string `json:"timeZone,omitempty"`
}

func (d date) value() string {
	if d.DateTime != "" {
		return d.DateTime
	}
	return d.Date
}

type event struct {
	ID, Summary, Status, HangoutLink string
	Description, Location            *string
	Start, End                       date
	Attendees                        []calendar.Attendee
	Metadata                         map[string]json.RawMessage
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
	zone := e.Start.TimeZone
	if zone == "" {
		zone = e.End.TimeZone
	}
	allDay := e.Start.Date != "" && e.Start.DateTime == ""
	result := calendar.Event{ID: e.ID, Summary: e.Summary, Description: e.Description, Location: e.Location, Start: e.Start.value(), End: e.End.value(),
		TimeZone: zone, Status: e.Status, AllDay: &allDay, HangoutLink: e.HangoutLink, Metadata: e.Metadata}
	for _, attendee := range e.Attendees {
		if attendee.Email != "" {
			result.Attendees = append(result.Attendees, attendee)
		}
	}
	return result
}

func eventPayload(update calendar.Update) map[string]any {
	payload := make(map[string]any)
	for key, value := range map[string]*string{"summary": update.Summary, "description": update.Description, "location": update.Location, "status": update.Status} {
		if value != nil {
			payload[key] = *value
		}
	}
	for key, value := range map[string]*string{"start": update.Start, "end": update.End} {
		if value == nil {
			continue
		}
		_, dateErr := time.Parse(time.DateOnly, *value)
		if update.AllDay != nil && *update.AllDay || update.AllDay == nil && dateErr == nil {
			payload[key] = date{Date: *value}
		} else {
			wire := date{DateTime: *value}
			if update.TimeZone != nil {
				wire.TimeZone = *update.TimeZone
			}
			payload[key] = wire
		}
	}
	if update.Attendees != nil {
		payload["attendees"] = append([]calendar.Attendee{}, (*update.Attendees)...)
	}
	return payload
}
