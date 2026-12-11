package zoom_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/videomeetings/zoom"
	"github.com/molecule-dev/molecule/go/core/videomeetings"
)

func TestZoomMatchesPublishedTypeScript(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_ZOOM_NODE_DIR")
	if fixture == "" {
		t.Skip("set MOLECULE_TEST_ZOOM_NODE_DIR to the pinned npm fixture")
	}
	var lock sync.Mutex
	var requests []any
	var scheduled, updated bool
	const username = "go+host@example.test"
	const start = "https://host.example.test/go-fixture"
	const id = "43210"
	const route = "/v2/meetings/" + id
	const collection = "/v2/users/" + username + "/meetings"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		var body map[string]any
		if req.Method == http.MethodPost || req.Method == http.MethodPatch {
			if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
				t.Errorf("could not read Zoom fixture request: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
		}
		if req.Header.Get("Authorization") != "Bearer go-zoom-user-fixture" {
			t.Error("Zoom did not send the scoped fixture identity")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		requests = append(requests, []any{req.Method, req.URL.Path, req.URL.Query(), body})
		meeting := func() map[string]any {
			topic := "Go calendar"
			if updated {
				topic = "Go revised calendar"
			}
			return map[string]any{
				"id": 43210, "topic": topic, "type": 2, "join_url": "https://join.example.test/go-fixture",
				"start_url": start, "start_time": "2026-12-09T08:30:00Z", "timezone": "Europe/Tallinn",
				"duration": 35, "agenda": "go–agenda",
				"settings": map[string]any{"host_video": false, "join_before_host": true, "auto_recording": "none", "vendor_extra": "go-value"},
			}
		}
		write := func(value any) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(value)
		}
		switch req.Method + " " + req.URL.Path {
		case "POST " + collection:
			scheduled, updated = true, false
			write(meeting())
		case "GET " + route:
			if !scheduled {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			write(meeting())
		case "PATCH " + route:
			updated = true
			w.WriteHeader(http.StatusNoContent)
		case "GET " + collection:
			write(map[string]any{"meetings": []any{meeting()}, "next_page_token": "go-next-page"})
		case "DELETE " + route:
			if !scheduled {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			scheduled = false
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected fixture request %s %s", req.Method, req.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	p, err := zoom.New(zoom.Config{APIURL: server.URL + "/v2",
		AccessToken: func(ctx context.Context) (string, error) { return "go-zoom-user-fixture", nil }})
	if err != nil {
		t.Fatal(err)
	}
	var native struct {
		Created, Updated videomeetings.Meeting
		List             videomeetings.Page
	}
	now := time.Date(2026, 12, 9, 10, 30, 0, 0, time.FixedZone("fixture", 7200))
	ctx := t.Context()
	native.Created, err = p.Create(ctx, username, videomeetings.CreateOptions{Topic: "Go calendar", StartTime: &now,
		DurationMinutes: ptr(35), Agenda: ptr("go–agenda"), Timezone: ptr("Europe/Tallinn"),
		Settings: &videomeetings.Settings{HostVideo: ptr(false), JoinBeforeHost: ptr(true), AutoRecording: "none", Extra: map[string]any{"vendor_extra": "go-value"}},
	})
	if err != nil || native.Created.StartURL != start {
		t.Fatal("Go did not preserve its typed host start URL")
	}
	native.Updated, err = p.Update(ctx, id, videomeetings.UpdateOptions{Topic: ptr("Go revised calendar"),
		Settings: &videomeetings.Settings{WaitingRoom: ptr(false)}})
	if err != nil {
		t.Fatal(err)
	}
	native.List, err = p.List(ctx, username, videomeetings.ListOptions{Type: videomeetings.Upcoming, PageSize: ptr(10), PageToken: "go+page/"})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := p.Delete(ctx, id); err != nil {
			t.Fatal(err)
		}
	}
	if got, err := p.Get(ctx, id); err != nil || got != nil {
		t.Fatal("the deleted meeting was not reported as absent")
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedZoomProbe, server.URL+"/v2", username, id)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("published Zoom fixture failed: %v\n%s", err, output)
	}
	var reference any
	raw, err := json.Marshal(native)
	if err != nil || strings.Contains(string(raw), start) || json.Unmarshal(output, &reference) != nil {
		t.Fatal("Zoom's participant representation could not be compared safely")
	}
	var got any
	if json.Unmarshal(raw, &got) != nil {
		t.Fatal("could not decode Go's published Zoom participant data")
	}
	// Both providers preserve instants. Go's time encoder omits trailing fractional zeros.
	fixTimes := func(meeting map[string]any) {
		raw, _ := meeting["startTime"].(string)
		value, err := time.Parse(time.RFC3339Nano, raw)
		if err == nil {
			meeting["startTime"] = value.UTC().Format(time.RFC3339Nano)
		}
	}
	published := reference.(map[string]any)
	for _, key := range []string{"Created", "Updated"} {
		fixTimes(published[key].(map[string]any))
	}
	for _, meeting := range published["List"].(map[string]any)["meetings"].([]any) {
		fixTimes(meeting.(map[string]any))
	}
	if !reflect.DeepEqual(got, reference) {
		t.Fatal("Go and the published TypeScript provider differ on Zoom meeting data")
	}
	lock.Lock()
	defer lock.Unlock()
	if len(requests) != 14 || !reflect.DeepEqual(requests[:7], requests[7:]) {
		t.Fatal("Go and TypeScript sent different Zoom lifecycle requests")
	}
}

func TestZoomCredentialDefaultsStayOnOfficialOrigins(t *testing.T) {
	t.Setenv("ZOOM_ACCOUNT_ID", "go-zoom-local-account")
	t.Setenv("ZOOM_CLIENT_ID", "go-zoom-local-client")
	t.Setenv("ZOOM_CLIENT_SECRET", "go-zoom-local-secret")
	if _, err := zoom.New(zoom.Config{}); err != nil {
		t.Fatal("default Zoom endpoints did not accept the configured account")
	}
	config := zoom.Config{APIURL: "https://go-fixture.test/v2"}
	if _, err := zoom.New(config); err == nil {
		t.Fatal("a custom endpoint implicitly received production environment credentials")
	}
	config.ClientSecret = "go-local-private-marker"
	raw, err := json.Marshal(config)
	if err != nil || strings.Contains(string(raw), config.ClientSecret) || strings.Contains(fmt.Sprintf("%#v", config), config.ClientSecret) {
		t.Fatal("configuration serialization exposed the Zoom credential")
	}
}

const publishedZoomProbe = `
import assert from 'node:assert/strict'
import { createProvider } from '@molecule/api-video-meetings-zoom'
const [baseUrl, owner, id] = process.argv.slice(1)
const provider = createProvider({ baseUrl, accessToken: async () => 'go-zoom-user-fixture' })
const Created = await provider.createMeeting({ topic: 'Go calendar', startTime: new Date('2026-12-09T10:30:00+02:00'),
  durationMinutes: 35, agenda: 'go–agenda', timezone: 'Europe/Tallinn',
  settings: { hostVideo: false, joinBeforeHost: true, autoRecording: 'none', extra: { vendor_extra: 'go-value' } } }, owner)
const Updated = await provider.updateMeeting(id, { topic: 'Go revised calendar', settings: { waitingRoom: false } })
const List = await provider.listMeetings(owner, { type: 'upcoming', pageSize: 10, pageToken: 'go+page/' })
await provider.deleteMeeting(id)
await provider.deleteMeeting(id)
assert.equal(await provider.getMeeting(id), null)
for (const meeting of [Created, Updated, ...List.meetings]) {
  assert.equal(meeting.startUrl, 'https://host.example.test/go-fixture')
  delete meeting.startUrl
}
process.stdout.write(JSON.stringify({ Created, Updated, List }))
`
