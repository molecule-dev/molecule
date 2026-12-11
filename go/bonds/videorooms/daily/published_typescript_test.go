package daily_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/videorooms/daily"
	"github.com/molecule-dev/molecule/go/core/videorooms"
)

func TestDailyMatchesPublishedTypeScript(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_DAILY_NODE_DIR")
	if fixture == "" {
		t.Skip("set MOLECULE_TEST_DAILY_NODE_DIR to the pinned npm fixture")
	}
	const name = "go-daily-room"
	const key = "go-daily-fixture-key"
	var requests []any
	var mu sync.Mutex
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		var body map[string]any
		if r.Header.Get("Authorization") != "Bearer "+key {
			t.Error("Daily protocol fixture did not receive its scoped authentication")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodPost && json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("Daily request did not carry a JSON object")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		requests = append(requests, []any{r.Method, r.URL.Path, r.URL.Query(), body})
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/rooms":
			_, _ = w.Write([]byte(`{"name":"go-daily-room","url":"https://example.test/go-daily-room","privacy":"private","config":{"exp":1796716800,"max_participants":4}}`))
		case "GET /v1/rooms/" + name:
			_, _ = w.Write([]byte(`{"name":"go-daily-room","url":"https://example.test/go-daily-room","privacy":"private","config":{"exp":1796716800,"max_participants":4,"enable_recording":null}}`))
		case "POST /v1/meeting-tokens":
			_, _ = w.Write([]byte(`{"token":"go-daily-meeting-token"}`))
		case "GET /v1/recordings":
			_, _ = w.Write([]byte(`{"data":[{"id":"go-first-recording","room_name":"go-daily-room","start_ts":1796716200,"duration":9.5,"status":"finished","download_link":"https://example.test/go-video.mp4"},{"id":"go-second-recording","room_name":"go-daily-room","status":"canceled"},{"id":"go-third-recording","room_name":"go-daily-room","status":"new"}]}`))
		case "DELETE /v1/rooms/" + name:
			w.WriteHeader(http.StatusNoContent)
		case "GET /v1/rooms/go-missing", "DELETE /v1/rooms/go-missing":
			w.WriteHeader(http.StatusNotFound)
		default:
			t.Errorf("unexpected Daily request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	expires := time.Unix(1796716800, 0).UTC()
	p, err := daily.New(daily.Config{APIKey: key, BaseURL: server.URL + "/v1", Clock: func() time.Time { return expires.Add(-time.Hour) }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	recording, max := false, 4
	type dailyComparison struct {
		Created, Existing videorooms.Room
		Recordings        []videorooms.Recording
		Token             string
	}
	var actual dailyComparison
	created, err := p.CreateRoom(ctx, videorooms.CreateOptions{Name: name, Privacy: videorooms.Private, ExpiresAt: &expires,
		MaxParticipants: &max, Recording: &recording})
	if err != nil {
		t.Fatal(err)
	}
	actual.Created = created.Room
	actual.Existing, err = p.GetRoom(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	actual.Token, err = p.CreateMeetingToken(ctx, name, videorooms.TokenOptions{ExpiresAt: &expires, UserName: "go-token"})
	if err != nil {
		t.Fatal(err)
	}
	actual.Recordings, err = p.ListRecordings(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.DeleteRoom(ctx, name); err != nil {
		t.Fatal(err)
	}
	if err := p.DeleteRoom(ctx, "go-missing"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.GetRoom(ctx, "go-missing"); !errors.Is(err, videorooms.ErrNotFound) {
		t.Fatal("Go Daily did not classify the missing room")
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedDailyScript, server.URL+"/v1", key)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("published Daily reference: %v\n%s", err, output)
	}
	var reference dailyComparison
	if err := json.Unmarshal(output, &reference); err != nil || !reflect.DeepEqual(reference, actual) ||
		actual.Created.Recording == nil || *actual.Created.Recording || actual.Existing.Recording == nil || *actual.Existing.Recording {
		t.Fatal("Go and the published Daily room, recording, or token contracts differed")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 14 || !reflect.DeepEqual(requests[:7], requests[7:]) {
		t.Fatal("Go and the published TypeScript provider sent different Daily requests")
	}
}

func TestDailyEnvironmentKeyIsScopedToDefaultAPI(t *testing.T) {
	t.Setenv("DAILY_CO_API_KEY", "go-daily-environment-key")
	if _, err := daily.New(daily.Config{}); err != nil {
		t.Fatal("default API did not resolve the configured key")
	}
	if _, err := daily.New(daily.Config{BaseURL: "https://go-elsewhere.test/v1"}); err == nil {
		t.Fatal("an arbitrary API endpoint implicitly received Daily credentials")
	}
}

const publishedDailyScript = `
import assert from 'node:assert/strict'
import { createProvider } from '@molecule/api-video-rooms-daily-co'
const [baseUrl, apiKey] = process.argv.slice(1)
const provider = createProvider({ baseUrl, apiKey })
const name = 'go-daily-room'
const expiresAt = new Date(1796716800 * 1000)
const Created = await provider.createRoom({ name, privacy: 'private', expiresAt, maxParticipants: 4, recording: false })
const Existing = await provider.getRoom(name)
const Token = await provider.createMeetingToken(name, { expiresAt, userName: 'go-token', isOwner: false })
const Recordings = await provider.listRecordings(name)
await provider.deleteRoom(name)
await provider.deleteRoom('go-missing')
assert.equal(await provider.getRoom('go-missing'), null)
process.stdout.write(JSON.stringify({ Created, Existing, Token, Recordings }))
`
