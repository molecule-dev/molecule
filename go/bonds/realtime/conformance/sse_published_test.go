package conformance

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/realtime/sse"
	"github.com/molecule-dev/molecule/go/core/realtime"
)

const sseReference = `
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createProvider } from '@molecule/api-realtime-sse'

const httpServer = createServer((request, response) => {
  response.writeHead(request.url === '/go-health' ? 200 : 404)
  response.end('go-api')
})
const provider = createProvider({
  httpServer, path: '/go-events', keepAliveInterval: 20,
  corsOrigin: 'https://go-stream.example.test', headers: { 'X-Go-Stream': 'go-configured' },
})
await assert.rejects(provider.getPresence('go-unknown-room'), /does not exist/)
await assert.rejects(provider.leaveRoom('go-unknown-room', 'go-unknown-client'), /does not exist/)
provider.onJoinRequest(({ room, auth, headers }) =>
  ['go-first', 'go-second'].includes(room) && auth.token === 'go-stream-token' &&
  headers.cookie === 'go-stream=go-session')
provider.onMessage((room, id, event, data) => {
  void provider.sendTo(id, 'go-echo', { room, event, data })
})
httpServer.listen(0, '127.0.0.1', () => {
  console.log('go-listening ' + httpServer.address().port)
})
`

func TestSSEWireContract(t *testing.T) {
	t.Run("Go", func(t *testing.T) {
		exerciseSSEWire(t, serveGoSSE(t))
	})
	t.Run("Published", func(t *testing.T) {
		exerciseSSEWire(t, servePublishedSSE(t))
	})
}

func serveGoSSE(t *testing.T) string {
	t.Helper()
	const origin = "https://go-stream.example.test"
	provider, err := sse.New(sse.Config{
		Path: "/go-events", KeepAlive: 20 * time.Millisecond,
		AllowedOrigins: []string{origin}, Headers: http.Header{"X-Go-Stream": {"go-configured"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	provider.OnJoinRequest(func(_ context.Context, req realtime.JoinRequest) (bool, error) {
		return (req.Room == "go-first" || req.Room == "go-second") && req.Auth["token"] == "go-stream-token" &&
			req.Headers.Get("Cookie") == "go-stream=go-session", nil
	})
	provider.OnMessage(func(ctx context.Context, room, id, event string, data json.RawMessage) {
		if err := provider.SendTo(ctx, id, "go-echo", map[string]any{"room": room, "event": event, "data": data}); err != nil {
			t.Error("the provider could not echo a dispatched SSE event")
		}
	})
	mux := http.NewServeMux()
	mux.HandleFunc("GET /go-health", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "go-api")
	})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = provider.Close()
		t.Fatal(err)
	}
	server := &http.Server{Handler: mux, ReadHeaderTimeout: time.Second}
	t.Cleanup(func() {
		_ = provider.Close()
		_ = server.Close()
		_ = listener.Close()
	})
	if err := provider.AttachHTTPServer(t.Context(), server); err != nil {
		t.Fatal(err)
	}
	go func() { _ = server.Serve(listener) }()
	return "http://" + listener.Addr().String()
}

func servePublishedSSE(t *testing.T) string {
	t.Helper()
	dir := os.Getenv("MOLECULE_TEST_SSE_NODE_DIR")
	if dir == "" {
		t.Skip("set MOLECULE_TEST_SSE_NODE_DIR to the installed SSE reference")
	}
	if _, err := os.Stat(filepath.Join(dir, "node_modules", "@molecule", "api-realtime-sse", "dist", "index.js")); err != nil {
		t.Fatal("the pinned SSE reference is missing")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", sseReference)
	command.Dir = dir
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	stdout, err := command.StdoutPipe()
	if err != nil || command.Start() != nil {
		cancel()
		t.Fatal("the published SSE reference could not start")
	}
	t.Cleanup(func() {
		cancel()
		_ = command.Wait()
	})
	lines := bufio.NewScanner(stdout)
	for lines.Scan() {
		if port, found := strings.CutPrefix(lines.Text(), "go-listening "); found {
			return "http://127.0.0.1:" + port
		}
	}
	t.Fatal("the published SSE reference did not open a loopback listener")
	return ""
}

func exerciseSSEWire(t *testing.T, base string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	const origin, cookie = "https://go-stream.example.test", "go-stream=go-session"
	request := func(method, suffix, credentials, body string) *http.Response {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, base+suffix, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if credentials != "" {
			req.Header.Set("Cookie", credentials)
		}
		req.Header.Set("Origin", origin)
		if method == http.MethodPost {
			req.Header.Set("Content-Type", "application/json")
		}
		response, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal("the live SSE request did not complete")
		}
		return response
	}
	health := request(http.MethodGet, "/go-health", "", "")
	healthBody, err := io.ReadAll(health.Body)
	_ = health.Body.Close()
	if err != nil || health.StatusCode != 200 || string(healthBody) != "go-api" {
		t.Fatal("the attached SSE provider interfered with the existing API")
	}
	preflight := request(http.MethodOptions, "/go-events", "", "")
	_ = preflight.Body.Close()
	if preflight.StatusCode != 204 || preflight.Header.Get("Access-Control-Allow-Origin") != origin ||
		preflight.Header.Get("Access-Control-Allow-Credentials") != "true" ||
		preflight.Header.Get("Access-Control-Allow-Methods") != "GET, POST, OPTIONS" {
		t.Fatal("credentialed SSE preflight disagreed with the public contract")
	}
	const endpoint = "/go-events?token=go-stream-token"
	stream := request(http.MethodGet, endpoint+"&room=go-first&rooms=go-first,go-second&room=go-denied", cookie, "")
	defer stream.Body.Close()
	if stream.StatusCode != 200 || !strings.HasPrefix(stream.Header.Get("Content-Type"), "text/event-stream") ||
		stream.Header.Get("X-Go-Stream") != "go-configured" || stream.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatal("the stream omitted its content type, no-buffering header, or custom header")
	}
	scanner := bufio.NewScanner(stream.Body)
	next := func(want string) map[string]any {
		t.Helper()
		var event string
		var data map[string]any
		for scanner.Scan() {
			line := scanner.Text()
			if name, found := strings.CutPrefix(line, "event: "); found {
				event = name
			}
			if raw, found := strings.CutPrefix(line, "data: "); found && json.Unmarshal([]byte(raw), &data) != nil {
				t.Fatal("SSE event data was malformed")
			}
			if line == "" && event != "" {
				if event != want {
					t.Fatalf("received SSE event %q, want %q", event, want)
				}
				return data
			}
		}
		t.Fatalf("stream ended before receiving %q", want)
		return nil
	}
	clientID, ok := next("connected")["clientId"].(string)
	if !ok || clientID == "" {
		t.Fatal("the connected event omitted its client identity")
	}
	for _, room := range []string{"go-first", "go-second"} {
		if data := next(realtime.JoinedEvent); !reflect.DeepEqual(data, map[string]any{"room": room}) {
			t.Fatal("subscribe joins lost ordering, deduplication, or the room")
		}
		presence := map[string]any{"room": room, "presence": []any{map[string]any{"clientId": clientID}}}
		if data := next(realtime.PresenceEvent); !reflect.DeepEqual(data, presence) {
			t.Fatal("subscribe presence did not identify the stream in its room")
		}
	}
	denied := next(realtime.DeniedEvent)
	if reason, ok := denied["reason"].(string); denied["room"] != "go-denied" || !ok || reason == "" {
		t.Fatal("guard refusal did not include the denied room and reason")
	}
	post := func(suffix, credential, raw string, status int, message string) {
		t.Helper()
		response := request(http.MethodPost, suffix, credential, raw)
		defer response.Body.Close()
		var body map[string]any
		want := map[string]any{"ok": true}
		if message != "" {
			want = map[string]any{"error": message}
		}
		if err := json.NewDecoder(response.Body).Decode(&body); err != nil || response.StatusCode != status || !reflect.DeepEqual(body, want) {
			t.Fatalf("SSE POST returned status %d and body %v, want %d and %v", response.StatusCode, body, status, want)
		}
	}
	command := func(fields string) string { return `{"clientId":"` + clientID + `",` + fields + `}` }
	post(endpoint, cookie, `{"clientId":41}`, 400, "Missing clientId")
	post(endpoint, cookie, `{"ClientID":"`+clientID+`"}`, 400, "Missing clientId")
	post(endpoint, cookie, `{"clientId":`, 400, "Invalid JSON")
	post(endpoint, cookie, command(`"event":null`), 400, "Invalid event")
	post(endpoint, cookie, command(`"event":""`), 400, "Invalid event")
	post(endpoint, cookie, command(`"event":"go-invalid\nevent"`), 400, "Invalid event")
	post(endpoint, cookie, command(`"event":"molecule:go-unknown"`), 400, `Unknown reserved event "molecule:go-unknown"`)
	post(endpoint, cookie, command(`"event":"molecule:join","data":{"room":false}`), 400, "Invalid join payload")
	post(endpoint, cookie, command(`"event":"molecule:leave","data":{}`), 400, "Invalid leave payload")
	post(endpoint, cookie, command(`"event":"molecule:room-send","data":{"room":"go-first"}`), 400, "Invalid room-send payload")
	post(endpoint, cookie, command(`"event":"molecule:room-send","data":{"room":"go-denied","event":"go-update"}`), 403, `Not joined to room "go-denied"`)
	update := command(`"event":"molecule:room-send","data":{"room":"go-first","Room":"go-denied","event":"go-update","data":{"marker":"go-value"}}`)
	post(endpoint, "go-stream=go-other", update, 404, "Unknown clientId")
	post("/go-events?token=go-other", cookie, update, 404, "Unknown clientId")
	post(endpoint, cookie, update, 200, "")
	if echo := next("go-echo"); !reflect.DeepEqual(echo, map[string]any{
		"room": "go-first", "event": "go-update", "data": map[string]any{"marker": "go-value"},
	}) {
		t.Fatal("a room-send dispatch changed the public event or payload")
	}
	post(endpoint, cookie, command(`"room":"go-second","data":{"marker":"go-default"}`), 200, "")
	if echo := next("go-echo"); echo["event"] != "message" || echo["room"] != "go-second" {
		t.Fatal("an omitted event did not dispatch the default message to the selected room")
	}
	leave := command(`"event":"molecule:leave","data":{"room":"go-second"}`)
	for range 2 {
		post(endpoint, cookie, leave, 202, "")
		if data := next(realtime.LeftEvent); !reflect.DeepEqual(data, map[string]any{"room": "go-second"}) {
			t.Fatal("idempotent leave did not acknowledge the original room")
		}
	}
	for scanner.Scan() {
		if scanner.Text() == ": keepalive" {
			return
		}
	}
	t.Fatal("the idle stream did not emit a keepalive comment")
}
