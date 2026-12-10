package conformance

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"github.com/molecule-dev/molecule/go/bonds/realtime/socketio"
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
	exercise(t, provider, "/sse", sseClient, realtime.ErrUnknownRoom)
}

func TestSSEVerifiesHandshakeCredentialsAndBodyLimit(t *testing.T) {
	headers := http.Header{"X-Go-Stream": {"go-original", "go-second"}}
	provider, err := sse.New(sse.Config{Headers: headers})
	if err != nil {
		t.Fatal(err)
	}
	headers["X-Go-Stream"][0] = "go-mutation"
	for name, value := range map[string]string{
		"Access-Control-Allow-Origin": "*",
		"Content-Length":              "500",
		"X-Go-Fixture":                "go-bad\r\nX-Go-Unwanted: injected",
	} {
		if _, err := sse.New(sse.Config{Headers: http.Header{name: {value}}}); !errors.Is(err, realtime.ErrInvalid) {
			t.Fatalf("unsafe SSE configuration for %s was accepted", name)
		}
	}
	connected := make(chan string, 2)
	provider.OnConnection(func(id string) { connected <- id })
	server := httptest.NewServer(provider)
	t.Cleanup(server.Close)
	t.Cleanup(func() { _ = provider.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	endpoint := server.URL + "/sse"
	connect := func(query, cookie, authorization string) string {
		t.Helper()
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+query, nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Cookie", cookie)
		request.Header.Set("Authorization", authorization)
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = response.Body.Close() })
		if response.StatusCode != http.StatusOK {
			t.Fatalf("SSE subscription returned HTTP %d", response.StatusCode)
		}
		if values := response.Header.Values("X-Go-Stream"); len(values) != 2 || values[0] != "go-original" || values[1] != "go-second" {
			t.Fatal("SSE headers lost their configured values or kept caller-owned mutable state")
		}
		select {
		case id := <-connected:
			return id
		case <-ctx.Done():
			t.Fatal("the stream did not acquire a connection")
			return ""
		}
	}
	post := func(query, cookie, authorization, payload string, streaming bool, status int, message string) {
		t.Helper()
		request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint+query, strings.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Cookie", cookie)
		request.Header.Set("Authorization", authorization)
		if streaming {
			request.ContentLength = -1
		}
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		raw, err := io.ReadAll(io.LimitReader(response.Body, 1024))
		if err != nil || response.StatusCode != status || !strings.Contains(string(raw), message) {
			t.Fatalf("SSE POST returned HTTP %d or an unexpected response shape", response.StatusCode)
		}
	}
	const cookie, header = "go-session=go-example", "Bearer go-header"
	first := connect("?token=go-query", cookie, header)
	payload, err := json.Marshal(map[string]string{"clientId": first, "event": "go-test-event"})
	if err != nil {
		t.Fatal(err)
	}
	post("?token=go-query", cookie, header, string(payload), false, http.StatusOK, `"ok":true`)
	post("?token=go-query", "go-session=go-other", header, string(payload), false, http.StatusNotFound, "Unknown clientId")
	post("?token=go-query", cookie, "Bearer go-other", string(payload), false, http.StatusNotFound, "Unknown clientId")
	post("?token=go-other", cookie, header, string(payload), false, http.StatusNotFound, "Unknown clientId")
	second := connect("?token=go-bearer", "", "")
	payload, err = json.Marshal(map[string]string{"clientId": second, "event": "go-test-event"})
	if err != nil {
		t.Fatal(err)
	}
	post("", "", "Bearer go-bearer", string(payload), false, http.StatusOK, `"ok":true`)
	post("", "", "", string(payload), false, http.StatusNotFound, "Unknown clientId")
	for _, streaming := range []bool{false, true} {
		post("", "", "", strings.Repeat(" ", realtime.MaxFrameBytes+1), streaming, http.StatusRequestEntityTooLarge, "Message is too large")
	}
}

func TestWebSocketProtocol(t *testing.T) {
	provider, err := ws.New(ws.Config{Authenticate: authenticate})
	if err != nil {
		t.Fatal(err)
	}
	exercise(t, provider, "/ws", socketClient, realtime.ErrUnknownRoom)
}

func TestSocketIOProtocol(t *testing.T) {
	provider, err := socketio.New(socketio.Config{Authenticate: authenticate})
	if err != nil {
		t.Fatal(err)
	}
	exercise(t, provider, "/socket.io/", socketIOClient, nil)
}

func TestSocketIOImmediateCommand(t *testing.T) {
	provider, err := socketio.New(socketio.Config{Authenticate: authenticate})
	if err != nil {
		t.Fatal(err)
	}
	provider.OnJoinRequest(func(_ context.Context, req realtime.JoinRequest) (bool, error) {
		return req.Room == "go-immediate", nil
	})
	entered, release := make(chan struct{}), make(chan struct{})
	provider.OnConnection(func(string) {
		close(entered)
		<-release
	})
	server := httptest.NewServer(provider)
	t.Cleanup(server.Close)
	t.Cleanup(func() { _ = provider.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	endpoint := "ws" + strings.TrimPrefix(server.URL, "http") + "/socket.io/?EIO=4&transport=websocket"
	client, _, err := websocket.Dial(ctx, endpoint, &websocket.DialOptions{HTTPHeader: http.Header{
		"Cookie": {"go-fixture-session=go-owner"},
	}})
	if err != nil {
		t.Fatal("could not connect to Engine.IO")
	}
	defer client.CloseNow()
	if _, packet, err := client.Read(ctx); err != nil || !bytes.HasPrefix(packet, []byte("0{")) {
		t.Fatal("Engine.IO open acknowledgement was missing")
	}
	if err := client.Write(ctx, websocket.MessageText, []byte("40")); err != nil {
		t.Fatal("could not request the Socket.IO namespace")
	}
	select {
	case <-entered:
	case <-ctx.Done():
		close(release)
		t.Fatal("connection never reached the application")
	}
	// A connection callback can take longer than a local client needs to send a
	// command. Release it independently so the acknowledgement may wait safely.
	time.AfterFunc(50*time.Millisecond, func() { close(release) })
	if _, packet, err := client.Read(ctx); err != nil || !bytes.HasPrefix(packet, []byte("40")) {
		t.Fatal("Socket.IO namespace acknowledgement was missing")
	}
	if err := client.Write(ctx, websocket.MessageText, []byte(`42["molecule:join",{"room":"go-immediate"}]`)); err != nil {
		t.Fatal("first Socket.IO room command could not be sent")
	}
	if _, packet, err := client.Read(ctx); err != nil || !bytes.HasPrefix(packet, []byte(`42["molecule:joined",`)) {
		t.Fatal("a command sent immediately after namespace acknowledgement was lost")
	}
}

func TestSocketIOPolling(t *testing.T) {
	provider, err := socketio.New(socketio.Config{Authenticate: func(r *http.Request) (string, bool) {
		if r.Context().Err() != nil {
			return "", false
		}
		if cookie, err := r.Cookie("go-fixture-session"); err == nil && cookie.Value == "go-other" {
			return "go-other", true
		}
		return authenticate(r)
	}})
	if err != nil {
		t.Fatal(err)
	}
	provider.OnJoinRequest(func(_ context.Context, req realtime.JoinRequest) (bool, error) {
		return req.Room == "go-poll" && req.Auth["marker"] == "go-join", nil
	})
	started, release := make(chan struct{}), make(chan struct{})
	later := make(chan struct{}, 1)
	provider.OnMessage(func(ctx context.Context, room, _, event string, _ json.RawMessage) {
		if room != "go-poll" {
			return
		}
		switch event {
		case "go-first":
			close(started)
			select {
			case <-release:
			case <-ctx.Done():
			}
		case "go-second":
			later <- struct{}{}
		}
	})
	server := httptest.NewServer(provider)
	t.Cleanup(server.Close)
	t.Cleanup(func() { _ = provider.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	base := server.URL + "/socket.io/?EIO=4&transport=polling"
	request := func(method, address, payload string) string {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, method, address, strings.NewReader(payload))
		r.Header.Set("Cookie", "go-fixture-session=go-owner")
		r.Header.Set("Content-Type", "text/plain; charset=UTF-8")
		response, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal("Engine.IO polling request failed")
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil || response.StatusCode != 200 {
			t.Fatal("Engine.IO polling transport did not acknowledge the request")
		}
		return string(body)
	}
	initial := request(http.MethodGet, base, "")
	var handshake struct {
		SID string `json:"sid"`
	}
	if !strings.HasPrefix(initial, "0") || json.Unmarshal([]byte(initial[1:]), &handshake) != nil || handshake.SID == "" {
		t.Fatal("polling did not return an Engine.IO open packet")
	}
	address := base + "&sid=" + url.QueryEscape(handshake.SID)
	other, err := http.NewRequestWithContext(ctx, http.MethodPost, address, strings.NewReader("40"))
	if err != nil {
		t.Fatal(err)
	}
	other.Header.Set("Cookie", "go-fixture-session=go-other")
	other.Header.Set("Content-Type", "text/plain; charset=UTF-8")
	response, err := server.Client().Do(other)
	if err != nil {
		t.Fatal("second-account polling request failed")
	}
	response.Body.Close()
	if response.StatusCode != http.StatusForbidden {
		t.Fatal("an authenticated second account could reuse the original polling session")
	}
	if ack := request(http.MethodPost, address, `40{"marker":"go-join"}`); ack != "ok" {
		t.Fatal("Engine.IO did not accept the namespace connection")
	}
	if connected := request(http.MethodGet, address, ""); !strings.HasPrefix(connected, "40") {
		t.Fatal("Engine.IO did not return the Socket.IO namespace acknowledgement")
	}
	if ack := request(http.MethodPost, address, `42["molecule:join",{"room":"go-poll"}]`); ack != "ok" {
		t.Fatal("Engine.IO did not acknowledge the client join packet")
	}
	joined := request(http.MethodGet, address, "")
	if !strings.Contains(joined, `42["molecule:joined",{"room":"go-poll"}]`) {
		t.Fatal("Socket.IO did not return the private room join over polling")
	}
	packets := `42["molecule:room-send",{"room":"go-poll","event":"go-first","data":{}}]` + "\x1e" +
		`42["molecule:room-send",{"room":"go-poll","event":"go-second","data":{}}]`
	if ack := request(http.MethodPost, address, packets); ack != "ok" {
		t.Fatal("Engine.IO did not accept the sequence of polling packets")
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("the first room message was not dispatched")
	}
	select {
	case <-later:
		close(release)
		t.Fatal("the second room message overtook the first")
	case <-time.After(60 * time.Millisecond):
		close(release)
	}
	select {
	case <-later:
	case <-ctx.Done():
		t.Fatal("the second room message did not dispatch after the first completed")
	}
}

func authenticate(r *http.Request) (string, bool) {
	cookie, err := r.Cookie("go-fixture-session")
	if err != nil {
		return "", false
	}
	return cookie.Value, cookie.Value == "go-owner" || cookie.Value == "go-outsider"
}

func exercise(t *testing.T, provider liveProvider, path string,
	dial func(*testing.T, context.Context, string, string, <-chan string) connection, missingRoom error) {
	t.Helper()
	const room = "go-private-room"
	server := httptest.NewServer(provider)
	t.Cleanup(server.Close)
	t.Cleanup(func() { _ = provider.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	service := realtime.New(nil)
	if service.HasProvider() {
		t.Fatal("an unconfigured application exposed a realtime provider")
	}
	connections := make(chan string, 4)
	if service.OnConnection(func(id string) { connections <- id }) != nil ||
		service.OnJoinRequest(func(_ context.Context, req realtime.JoinRequest) (bool, error) {
			return req.Room == room && req.Auth["marker"] == "go-join", nil
		}) != nil || service.OnJoinRequest(func(_ context.Context, req realtime.JoinRequest) (bool, error) {
		return strings.Contains(req.Headers.Get("Cookie"), "go-fixture-session=go-owner"), nil
	}) != nil {
		t.Fatal("application could not register handlers before the transport existed")
	}
	type packet struct{ room, user, event, data string }
	inbound := make(chan packet, 4)
	if service.OnMessage(func(_ context.Context, room, id, event string, raw json.RawMessage) {
		inbound <- packet{room, id, event, string(raw)}
	}) != nil || service.SetProvider(provider) != nil || !service.HasProvider() {
		t.Fatal("application did not attach its handlers to the published transport")
	}
	if err := service.Broadcast(ctx, room, "go-before-room", nil); !errors.Is(err, missingRoom) {
		t.Fatal("broadcast to a room that never existed did not follow the transport contract")
	}
	narrowed, ok := provider.(realtime.SubjectPublisher)
	if !ok || narrowed.BroadcastToSubjects(ctx, room, "go-before-room", nil, []string{"go-owner"}) != nil {
		t.Fatal("a missing transport room did not allow an empty scoped publication")
	}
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
	if _, err := service.Presence(room); !errors.Is(err, realtime.ErrUnknownRoom) {
		t.Fatal("presence of an unknown room did not report the missing room")
	}
	if err := service.LeaveRoom(ctx, room, owner.id); !errors.Is(err, realtime.ErrUnknownRoom) {
		t.Fatal("a server-side leave did not report the missing room")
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
	if current, err := service.Presence(room); err != nil || len(current) != 1 || current[0].ClientID != owner.id || current[0].JoinedAt.IsZero() {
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
	if err := service.Broadcast(ctx, room, "go-broadcast", map[string]string{"room": room}); err != nil {
		t.Fatal("server could not broadcast to the private room")
	}
	if received := owner.next(); received.Event != "go-broadcast" {
		t.Fatal("room did not receive the server-originated event")
	}
	if err := service.SendTo(ctx, outsider.id, "go-private-account-event", "go-target"); err != nil {
		t.Fatal("server could not send to the intended connection")
	}
	if received := outsider.next(); received.Event != "go-private-account-event" {
		t.Fatal("broadcast to a private room reached a client outside it")
	}
	owner.send(outbound(realtime.LeaveEvent, map[string]string{"room": room}), 202)
	if left := owner.next(); left.Event != realtime.LeftEvent || len(provider.Presence(room)) != 0 {
		t.Fatal("leaving did not clear the room membership")
	}
	if err := service.Broadcast(ctx, room, "go-after-room", nil); !errors.Is(err, missingRoom) {
		t.Fatal("broadcast after the last client left did not follow the transport contract")
	}
	managed, err := service.CreateRoom(ctx, "go-server-managed", realtime.RoomOptions{MaxClients: 1, Persistent: true})
	if err != nil || service.JoinRoom(ctx, managed.ID, owner.id) != nil || !errors.Is(service.JoinRoom(ctx, managed.ID, outsider.id), realtime.ErrCapacity) {
		t.Fatal("trusted server room did not enforce capacity")
	}
	if err := service.LeaveRoom(ctx, managed.ID, owner.id); err != nil {
		t.Fatal("managed room did not allow the server to release a client")
	}
	if empty, err := service.Presence(managed.ID); err != nil || empty == nil || len(empty) != 0 {
		t.Fatal("a known empty room did not return an empty presence list")
	}
	if rooms, err := service.Rooms(); err != nil || len(rooms) != 1 {
		t.Fatal("persistent managed room disappeared after its last client left")
	}
	if err := service.Broadcast(ctx, managed.ID, "go-empty-managed-room", nil); err != nil {
		t.Fatal("broadcast to an empty persistent managed room failed")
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

func socketIOClient(t *testing.T, ctx context.Context, endpoint, subject string, clients <-chan string) connection {
	t.Helper()
	address := "ws" + strings.TrimPrefix(endpoint, "http") + "&EIO=4&transport=websocket"
	header := http.Header{"Cookie": {"go-fixture-session=" + subject}}
	socket, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatal("could not establish the Engine.IO WebSocket transport")
	}
	read := func() string {
		t.Helper()
		for {
			_, packet, err := socket.Read(ctx)
			if err != nil {
				t.Fatal("Engine.IO packet could not be read")
			}
			if string(packet) != "2" {
				return string(packet)
			}
			if err := socket.Write(ctx, websocket.MessageText, []byte("3")); err != nil {
				t.Fatal("Engine.IO heartbeat could not be answered")
			}
		}
	}
	if hello := read(); !strings.HasPrefix(hello, "0{") {
		t.Fatal("Engine.IO transport did not send its initial open packet")
	}
	if err := socket.Write(ctx, websocket.MessageText, []byte(`40{"marker":"go-join"}`)); err != nil {
		t.Fatal("could not open the Socket.IO namespace")
	}
	ack := read()
	if !strings.HasPrefix(ack, "40") {
		t.Fatal("Socket.IO did not acknowledge the namespace connection")
	}
	var connected struct {
		ID string `json:"sid"`
	}
	if json.Unmarshal([]byte(ack[2:]), &connected) != nil || connected.ID == "" {
		t.Fatal("Socket.IO omitted the namespace connection ID")
	}
	select {
	case id := <-clients:
		if id != connected.ID {
			t.Fatal("Socket.IO transport and provider reported different connection IDs")
		}
	case <-ctx.Done():
		t.Fatal("provider did not record the Socket.IO connection")
	}
	return connection{id: connected.ID, close: func() { _ = socket.CloseNow() }, send: func(frame realtime.Frame, _ int) {
		t.Helper()
		payload, err := json.Marshal([]any{frame.Event, frame.Data})
		if err != nil || socket.Write(ctx, websocket.MessageText, []byte("42"+string(payload))) != nil {
			t.Fatal("client event packet could not be sent")
		}
	}, next: func() realtime.Frame {
		t.Helper()
		packet := read()
		if !strings.HasPrefix(packet, "42") {
			t.Fatal("Socket.IO did not send an event packet")
		}
		var tuple []json.RawMessage
		var event string
		if json.Unmarshal([]byte(packet[2:]), &tuple) != nil || len(tuple) != 2 || json.Unmarshal(tuple[0], &event) != nil {
			t.Fatal("Socket.IO event packet was malformed")
		}
		return realtime.Frame{Event: event, Data: tuple[1]}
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
