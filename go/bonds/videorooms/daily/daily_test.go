package daily_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/videorooms/daily"
	"github.com/molecule-dev/molecule/go/core/videorooms"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestDailyRoomProtocol(t *testing.T) {
	now := time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)
	expires, capacity, recording := now.Add(time.Hour), 6, true
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-fixture" {
			t.Error("Daily fixture authorization was missing")
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/rooms":
			var input struct {
				Name, Privacy string
				Properties    struct {
					Expiry    int64  `json:"exp"`
					Max       int    `json:"max_participants"`
					Recording string `json:"enable_recording"`
				}
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Name != "go-room" || input.Privacy != "private" ||
				input.Properties.Expiry != expires.Unix() || input.Properties.Max != capacity || input.Properties.Recording != "cloud" {
				t.Error("room options changed on the wire")
			}
			fmt.Fprintf(w, `{"name":"go-room","url":"https://go.example.com/go-room","privacy":"private","config":{"exp":%d,"max_participants":6,"enable_recording":"cloud"}}`, expires.Unix())
		case "GET /v1/rooms/go-room":
			_, _ = w.Write([]byte(`{"name":"go-room","url":"https://go.example.com/go-room","privacy":"private"}`))
		case "GET /v1/rooms/go-missing", "DELETE /v1/rooms/go-missing":
			w.WriteHeader(404)
		case "DELETE /v1/rooms/go-room":
			w.WriteHeader(204)
		case "POST /v1/meeting-tokens":
			var input struct {
				Properties struct {
					Room   string `json:"room_name"`
					Owner  bool   `json:"is_owner"`
					Expiry int64  `json:"exp"`
				}
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Properties.Room != "go-room" || input.Properties.Owner ||
				input.Properties.Expiry != now.Add(15*time.Minute).Unix() {
				t.Error("meeting token was not scoped, short-lived, and non-administrative")
			}
			_, _ = w.Write([]byte(`{"token":"go-test-token"}`))
		case "GET /v1/recordings":
			if r.URL.Query().Get("room_name") != "go-room" {
				t.Error("recording query omitted room scope")
			}
			_, _ = w.Write([]byte(`{"data":[{"id":"go-recording","room_name":"go-room","status":"finished","start_ts":1760000000,"duration":3.25},{"id":"go-other","room_name":"go-other-room","status":"ready"}]}`))
		default:
			t.Error("Daily provider requested an unexpected route")
			w.WriteHeader(502)
		}
	}))
	defer server.Close()
	backend, err := daily.New(daily.Config{APIKey: "go-fixture", BaseURL: server.URL + "/v1", Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal("could not initialize Daily protocol fixture")
	}
	var registry, independent bond.Registry
	provider := videorooms.NewService(&registry)
	if _, err := provider.GetRoom(t.Context(), "go-room"); !errors.Is(err, videorooms.ErrProvider) {
		t.Fatal("missing application room provider was not reported")
	}
	if err := videorooms.SetProvider(&registry, backend); err != nil || !videorooms.HasProvider(&registry) || videorooms.HasProvider(&independent) {
		t.Fatal("room service did not scope its provider to one application")
	}
	created, err := provider.CreateRoom(t.Context(), videorooms.CreateOptions{Name: "go-room", ExpiresAt: &expires, MaxParticipants: &capacity, Recording: &recording})
	if err != nil || created.Privacy != videorooms.Private || created.Name != "go-room" || created.ExpiresAt == nil || !created.ExpiresAt.Equal(expires) ||
		created.Recording == nil || !*created.Recording || created.MaxParticipants == nil || *created.MaxParticipants != capacity {
		t.Fatal("room response did not normalize provider output")
	}
	if room, err := provider.GetRoom(t.Context(), "go-room"); err != nil || room.Name != created.Name {
		t.Fatal("could not read the known room")
	}
	if _, err := provider.GetRoom(t.Context(), "go-missing"); !errors.Is(err, videorooms.ErrNotFound) {
		t.Fatal("missing room did not return the stable not-found error")
	}
	if err := provider.DeleteRoom(t.Context(), "go-room"); err != nil {
		t.Fatal("delete did not accept the provider's empty response")
	}
	if err := provider.DeleteRoom(t.Context(), "go-missing"); err != nil {
		t.Fatal("delete was not idempotent")
	}
	if _, err := provider.CreateMeetingToken(t.Context(), "..", videorooms.TokenOptions{}); !errors.Is(err, daily.ErrInput) {
		t.Fatal("invalid room reference could be used for a token")
	}
	if token, err := provider.CreateMeetingToken(t.Context(), "go-room", videorooms.TokenOptions{}); err != nil || token == "" {
		t.Fatal("could not mint the bounded meeting token")
	}
	list, err := provider.ListRecordings(t.Context(), "go-room")
	if err != nil || len(list) != 1 || list[0].ID != "go-recording" || list[0].Status != videorooms.Ready || list[0].Duration == nil || *list[0].Duration != 3.25 {
		t.Fatal("recording results leaked another room or lost provider metadata")
	}
}

func TestDailySandboxLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_VIDEO_VENDOR") != "1" || os.Getenv("DAILY_CO_API_KEY") == "" {
		t.Skip("Daily sandbox verification is opt-in")
	}
	p, err := daily.New(daily.Config{})
	if err != nil {
		t.Fatal("Daily credential fixture could not initialize")
	}
	name := "go-" + uuid.New()
	expires, tokenEnd, capacity, recording := time.Now().Add(4*time.Minute), time.Now().Add(2*time.Minute), 2, false
	// Clear only this randomly named room, including a request whose upstream status was uncertain.
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := p.DeleteRoom(ctx, name); err != nil {
			t.Error("Daily sandbox room cleanup was not confirmed")
		}
	})
	created, err := p.CreateRoom(t.Context(), videorooms.CreateOptions{Name: name, Privacy: videorooms.Private, ExpiresAt: &expires, MaxParticipants: &capacity, Recording: &recording})
	if err != nil || created.Name != name || created.Privacy != videorooms.Private {
		t.Fatalf("Daily vendor did not create an isolated private room: %v", err)
	}
	if loaded, err := p.GetRoom(t.Context(), name); err != nil || loaded.Name != name || loaded.URL != created.URL {
		t.Fatalf("Daily vendor did not load the isolated room: %v", err)
	}
	if token, err := p.CreateMeetingToken(t.Context(), name, videorooms.TokenOptions{ExpiresAt: &tokenEnd, UserName: "go-browser-fixture"}); err != nil || token == "" {
		t.Fatalf("Daily room token validation failed: %v", err)
	}
	if recordings, err := p.ListRecordings(t.Context(), name); err != nil || len(recordings) != 0 {
		t.Fatalf("Daily isolated room recordings query failed: %v", err)
	}
	if err := p.DeleteRoom(t.Context(), name); err != nil {
		t.Fatalf("Daily vendor did not remove the isolated room: %v", err)
	}
	if _, err := p.GetRoom(t.Context(), name); !errors.Is(err, videorooms.ErrNotFound) {
		t.Fatal("Daily isolated room was still present after cleanup")
	}
}
