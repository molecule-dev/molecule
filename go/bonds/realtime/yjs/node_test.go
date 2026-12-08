package yjs_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"

	ygo "github.com/Deln0r/ygo"
	"github.com/molecule-dev/molecule/go/bonds/realtime/yjs"
	"github.com/molecule-dev/molecule/go/core/realtime"
)

func TestYjsNodePeerConvergenceLive(t *testing.T) {
	engine := os.Getenv("MOLECULE_TEST_YJS_NODE_DIR")
	if engine == "" {
		t.Skip("set MOLECULE_TEST_YJS_NODE_DIR to run the pinned Yjs clients")
	}
	ctx := t.Context()
	run := func(script string, input []byte) []byte {
		t.Helper()
		command := exec.CommandContext(ctx, "node", "-e", script)
		command.Dir = engine
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C.UTF-8"}
		command.Stdin = bytes.NewReader(input)
		output, err := command.Output()
		if err != nil {
			t.Fatalf("pinned Yjs client process failed, %v", err)
		}
		return output
	}
	const fixture = `
const Y = require('yjs');
const A = require('y-protocols/awareness');
if (require('yjs/package.json').version !== '13.6.33' || require('y-protocols/package.json').version !== '1.0.7') process.exit(3);
const left = new Y.Doc(), right = new Y.Doc();
left.clientID = 1101;
right.clientID = 2202;
left.getText('page').insert(0, 'go-js-α ');
right.getText('page').insert(0, 'go-js-β ');
const awareness = new A.Awareness(left);
awareness.setLocalState({user:'go-node-alice', cursor:{x:42}});
const encode = b => Buffer.from(b).toString('base64');
const leftUpdate = Y.encodeStateAsUpdate(left), rightUpdate = Y.encodeStateAsUpdate(right);
Y.applyUpdate(right, leftUpdate);
process.stdout.write(JSON.stringify({left:encode(leftUpdate),right:encode(rightUpdate),awareness:encode(A.encodeAwarenessUpdate(awareness,[1101])),text:right.getText('page').toString()}));
awareness.destroy(); left.destroy(); right.destroy();
`
	var upstream struct {
		Left, Right, Awareness string
		Text                   string
	}
	if err := json.Unmarshal(run(fixture, nil), &upstream); err != nil {
		t.Fatal(err)
	}
	decode := func(encoded string) []byte {
		t.Helper()
		value, err := base64.StdEncoding.Strict().DecodeString(encoded)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	p, err := yjs.New(yjs.Config{RoomID: func() string { return "go-node-yjs" }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.Close() })
	room, err := p.CreateRoom(ctx, "go-collaboration", realtime.RoomOptions{Persistent: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, peer := range []string{"go-node-alice", "go-node-bob"} {
		if err := p.JoinRoom(ctx, room.ID, peer); err != nil {
			t.Fatal(err)
		}
	}
	p.Pending()
	for _, incoming := range []yjs.Message{
		{RoomID: room.ID, ClientID: "go-node-bob", Event: yjs.UpdateEvent, Data: decode(upstream.Right)},
		{RoomID: room.ID, ClientID: "go-node-alice", Event: yjs.UpdateEvent, Data: decode(upstream.Left)},
		{RoomID: room.ID, ClientID: "go-node-alice", Event: yjs.AwarenessEvent, Data: decode(upstream.Awareness)},
	} {
		if err := p.ApplyInbound(ctx, incoming); err != nil {
			t.Fatal(err)
		}
	}
	if text := docText(p.GetDoc(room.ID)); text != upstream.Text {
		t.Fatalf("Go and Node did not converge on the same binary updates, %q", text)
	}
	if err := p.EditDocument(ctx, room.ID, func(doc *ygo.Doc) error { return insert(doc, "go-server ") }); err != nil {
		t.Fatal(err)
	}
	var added []byte
	for _, frame := range p.Pending() {
		if frame.Event == yjs.AwarenessEvent && frame.ClientID == "go-node-bob" {
			added = frame.Data.([]byte)
		}
	}
	if len(added) == 0 {
		t.Fatal("real Node awareness update was not relayed to its peer")
	}
	if err := p.LeaveRoom(ctx, room.ID, "go-node-alice"); err != nil {
		t.Fatal(err)
	}
	frames := p.Pending()
	if len(frames) != 1 || frames[0].Event != yjs.AwarenessEvent || frames[0].ClientID != "go-node-bob" {
		t.Fatal("provider did not emit an awareness tombstone for the remaining JS peer")
	}
	server := p.GetDoc(room.ID)
	input, err := json.Marshal(map[string][]byte{"state": ygo.EncodeStateAsUpdate(server), "added": added, "removed": frames[0].Data.([]byte)})
	if err != nil {
		t.Fatal(err)
	}
	const replay = `
const fs = require('node:fs');
const Y = require('yjs');
const A = require('y-protocols/awareness');
const wire = JSON.parse(fs.readFileSync(0, 'utf8'));
const right = new Y.Doc();
const awareness = new A.Awareness(right);
Y.applyUpdate(right, Buffer.from(wire.state,'base64'));
A.applyAwarenessUpdate(awareness, Buffer.from(wire.added,'base64'),'go-server');
const present = awareness.getStates().get(1101)?.cursor?.x === 42;
A.applyAwarenessUpdate(awareness, Buffer.from(wire.removed,'base64'),'go-server');
process.stdout.write(JSON.stringify({text:right.getText('page').toString(),present,gone:!awareness.getStates().has(1101)}));
awareness.destroy(); right.destroy();
`
	var result struct {
		Text          string
		Present, Gone bool
	}
	if err := json.Unmarshal(run(replay, input), &result); err != nil || !result.Present || !result.Gone ||
		!strings.Contains(result.Text, "go-server ") || result.Text != docText(server) {
		t.Fatalf("pinned Node peer did not consume native document and awareness frames, %+v %v", result, err)
	}
}
