package conformance

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/realtime/socketio"
	"github.com/molecule-dev/molecule/go/core/realtime"
)

func TestPublishedMoleculeSocketIOClientLive(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_SOCKETIO_APP_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published Molecule Socket.IO client")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the published Socket.IO client")
	}
	for _, transport := range []string{"websocket", "polling"} {
		t.Run(transport, func(t *testing.T) {
			provider, err := socketio.New(socketio.Config{Path: "/go-socket.io"})
			if err != nil {
				t.Fatal(err)
			}
			server := httptest.NewServer(provider)
			t.Cleanup(server.Close)
			t.Cleanup(func() { _ = provider.Close() })
			provider.OnJoinRequest(func(_ context.Context, request realtime.JoinRequest) (bool, error) {
				return (request.Room == "go-published-room" || request.Room == "go-release-control") &&
					request.Auth["marker"] == "go-room-member", nil
			})
			messages := make(chan string, 1)
			provider.OnMessage(func(ctx context.Context, room, client string, event string, payload json.RawMessage) {
				if room == "go-published-room" && event == "go-client-message" {
					if err := provider.Broadcast(ctx, room, "go-server-reply", payload); err == nil {
						messages <- string(payload)
					}
				}
				if room == "go-release-control" && event == "go-left-control" {
					_ = provider.SendTo(ctx, client, "go-left-ack", len(provider.Presence("go-published-room")) == 0)
				}
			})
			const program = `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, address, transport] = process.argv.slice(1);
const entry = join(dir, 'node_modules', '@molecule','app-realtime-socketio','dist','index.js');
const {createSocketioProvider} = await import(pathToFileURL(entry));
const client = createSocketioProvider({path:'/go-socket.io',transports:[transport]});
const owner = await client.connect(address,{autoReconnect:false,auth:{marker:'go-room-member'}});
const outsider = await client.connect(address,{autoReconnect:false,auth:{marker:'go-outsider'}});
let stage = 'join';
try {
  const bounded = operation => {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Go transport did not respond')), 3500);
    });
    return Promise.race([operation,deadline]).finally(() => clearTimeout(timer));
  };
  const waitFor = async condition => {
    for (let attempt=0; attempt<200; attempt++) {
      if (condition()) return;
      await new Promise(resolve => setTimeout(resolve,10));
    }
    assert.fail('Go transport did not update the published client');
  };
  const room = 'go-published-room';
  const present = new Map();
  owner.onPresenceChange((clients, roomID) => present.set(roomID,clients));
  let incoming;
  let left;
  let leaked = false;
  owner.on('go-server-reply', value => { incoming=value; });
  owner.on('go-left-ack', value => { left=value; });
  outsider.on('go-server-reply', () => { leaked=true; });
  await bounded(owner.joinRoom(room));
  stage = 'denial';
  await assert.rejects(() => bounded(outsider.joinRoom(room)), /not authorized/);
  stage = 'presence';
  await waitFor(() => present.get(room)?.length===1);
  assert.ok(present.get(room)[0].clientId);
  stage = 'delivery';
  owner.sendTo(room,'go-client-message',{message:'go-published-client'});
  await waitFor(() => incoming !== undefined);
  assert.deepEqual(incoming,{message:'go-published-client'});
  assert.equal(leaked,false);
  stage = 'control join';
  const control = 'go-release-control';
  await bounded(owner.joinRoom(control));
  stage = 'leave';
  await owner.leaveRoom(room);
  owner.sendTo(control,'go-left-control',{});
  await waitFor(() => left !== undefined);
  assert.equal(left,true);
  assert.deepEqual(owner.getPresence(room),[]);
  process.stdout.write('go-published-client-passed');
} catch {
  process.stderr.write('go-fixture-stage:' + stage);
  process.exitCode = 1;
} finally {
  owner.disconnect();
  outsider.disconnect();
}
`
			ctx, cancel := context.WithTimeout(t.Context(), 18*time.Second)
			defer cancel()
			node := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference, server.URL, transport)
			node.Env = []string{"PATH=" + os.Getenv("PATH")}
			output, err := node.Output()
			if err != nil || string(output) != "go-published-client-passed" {
				if ctx.Err() != nil && string(output) == "go-published-client-passed" {
					t.Fatal("published Molecule Socket.IO journey completed while its transport remained open")
				}
				var failure *exec.ExitError
				if errors.As(err, &failure) {
					for _, stage := range []string{"join", "denial", "presence", "delivery", "control join", "leave"} {
						if strings.Contains(string(failure.Stderr), "go-fixture-stage:"+stage) {
							t.Fatalf("published Molecule Socket.IO journey failed on %s during %s", transport, stage)
						}
					}
				}
				t.Fatalf("published Molecule Socket.IO journey failed on %s: %v", transport, err)
			}
			select {
			case payload := <-messages:
				if payload != `{"message":"go-published-client"}` || len(provider.Presence("go-published-room")) != 0 {
					t.Fatal("Go did not observe delivery and leave from the published client")
				}
			case <-ctx.Done():
				t.Fatal("Go did not receive the published client's message")
			}
		})
	}
}
