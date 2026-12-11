package conformance

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/realtime/ws"
	"github.com/molecule-dev/molecule/go/core/realtime"
)

func TestWebSocketWireMatchesPublishedTypeScript(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_WS_NODE_DIR")
	if fixture == "" {
		t.Skip("set MOLECULE_TEST_WS_NODE_DIR to the pinned npm fixture")
	}
	provider, err := ws.New(ws.Config{AllowedOrigins: []string{"https://go-fixture.test"}})
	if err != nil {
		t.Fatal(err)
	}
	provider.OnJoinRequest(func(_ context.Context, req realtime.JoinRequest) (bool, error) {
		return req.Room == "go-shared-room" && req.Auth["token"] == "go-room-access" && req.Headers.Get("X-Go-Room") == "go-fixture", nil
	})
	provider.OnMessage(func(ctx context.Context, room, client, event string, data json.RawMessage) {
		payload := map[string]any{"room": room, "event": event}
		if len(data) > 0 {
			payload["data"] = data
		}
		if err := provider.SendTo(ctx, client, "go-echo", payload); err != nil {
			t.Error("could not send the room's application echo")
		}
	})
	server := httptest.NewServer(provider)
	defer server.Close()
	defer provider.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedWSProbe, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws")
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("published WebSocket fixture: %v\n%s", err, output)
	}
	if string(output) != "published and native WebSocket journeys passed" {
		t.Fatal("published WebSocket fixture did not finish both live journeys")
	}
}

func TestWebSocketRejectsAmbiguousOrigins(t *testing.T) {
	provider, err := ws.New(ws.Config{AllowedOrigins: []string{"https://go-fixture.test"}})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	for _, origins := range [][]string{{"https://go-fixture.test", "https://go-outsider.test"}, {"https://go-outsider.test"}} {
		request := httptest.NewRequest(http.MethodGet, "/ws", nil)
		request.Header["Origin"] = origins
		response := httptest.NewRecorder()
		provider.ServeHTTP(response, request)
		if response.Code != http.StatusForbidden {
			t.Fatal("a denied or ambiguous WebSocket origin reached the upgrade")
		}
	}
}

const publishedWSProbe = `
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { on, once } from 'node:events'
import WebSocket from 'ws'
import { createProvider } from '@molecule/api-realtime-ws'
const [nativeURL] = process.argv.slice(1)
const http = createServer()
const reference = createProvider({ deferAttach: true, serverOptions: { path: '/ws' } })
const room = 'go-shared-room'
await assert.rejects(reference.getPresence(room), /does not exist/)
await assert.rejects(reference.leaveRoom(room, 'go-unknown-client'), /does not exist/)
reference.onJoinRequest(({ room: name, auth, headers }) =>
  name === room && auth.token === 'go-room-access' && headers['x-go-room'] === 'go-fixture')
reference.onMessage((room, client, event, data) => reference.sendTo(client, 'go-echo', { room, event, data }))
reference.attachHttpServer(http)
await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve))

async function journey(endpoint) {
  const clients = []
  async function connect() {
    const socket = new WebSocket(endpoint + '?token=go-obsolete&token=go-room-access', {
      origin: 'https://go-fixture.test',
      headers: { 'x-go-room': 'go-fixture' },
    })
    clients.push(socket)
    // Register the frame listener before open so queued events are never lost.
    const messages = on(socket, 'message')
    await once(socket, 'open')
    return {
      socket,
      send(event, data) { socket.send(JSON.stringify({ event, data })) },
      async read(event) {
        const frame = await messages.next()
        assert.equal(frame.done, false)
        const { event: kind, data } = JSON.parse(frame.value[0])
        assert.equal(kind, event)
        return data
      },
    }
  }
  try {
    const first = await connect()
    const second = await connect()
    first.send('molecule:join', { room: 'go-forbidden-room' })
    const denied = await first.read('molecule:join-denied')
    assert.equal(denied.room, 'go-forbidden-room')
    assert.ok(denied.reason)
    first.send('molecule:join', { room: 3 })
    assert.deepEqual(await first.read('molecule:join-denied'), { room: '', reason: 'invalid payload' })
    first.send('molecule:join', { room })
    assert.deepEqual(await first.read('molecule:joined'), { room })
    const onlyFirst = await first.read('molecule:presence')
    assert.equal(onlyFirst.room, room)
    assert.equal(onlyFirst.presence.length, 1)
    second.send('molecule:join', { room })
    assert.deepEqual(await second.read('molecule:joined'), { room })
    const together = await first.read('molecule:presence')
    assert.equal(together.presence.length, 2)
    assert.equal(new Set(together.presence.map((member) => member.clientId)).size, 2)
    assert.deepEqual(await second.read('molecule:presence'), together)
    first.send('molecule:join', { room })
    assert.deepEqual(await first.read('molecule:joined'), { room })
    for (const malformed of ['{', 'null', '[]', '{"event":null}', '{"event":""}', '{"room":123}']) {
      first.socket.send(malformed)
    }
    first.send('molecule:room-send', { room: 'go-forbidden-room', event: 'go-intrusion', data: true })
    first.socket.send('{"room":null,"data":{"go":"default"}}')
    assert.deepEqual(await first.read('go-echo'), { room, event: 'message', data: { go: 'default' } })
    first.send('molecule:room-send', { room, event: 'go-room-message', data: { utf8: 'go–hello' } })
    assert.deepEqual(await first.read('go-echo'), { room, event: 'go-room-message', data: { utf8: 'go–hello' } })
    const closed = once(second.socket, 'close')
    second.socket.close(1000)
    await closed
    assert.deepEqual(await first.read('molecule:presence'), onlyFirst)
    first.send('molecule:leave', { room })
    assert.deepEqual(await first.read('molecule:left'), { room })
    first.send('molecule:leave', { room })
    assert.deepEqual(await first.read('molecule:left'), { room })
  } finally {
    for (const socket of clients) socket.terminate()
  }
}
try {
  await journey(nativeURL)
  await journey('ws://127.0.0.1:' + http.address().port + '/ws')
  process.stdout.write('published and native WebSocket journeys passed')
} finally {
  await reference.close()
  await new Promise((resolve) => http.close(resolve))
}
`
