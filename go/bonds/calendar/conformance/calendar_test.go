package conformance_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/calendar/google"
	"github.com/molecule-dev/molecule/go/bonds/calendar/microsoft"
	"github.com/molecule-dev/molecule/go/core/calendar"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const (
	calendarID   = "go+calendar@example.test"
	encodedID    = "go%2Bcalendar%40example.test"
	eventID      = "go/event"
	encodedEvent = "go%2Fevent"
	windowStart  = "2026-12-07T09:00:00Z"
	windowEnd    = "2026-12-07T15:00:00Z"
)

type calendarFixture struct {
	name, root, listCalendars, eventsSuffix, freeBusyPath string
	calendars, event, events, busy                        string
	create                                                func(map[string]json.RawMessage) bool
	new                                                   func(google.Config) (calendar.Provider, error)
}

func (f calendarFixture) base() string { return f.root + encodedID }

func fixtures() []calendarFixture {
	googleEvent := `{"id":"go/event","summary":"fixture","description":"go-description","start":{"date":"2026-12-07"},"end":{"date":"2026-12-08"},"attendees":[{"email":"go-attendee@example.test","optional":true,"responseStatus":"accepted"}],"hangoutLink":"https://example.test/meet","custom":"go-extra"}`
	microsoftEvent := `{"id":"go/event","subject":"fixture","body":{"content":"go-description"},"start":{"dateTime":"2026-12-07T00:00:00.0000000","timeZone":"UTC"},"end":{"dateTime":"2026-12-08T00:00:00.0000000","timeZone":"UTC"},"isAllDay":true,"attendees":[{"type":"optional","emailAddress":{"address":"go-attendee@example.test"},"status":{"response":"accepted"}}],"onlineMeeting":{"joinUrl":"https://example.test/meet"},"custom":"go-extra"}`
	return []calendarFixture{
		{name: "google", root: "/calendars/", listCalendars: "/users/me/calendarList", eventsSuffix: "/events", freeBusyPath: "/freeBusy",
			calendars: `{"items":[{"id":"go-calendar","summary":"fixture calendar","primary":true,"accessRole":"writer"}]}`,
			event:     googleEvent, events: `{"items":[` + googleEvent + `]}`,
			busy: `{"calendars":{"go+calendar@example.test":{"busy":[{"start":"2026-12-07T08:30:00Z","end":"2026-12-07T09:30:00Z"},{"start":"2026-12-07T10:00:00Z","end":"2026-12-07T11:00:00Z"},{"start":"2026-12-07T10:45:00Z","end":"2026-12-07T12:00:00Z"}]}}}`,
			create: func(payload map[string]json.RawMessage) bool {
				return string(payload["start"]) == `{"date":"2026-12-07"}` && string(payload["summary"]) == `"fixture"`
			}, new: func(config google.Config) (calendar.Provider, error) { return google.New(config) },
		},
		{name: "microsoft", root: "/me/calendars/", listCalendars: "/me/calendars", eventsSuffix: "/calendarView", freeBusyPath: "/me/calendar/getSchedule",
			calendars: `{"value":[{"id":"go-calendar","name":"fixture calendar","isDefaultCalendar":true,"canEdit":true}]}`,
			event:     microsoftEvent, events: `{"value":[` + microsoftEvent + `]}`,
			busy: `{"value":[{"scheduleId":"go+calendar@example.test","scheduleItems":[` +
				`{"status":"busy","start":{"dateTime":"2026-12-07T10:30:00","timeZone":"Europe/Tallinn"},"end":{"dateTime":"2026-12-07T11:30:00","timeZone":"Europe/Tallinn"}},` +
				`{"status":"tentative","start":{"dateTime":"2026-12-07T10:00:00","timeZone":"UTC"},"end":{"dateTime":"2026-12-07T11:00:00","timeZone":"UTC"}},` +
				`{"status":"busy","start":{"dateTime":"2026-12-07T10:45:00","timeZone":"UTC"},"end":{"dateTime":"2026-12-07T12:00:00","timeZone":"UTC"}},` +
				`{"status":"free","start":{"dateTime":"2026-12-07T12:00:00","timeZone":"UTC"},"end":{"dateTime":"2026-12-07T15:00:00","timeZone":"UTC"}}]}]}`,
			create: func(payload map[string]json.RawMessage) bool {
				return string(payload["start"]) == `{"dateTime":"2026-12-07","timeZone":"UTC"}` && string(payload["isAllDay"]) == "true" &&
					string(payload["subject"]) == `"fixture"`
			}, new: func(config google.Config) (calendar.Provider, error) { return microsoft.New(config) },
		},
	}
}

func TestCalendarProviderLifecycle(t *testing.T) {
	for _, fixture := range fixtures() {
		t.Run(fixture.name, func(t *testing.T) {
			var attempts, refreshes, creates, deletes atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				path := r.URL.EscapedPath()
				w.Header().Set("Content-Type", "application/json")
				if path == "/oauth/token" {
					refreshes.Add(1)
					if r.Method != http.MethodPost || r.ParseForm() != nil || r.PostForm.Get("client_id") != "fixture-app" ||
						r.PostForm.Get("client_secret") != "fixture-only" || r.PostForm.Get("grant_type") != "refresh_token" ||
						r.PostForm.Get("refresh_token") != "go-refresh" || (r.PostForm.Get("scope") != "") != (fixture.name == "microsoft") {
						t.Error("OAuth refresh request did not match")
					}
					fmt.Fprint(w, `{"access_token":"go-current","refresh_token":"go-rotated","expires_in":1200}`)
					return
				}
				attempts.Add(1)
				switch r.Header.Get("Authorization") {
				case "Bearer go-expired":
					w.WriteHeader(http.StatusUnauthorized)
					return
				case "Bearer go-current":
				default:
					t.Error("calendar received an unintended credential")
					w.WriteHeader(http.StatusForbidden)
					return
				}
				switch r.Method + " " + path {
				case http.MethodGet + " " + fixture.listCalendars:
					fmt.Fprint(w, fixture.calendars)
				case http.MethodGet + " " + fixture.base() + fixture.eventsSuffix:
					query := r.URL.Query()
					if fixture.name == "google" && (query.Get("timeMin") != windowStart || query.Get("timeMax") != windowEnd ||
						query.Get("maxResults") != "4" || query.Get("singleEvents") != "true" || query.Get("orderBy") != "updated") ||
						fixture.name == "microsoft" && (query.Get("startDateTime") != windowStart || query.Get("endDateTime") != windowEnd ||
							query.Get("$top") != "4" || query.Get("$orderby") != "lastModifiedDateTime") {
						t.Error("calendar list filters changed")
					}
					fmt.Fprint(w, fixture.events)
				case http.MethodPost + " " + fixture.base() + "/events":
					creates.Add(1)
					var body map[string]json.RawMessage
					if json.NewDecoder(r.Body).Decode(&body) != nil || !fixture.create(body) || body["id"] != nil || body["metadata"] != nil {
						t.Error("calendar write forwarded invalid event data")
					}
					w.WriteHeader(http.StatusCreated)
					fmt.Fprint(w, fixture.event)
				case http.MethodPatch + " " + fixture.base() + "/events/" + encodedEvent:
					var body map[string]json.RawMessage
					name := "summary"
					if fixture.name == "microsoft" {
						name = "subject"
					}
					if json.NewDecoder(r.Body).Decode(&body) != nil || len(body) != 2 || string(body[name]) != `""` || string(body["attendees"]) != "[]" {
						t.Error("patch failed to distinguish empty fields from omissions")
					}
					fmt.Fprint(w, fixture.event)
				case http.MethodDelete + " " + fixture.base() + "/events/" + encodedEvent:
					deletes.Add(1)
					w.WriteHeader(http.StatusNoContent)
				case http.MethodPost + " " + fixture.freeBusyPath:
					fmt.Fprint(w, fixture.busy)
				default:
					t.Error("calendar used an unknown URL")
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer server.Close()
			provider, err := fixture.new(google.Config{APIBaseURL: server.URL, TokenURL: server.URL + "/oauth/token", ClientID: "fixture-app", ClientSecret: "fixture-only"})
			if err != nil {
				t.Fatal(err)
			}
			var registry bond.Registry
			if err = calendar.SetProvider(&registry, provider); err != nil || !calendar.HasProvider(&registry) || calendar.HasProvider(nil) {
				t.Fatal("calendar bond did not register")
			}
			if _, err := calendar.ListCalendars(t.Context(), new(bond.Registry), calendar.Credentials{}); !errors.Is(err, calendar.ErrProvider) || attempts.Load() != 0 {
				t.Fatal("another application could reach the bonded calendar")
			}
			credentials := calendar.Credentials{AccessToken: "go-expired", RefreshToken: "go-refresh"}
			listed, err := calendar.ListCalendars(t.Context(), &registry, credentials)
			if err != nil || len(listed.Data) != 1 || listed.Data[0].AccessRole != "writer" || listed.Credentials == nil ||
				listed.Credentials.RefreshToken != "go-rotated" || listed.Credentials.ExpiresAt == nil || refreshes.Load() != 1 || attempts.Load() != 2 {
				t.Fatal("calendar did not retry once with refreshed credentials")
			}
			credentials = *listed.Credentials
			limit := 4
			events, err := calendar.ListEvents(t.Context(), &registry, credentials, calendarID, calendar.ListOptions{TimeMin: windowStart,
				TimeMax: windowEnd, MaxResults: &limit, OrderBy: calendar.Updated})
			if err != nil || len(events.Data) != 1 || events.Credentials != nil {
				t.Fatal("calendar event listing did not preserve the current credentials")
			}
			event := events.Data[0]
			if event.AllDay == nil || !*event.AllDay || event.Start != "2026-12-07" || event.End != "2026-12-08" || event.ID != eventID ||
				len(event.Attendees) != 1 || event.Attendees[0].Optional == nil || !*event.Attendees[0].Optional || event.Attendees[0].ResponseStatus != "accepted" ||
				event.HangoutLink != "https://example.test/meet" || string(event.Metadata["custom"]) != `"go-extra"` {
				t.Fatal("calendar event normalization changed")
			}
			if created, err := calendar.CreateEvent(t.Context(), &registry, credentials, calendarID, event); err != nil || created.Data.ID != eventID || creates.Load() != 1 {
				t.Fatal("event creation failed")
			}
			empty := ""
			attendees := []calendar.Attendee{}
			generatedLink := "https://example.test/go-generated-meeting"
			update := calendar.Update{Summary: &empty, Attendees: &attendees,
				HangoutLink: &generatedLink, Metadata: map[string]json.RawMessage{"opaque": json.RawMessage(`"go-metadata"`)}}
			if _, err := calendar.UpdateEvent(t.Context(), &registry, credentials, calendarID, eventID, update); err != nil {
				t.Fatal(err)
			}
			if _, err := calendar.DeleteEvent(t.Context(), &registry, credentials, calendarID, eventID); err != nil || deletes.Load() != 1 {
				t.Fatal("event deletion failed")
			}
			availability, err := calendar.FindFreeSlots(t.Context(), &registry, credentials, []string{calendarID}, calendar.FreeBusyOptions{
				TimeMin: windowStart, TimeMax: windowEnd, DurationMinutes: 45, TimeZone: "Europe/Tallinn"})
			if err != nil || len(availability.Data.Busy) != 3 || len(availability.Data.FreeSlots) != 1 ||
				availability.Data.FreeSlots[0] != (calendar.Slot{Start: "2026-12-07T12:00:00.000Z", End: "2026-12-07T15:00:00.000Z"}) {
				t.Fatalf("availability should exclude merged and clamped events: %v", err)
			}
			before := attempts.Load()
			if _, err := calendar.DeleteEvent(t.Context(), &registry, credentials, ".", ".."); !errors.Is(err, calendar.ErrInput) || attempts.Load() != before {
				t.Fatal("invalid identifier reached the provider")
			}
		})
	}
}

func TestCalendarProactiveRefreshRetainsRotationOnFailure(t *testing.T) {
	for _, fixture := range fixtures() {
		t.Run(fixture.name, func(t *testing.T) {
			var api, refresh atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/token" {
					refresh.Add(1)
					fmt.Fprint(w, `{"access_token":"go-fresh","refresh_token":"go-new-refresh"}`)
					return
				}
				api.Add(1)
				if r.Header.Get("Authorization") != "Bearer go-fresh" {
					t.Error("operation ran before credential refresh")
				}
				w.WriteHeader(http.StatusUnauthorized)
				fmt.Fprint(w, `{"error":"go-unsafe-vendor-message"}`)
			}))
			defer server.Close()
			provider, err := fixture.new(google.Config{APIBaseURL: server.URL, TokenURL: server.URL + "/token", ClientID: "fixture-app", ClientSecret: "fixture-only"})
			if err != nil {
				t.Fatal(err)
			}
			expired := time.Now().Add(-time.Hour).UnixMilli()
			result, err := provider.ListCalendars(t.Context(), calendar.Credentials{AccessToken: "go-stale", RefreshToken: "go-previous", ExpiresAt: &expired})
			if !errors.Is(err, calendar.ErrUpstream) || result.Credentials == nil || result.Credentials.RefreshToken != "go-new-refresh" ||
				strings.Contains(err.Error(), "unsafe") || refresh.Load() != 1 || api.Load() != 1 {
				t.Fatal("failed operation lost rotated credentials or retried an already-refreshed request")
			}
		})
	}
}

func TestCalendarClientCredentialsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_CALENDAR_CLIENTS") != "1" {
		t.Skip("requires explicitly enabled calendar OAuth app credentials")
	}
	for _, vendor := range []struct {
		name, prefix string
		new          func() (interface{ ProbeClient(context.Context) error }, error)
	}{
		{"google", "OAUTH_GOOGLE", func() (interface{ ProbeClient(context.Context) error }, error) { return google.New(google.Config{}) }},
		{"microsoft", "OAUTH_MICROSOFT", func() (interface{ ProbeClient(context.Context) error }, error) {
			return microsoft.New(microsoft.Config{})
		}},
	} {
		t.Run(vendor.name, func(t *testing.T) {
			if os.Getenv(vendor.prefix+"_CLIENT_ID") == "" || os.Getenv(vendor.prefix+"_CLIENT_SECRET") == "" {
				t.Skip("requires both calendar OAuth app credential fields")
			}
			provider, err := vendor.new()
			if err != nil {
				t.Fatal(err)
			}
			if err := provider.ProbeClient(t.Context()); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestCalendarPureFreeSlots(t *testing.T) {
	busy := []calendar.Slot{
		{Start: "2026-12-07T12:25:00.450Z", End: "2026-12-07T13:00:00.450Z"},
		{Start: "2026-12-07T08:00:00Z", End: "2026-12-07T09:45:00.125Z"},
		{Start: "2026-12-07T09:10:00Z", End: "2026-12-07T10:00:00.125Z"},
		{Start: "2026-12-07T14:45:00Z", End: "2026-12-07T16:00:00Z"},
		{Start: "go-invalid-time", End: "2026-12-07T12:00:00Z"},
	}
	before := slices.Clone(busy)
	expected := []calendar.Slot{
		{Start: "2026-12-07T10:00:00.125Z", End: "2026-12-07T12:25:00.450Z"},
		{Start: "2026-12-07T13:00:00.450Z", End: "2026-12-07T14:45:00.000Z"},
	}
	for _, provider := range []struct {
		name    string
		compute func([]calendar.Slot, string, string, int) []calendar.Slot
	}{{"google", google.ComputeFreeSlots}, {"microsoft", microsoft.ComputeFreeSlots}} {
		t.Run(provider.name, func(t *testing.T) {
			if result := provider.compute(busy, windowStart, windowEnd, 60); !slices.Equal(result, expected) || !slices.Equal(before, busy) {
				t.Fatal("free slots did not preserve caller input, merged boundaries, or millisecond precision")
			}
			if result := provider.compute(busy, windowStart, windowEnd, 0); result == nil || len(result) != 0 {
				t.Fatal("invalid slot duration did not produce an empty result")
			}
		})
	}
}

func TestGoogleCalendarRecurringEventsQuery(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if query := r.URL.Query(); query.Get("singleEvents") != "false" || query.Has("orderBy") {
			t.Error("Google Calendar used instance ordering for unexpanded recurring events")
		}
		_, _ = w.Write([]byte(`{"items":[]}`))
	}))
	defer server.Close()
	p, err := google.New(google.Config{APIBaseURL: server.URL, TokenURL: server.URL + "/token"})
	if err != nil {
		t.Fatal(err)
	}
	expand := false
	options := calendar.ListOptions{TimeMin: windowStart, TimeMax: windowEnd, SingleEvents: &expand}
	credentials := calendar.Credentials{AccessToken: "go-fixture"}
	result, err := p.ListEvents(t.Context(), credentials, calendarID, options)
	if err != nil || result.Data == nil || len(result.Data) != 0 || calls.Load() != 1 {
		t.Fatal("Google Calendar rejected a valid unexpanded recurring-event request")
	}
	options.OrderBy = calendar.StartTime
	if _, err := p.ListEvents(t.Context(), credentials, calendarID, options); !errors.Is(err, calendar.ErrInput) || calls.Load() != 1 {
		t.Fatal("incompatible recurring event options reached the vendor")
	}
}

func TestCalendarSecretDefinitionsSupportValueFreeStartupReports(t *testing.T) {
	for _, provider := range []struct {
		name        string
		prefix      string
		definitions func() []secrets.Definition
	}{{"google", "OAUTH_GOOGLE", google.SecretDefinitions}, {"microsoft", "OAUTH_MICROSOFT", microsoft.SecretDefinitions}} {
		t.Run(provider.name, func(t *testing.T) {
			id, secret := provider.prefix+"_CLIENT_ID", provider.prefix+"_CLIENT_SECRET"
			fixture := rand.Text()
			t.Setenv(id, "go-oauth-client-fixture")
			t.Setenv(secret, fixture)
			service := secrets.New(nil)
			if err := service.Register(provider.definitions()...); err != nil {
				t.Fatal(err)
			}
			result, err := service.Report(t.Context(), []string{id, secret})
			data, marshalErr := json.Marshal(result)
			if err != nil || marshalErr != nil || !result.OK || len(result.Entries) != 2 || !result.Entries[1].Required ||
				result.Entries[1].HelpURL == "" || strings.Contains(string(data), fixture) {
				t.Fatal("startup report did not resolve required provider credentials safely")
			}
		})
	}
}
