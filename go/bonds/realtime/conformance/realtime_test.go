package conformance

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"github.com/molecule-dev/molecule/go/bonds/realtime/sse"
	"github.com/molecule-dev/molecule/go/bonds/realtime/ws"
	"github.com/molecule-dev/molecule/go/core/realtime"
)

type liveProvider interface {
	realtime.Provider
	http.Handler
}

type connection struct {
	id    string
	send  func(realtime.Frame, int)
	next  func() realtime.Frame
	close func()
}

func TestSSEProtocol(t *testing.T) {
	provider, err := sse.New(sse.Config{Authenticate: authenticate})
	if err != nil {
		t.Fatal(err)
	}
	exercise(t, provider, "/sse", sseClient)
}

func TestWebSocketProtocol(t *testing.T) {
	provider, err := ws.New(ws.Config{Authenticate: authenticate})
	if err != nil {
		t.Fatal(err)
	}
	exercise(t, provider, "/ws", socketClient)
}

func authenticate(r *http.Request) (string, bool) {
	cookie, err := r.Cookie("go-fixture-session")
	if err != nil {
		return "", false
	}
	return cookie.Value, cookie.Value == "go-owner" || cookie.Value == "go-outsider"
}

func exercise(t *testing.T, provider liveProvider, path string,
	dial func(*testing.T, context.Context, string, string, <-chan string) connection) {
	t.Helper()
	const room = "go-private-room"
	server := httptest.NewServer(provider)
	t.Cleanup(server.Close)
	t.Cleanup(func() { _ = provider.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	connections := make(chan string, 4)
	provider.OnConnection(func(id string) { connections <- id })
	provider.OnJoinRequest(func(_ context.Context, req realtime.JoinRequest) (bool, error) {
		return req.Room == room && req.Auth["marker"] == "go-join", nil
	})
	provider.OnJoinRequest(func(_ context.Context, req realtime.JoinRequest) (bool, error) {
		return strings.Contains(req.Headers.Get("Cookie"), "go-fixture-session=go-owner"), nil
	})
	type packet struct{ room, user, event, data string }
	inbound := make(chan packet, 4)
	provider.OnMessage(func(_ context.Context, room, id, event string, raw json.RawMessage) {
		inbound <- packet{room, id, event, string(raw)}
	})
	endpoint := server.URL + path + "?marker=go-join"
	crossSite, _ := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	crossSite.Header.Set("Origin", "https://outside.example")
	resp, err := server.Client().Do(crossSite)
	if err != nil || resp.StatusCode != 403 {
		t.Fatal("transport accepted an untrusted browser origin")
	}
	_ = resp.Body.Close()
	anonymous, err := server.Client().Get(endpoint)
	if err != nil || anonymous.StatusCode != 401 {
		t.Fatal("transport started an unauthenticated connection with an explicit auth policy")
	}
	_ = anonymous.Body.Close()

	owner := dial(t, ctx, endpoint, "go-owner", connections)
	defer owner.close()
	outsider := dial(t, ctx, endpoint, "go-outsider", connections)
	defer outsider.close()
	if owner.id == "" || outsider.id == "" || owner.id == outsider.id {
		t.Fatal("transport did not allocate independent client IDs")
	}
	before := outbound(realtime.RoomSendEvent, map[string]any{"room": room, "event": "go-chat", "data": "go-before-join"})
	outsider.send(before, 403)
	join := outbound(realtime.JoinEvent, map[string]string{"room": room})
	outsider.send(join, 202)
	if denial := outsider.next(); denial.Event != realtime.DeniedEvent {
		t.Fatal("one failed join guard did not deny the connection")
	}
	owner.send(join, 202)
	if accepted := owner.next(); accepted.Event != realtime.JoinedEvent || !strings.Contains(string(accepted.Data), room) {
		t.Fatal("authorized join did not receive its protocol acknowledgement")
	}
	if presence := owner.next(); presence.Event != realtime.PresenceEvent || !strings.Contains(string(presence.Data), owner.id) || strings.Contains(string(presence.Data), outsider.id) {
		t.Fatal("private room presence leaked a denied client or omitted its admitted owner")
	}
	if current := provider.Presence(room); len(current) != 1 || current[0].ClientID != owner.id || current[0].JoinedAt.IsZero() {
		t.Fatal("room registry did not retain safe current presence")
	}
	owner.send(join, 202)
	if again := owner.next(); again.Event != realtime.JoinedEvent {
		t.Fatal("repeating a join did not return an idempotent acknowledgement")
	}
	owner.send(outbound(realtime.RoomSendEvent, map[string]any{"room": room, "event": "go-chat", "data": "go-after-join"}), 200)
	select {
	case got := <-inbound:
		if got.room != room || got.user != owner.id || got.event != "go-chat" || got.data != `"go-after-join"` {
			t.Fatal("transport forwarded an unauthorized or malformed incoming event")
		}
	case <-ctx.Done():
		t.Fatal("authorized incoming event was not delivered")
	}
	if err := provider.Broadcast(ctx, room, "go-broadcast", map[string]string{"room": room}); err != nil {
		t.Fatal("server could not broadcast to the private room")
	}
	if received := owner.next(); received.Event != "go-broadcast" {
		t.Fatal("room did not receive the server-originated event")
	}
	if err := provider.SendTo(ctx, outsider.id, "go-private-account-event", "go-target"); err != nil {
		t.Fatal("server could not send to the intended connection")
	}
	if received := outsider.next(); received.Event != "go-private-account-event" {
		t.Fatal("broadcast to a private room reached a client outside it")
	}
	owner.send(outbound(realtime.LeaveEvent, map[string]string{"room": room}), 202)
	if left := owner.next(); left.Event != realtime.LeftEvent || len(provider.Presence(room)) != 0 {
		t.Fatal("leaving did not clear the room membership")
	}
	managed, err := provider.CreateRoom(ctx, "go-server-managed", realtime.RoomOptions{MaxClients: 1, Persistent: true})
	if err != nil || provider.JoinRoom(ctx, managed.ID, owner.id) != nil || !errors.Is(provider.JoinRoom(ctx, managed.ID, outsider.id), realtime.ErrCapacity) {
		t.Fatal("trusted server room did not enforce capacity")
	}
	if err := provider.LeaveRoom(ctx, managed.ID, owner.id); err != nil || len(provider.Rooms()) != 1 {
		t.Fatal("persistent managed room disappeared after its last client left")
	}
}

func socketClient(t *testing.T, ctx context.Context, endpoint, subject string, clients <-chan string) connection {
	t.Helper()
	address := "ws" + strings.TrimPrefix(endpoint, "http")
	header := http.Header{"Cookie": {"go-fixture-session=" + subject}}
	socket, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatal("could not connect to the WebSocket fixture")
	}
	var id string
	select {
	case id = <-clients:
	case <-ctx.Done():
		t.Fatal("provider did not record the WebSocket connection")
	}
	return connection{id: id, close: func() { _ = socket.CloseNow() }, send: func(frame realtime.Frame, _ int) {
		t.Helper()
		if err := wsjson.Write(ctx, socket, frame); err != nil {
			t.Fatal("client frame could not be written")
		}
	}, next: func() realtime.Frame {
		t.Helper()
		var frame realtime.Frame
		if err := wsjson.Read(ctx, socket, &frame); err != nil {
			t.Fatal("expected WebSocket frame was not received")
		}
		return frame
	}}
}

func sseClient(t *testing.T, ctx context.Context, endpoint, subject string, clients <-chan string) connection {
	t.Helper()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	req.Header.Set("Cookie", "go-fixture-session="+subject)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatal("could not establish the SSE stream")
	}
	scanner := bufio.NewScanner(resp.Body)
	next := func() realtime.Frame {
		t.Helper()
		var frame realtime.Frame
		for scanner.Scan() {
			line := scanner.Text()
			if line == "" && frame.Event != "" {
				return frame
			}
			if value, ok := strings.CutPrefix(line, "event: "); ok {
				frame.Event = value
			}
			if value, ok := strings.CutPrefix(line, "data: "); ok {
				frame.Data = json.RawMessage(value)
			}
		}
		t.Fatal("expected SSE frame was not received")
		return frame
	}
	connected := next()
	var info struct {
		ClientID string `json:"clientId"`
	}
	if connected.Event != "connected" || json.Unmarshal(connected.Data, &info) != nil {
		t.Fatal("SSE connection did not emit its client identity")
	}
	select {
	case id := <-clients:
		if id != info.ClientID {
			t.Fatal("client callback and wire frame disagreed about the stream identity")
		}
	case <-ctx.Done():
		t.Fatal("provider did not record the SSE connection")
	}
	send := func(frame realtime.Frame, expected int) {
		t.Helper()
		payload, err := json.Marshal(struct {
			realtime.Frame
			ClientID string `json:"clientId"`
		}{Frame: frame, ClientID: info.ClientID})
		if err != nil {
			t.Fatal("client command could not be encoded")
		}
		post, _ := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(string(payload)))
		post.Header.Set("Content-Type", "application/json")
		post.Header.Set("Cookie", "go-fixture-session="+subject)
		reply, err := http.DefaultClient.Do(post)
		if err != nil {
			t.Fatal("client command could not be posted")
		}
		defer reply.Body.Close()
		if reply.StatusCode != expected {
			t.Errorf("SSE command returned %d, want %d", reply.StatusCode, expected)
		}
	}
	return connection{id: info.ClientID, send: send, next: next, close: func() { _ = resp.Body.Close() }}
}

func outbound(event string, data any) realtime.Frame {
	raw, _ := json.Marshal(data)
	return realtime.Frame{Event: event, Data: raw}
}
