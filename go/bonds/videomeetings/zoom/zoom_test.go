package zoom_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/videomeetings/zoom"
	"github.com/molecule-dev/molecule/go/core/videomeetings"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func ptr[T any](value T) *T { return &value }

func TestZoomMeetingLifecycleAndOAuthCache(t *testing.T) {
	const id = "19999999999999999"
	const joinURL = "https://join.example.test/go-fixture"
	const hostURL = "https://host.example.test/go-private-fixture"
	var accountCalls atomic.Int32
	var deleted atomic.Bool
	var patched atomic.Bool
	var elapsed atomic.Int64
	base := time.Date(2026, time.December, 8, 11, 30, 0, 0, time.UTC)
	ctx := t.Context()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/oauth/token" {
			client, secret, hasBasic := r.BasicAuth()
			if r.Method != http.MethodPost || !hasBasic || client != "go-fixture-app" || secret != "go-fixture-value" ||
				r.URL.Query().Get("grant_type") != "account_credentials" || r.URL.Query().Get("account_id") != "go-fixture+account" {
				t.Error("account token request did not match Zoom OAuth wire contract")
			}
			accountCalls.Add(1)
			_, _ = w.Write([]byte(`{"access_token":"go-account-fixture-token","expires_in":120}`))
			return
		}
		if r.Header.Get("Authorization") != "Bearer go-account-fixture-token" {
			t.Error("Zoom meeting request did not use the cached account token")
		}
		decode := func() map[string]any {
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("invalid Zoom meeting request, %v", err)
			}
			return body
		}
		write := func(meeting any) { _ = json.NewEncoder(w).Encode(meeting) }
		meeting := map[string]any{
			"id": json.Number(id), "topic": "go-design review", "type": 8,
			"start_time": "2026-12-08T11:30:00Z", "duration": 25, "timezone": "Europe/Tallinn",
			"join_url": joinURL, "start_url": hostURL, "settings": map[string]any{"host_video": false, "waiting_room": true, "custom": "go-extra"},
		}
		if patched.Load() {
			meeting["topic"] = "go-updated review"
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /v2/users/me/meetings":
			expected := map[string]any{"topic": "go-design review", "type": float64(8), "start_time": "2026-12-08T11:30:00.000Z", "duration": float64(25),
				"timezone": "Europe/Tallinn", "settings": map[string]any{"host_video": false, "waiting_room": true, "custom": "go-extra"}}
			if body := decode(); !reflect.DeepEqual(body, expected) {
				t.Error("create body did not match the scheduled meeting protocol")
			}
			write(meeting)
		case "PATCH /v2/meetings/" + id:
			if body := decode(); !reflect.DeepEqual(body, map[string]any{"topic": "go-updated review"}) {
				t.Error("patch added fields outside the requested update")
			}
			patched.Store(true)
			w.WriteHeader(http.StatusNoContent)
		case "GET /v2/meetings/" + id:
			if deleted.Load() {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			write(meeting)
		case "GET /v2/users/go+host@example.test/meetings":
			if q := r.URL.Query(); q.Get("type") != "upcoming" || q.Get("page_size") != "25" || q.Get("next_page_token") != "go-cursor+/" {
				t.Error("list request did not preserve filter and page controls")
			}
			write(map[string]any{"meetings": []any{meeting}, "next_page_token": "go-next"})
		case "DELETE /v2/meetings/" + id:
			if deleted.Swap(true) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected meeting route %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := zoom.New(zoom.Config{
		AccountID: "go-fixture+account", ClientID: "go-fixture-app", ClientSecret: "go-fixture-value",
		APIURL: server.URL + "/v2", OAuthURL: server.URL + "/oauth/token", Clock: func() time.Time { return base.Add(time.Duration(elapsed.Load())) },
	})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if videomeetings.HasProvider(registry) {
		t.Fatal("unbound registry resolves a video meeting provider")
	}
	if err := videomeetings.SetProvider(registry, provider); err != nil || !videomeetings.HasProvider(registry) {
		t.Fatalf("register Zoom provider: %v", err)
	}
	created, err := videomeetings.Create(ctx, registry, "", videomeetings.CreateOptions{
		Topic: "go-design review", Type: videomeetings.Recurring, StartTime: &base, DurationMinutes: ptr(25), Timezone: ptr("Europe/Tallinn"),
		Settings: &videomeetings.Settings{HostVideo: ptr(false), WaitingRoom: ptr(true), Extra: map[string]any{"custom": "go-extra"}},
	})
	if err != nil || created.ID != id || created.MeetingCode != id || created.JoinURL != joinURL || created.StartURL != hostURL ||
		created.Type != videomeetings.Recurring || created.StartTime == nil || !created.StartTime.Equal(base) || created.Settings == nil ||
		created.Settings.HostVideo == nil || *created.Settings.HostVideo || created.Settings.Extra["custom"] != "go-extra" {
		t.Fatal("new meeting was not normalized")
	}
	participant, err := json.Marshal(created)
	if err != nil || strings.Contains(string(participant), hostURL) || !strings.Contains(string(participant), joinURL) {
		t.Fatal("participant JSON does not protect the host start URL")
	}
	updated, err := videomeetings.Update(ctx, registry, id, videomeetings.UpdateOptions{Topic: ptr("go-updated review")})
	if err != nil || updated.Topic != "go-updated review" {
		t.Fatalf("updated meeting was not fetched, %v", err)
	}
	page, err := videomeetings.List(ctx, registry, "go+host@example.test", videomeetings.ListOptions{Type: videomeetings.Upcoming, PageSize: ptr(25), PageToken: "go-cursor+/"})
	if err != nil || page.NextPageToken != "go-next" || len(page.Meetings) != 1 || page.Meetings[0].ID != id || accountCalls.Load() != 1 {
		t.Fatal("list results or account token reuse did not match Zoom's contract")
	}
	if err := videomeetings.Delete(ctx, registry, id); err != nil {
		t.Fatal(err)
	}
	if err := videomeetings.Delete(ctx, registry, id); err != nil {
		t.Fatal("deleting an already removed meeting was not idempotent")
	}
	elapsed.Store(int64(61 * time.Second))
	var requests sync.WaitGroup
	for range 8 {
		requests.Go(func() {
			if meeting, err := videomeetings.Get(ctx, registry, id); meeting != nil || err != nil {
				t.Error("deleted meeting was not returned as missing")
			}
		})
	}
	requests.Wait()
	if accountCalls.Load() != 2 {
		t.Fatalf("concurrent expiry generated %d OAuth exchanges, expected 2 total", accountCalls.Load())
	}
}

func TestZoomUserTokenResolverSkipsAccountCredentials(t *testing.T) {
	var requested atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		expected := "Bearer go-user-a"
		if r.URL.Path == "/v2/meetings/go-b" {
			expected = "Bearer go-user-b"
		}
		if r.URL.Path == "/unused-oauth" || r.Header.Get("Authorization") != expected {
			t.Error("request did not use its user-scoped bearer token")
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()
	p, err := zoom.New(zoom.Config{APIURL: server.URL + "/v2", OAuthURL: server.URL + "/unused-oauth",
		AccessToken: func(context.Context) (string, error) {
			if requested.Add(1) == 1 {
				return "go-user-a", nil
			}
			return "go-user-b", nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"go-a", "go-b"} {
		if meeting, err := p.Get(t.Context(), id); meeting != nil || err != nil {
			t.Fatal("missing user meeting not normalized")
		}
	}
	if requested.Load() != 2 {
		t.Fatal("user-scoped token was cached across requests")
	}
}
