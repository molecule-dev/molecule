package yjs_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"

	ygo "github.com/Deln0r/ygo"
	"github.com/molecule-dev/molecule/go/bonds/realtime/yjs"
	"github.com/molecule-dev/molecule/go/core/realtime"
)

func TestPublishedYjsRoomLifecycle(t *testing.T) {
	engine := os.Getenv("MOLECULE_TEST_YJS_NODE_DIR")
	if engine == "" {
		t.Skip("requires the pinned published Yjs provider")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	const source = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-realtime-yjs';
const p = createProvider();
const connected = [], disconnected = [], inbound = [];
p.onConnection(id=>connected.push(id));
p.onDisconnection((id,reason)=>disconnected.push([id,reason]));
p.onMessage((room,client,event,data)=>inbound.push({room,client,event,data}));
try {
  const notes = await p.createRoom('go-notes',{persistent:true,maxClients:2,metadata:{purpose:'go-review'}});
  const draft = await p.createRoom('go-draft');
  await p.joinRoom(notes.id,'go-zed');
  await p.joinRoom(notes.id,'go-ada');
  await assert.rejects(p.joinRoom(notes.id,'go-outsider'));
  await p.joinRoom(draft.id,'go-ada');
  await p.broadcast(notes.id,'go-broadcast',{text:'go-shared'});
  await p.sendTo('go-ada','go-direct',{text:'go-private'});
  await assert.rejects(p.sendTo('go-outsider','go-direct',{}));
  p.applyInbound({roomId:notes.id,clientId:'go-zed',event:'go-edit',data:{text:'go-proposal'}});
  const frames = p.pending().map(({roomId:room,clientId:client,event,data}) =>
    event === 'yjs:update' ? {room,client,event} : {room,client,event,data});
  await p.leaveRoom(draft.id,'go-ada');
  await p.leaveRoom(notes.id,'go-zed');
  await p.leaveRoom(notes.id,'go-ada');
  const rooms = await p.getRooms();
  assert.equal(rooms.length,1);
  assert.equal(rooms[0].clients.length,0);
  assert.equal(p.getDoc(notes.id).getText('page').toString(),'');
  await p.close();
  assert.deepEqual(await p.getRooms(),[]);
  process.stdout.write(JSON.stringify({connected,disconnected,inbound,frames,rooms}));
} finally {
  await p.close();
}
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", source)
	command.Dir = engine
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	var want map[string]any
	if err != nil || json.Unmarshal(output, &want) != nil {
		t.Fatal("the published Yjs provider did not finish its room lifecycle")
	}
	p, err := yjs.New(yjs.Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.Close() })
	type frame struct {
		Room   string          `json:"room"`
		Client string          `json:"client"`
		Event  string          `json:"event"`
		Data   json.RawMessage `json:"data,omitempty"`
	}
	var connected []string
	var disconnected [][2]string
	var inbound, frames []frame
	p.OnConnection(func(id string) { connected = append(connected, id) })
	p.OnDisconnection(func(id, reason string) { disconnected = append(disconnected, [2]string{id, reason}) })
	p.OnMessage(func(_ context.Context, room, client, event string, data json.RawMessage) {
		inbound = append(inbound, frame{Room: room, Client: client, Event: event, Data: data})
	})
	notes, err := p.CreateRoom(ctx, "go-notes", realtime.RoomOptions{Persistent: true, MaxClients: 2, Metadata: map[string]any{"purpose": "go-review"}})
	if err != nil {
		t.Fatal(err)
	}
	draft, err := p.CreateRoom(ctx, "go-draft", realtime.RoomOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, member := range [][2]string{{notes.ID, "go-zed"}, {notes.ID, "go-ada"}, {draft.ID, "go-ada"}} {
		if err := p.JoinRoom(ctx, member[0], member[1]); err != nil {
			t.Fatal(err)
		}
	}
	if !errors.Is(p.JoinRoom(ctx, notes.ID, "go-outsider"), realtime.ErrCapacity) ||
		!errors.Is(p.SendTo(ctx, "go-outsider", "go-direct", nil), realtime.ErrUnknownClient) {
		t.Fatal("room capacity or direct-send identity checks did not reject an outsider")
	}
	if err := p.Broadcast(ctx, notes.ID, "go-broadcast", map[string]string{"text": "go-shared"}); err != nil {
		t.Fatal(err)
	}
	if err := p.SendTo(ctx, "go-ada", "go-direct", map[string]string{"text": "go-private"}); err != nil {
		t.Fatal(err)
	}
	if err := p.ApplyInbound(ctx, yjs.Message{RoomID: notes.ID, ClientID: "go-zed", Event: "go-edit", Data: map[string]string{"text": "go-proposal"}}); err != nil {
		t.Fatal(err)
	}
	for _, message := range p.Pending() {
		data, _ := message.Data.(json.RawMessage)
		frames = append(frames, frame{Room: message.RoomID, Client: message.ClientID, Event: message.Event, Data: data})
	}
	for _, member := range [][2]string{{draft.ID, "go-ada"}, {notes.ID, "go-zed"}, {notes.ID, "go-ada"}} {
		if err := p.LeaveRoom(ctx, member[0], member[1]); err != nil {
			t.Fatal(err)
		}
	}
	rooms := p.Rooms()
	if len(rooms) != 1 || len(rooms[0].Clients) != 0 || docText(p.GetDoc(notes.ID)) != "" {
		t.Fatal("room retention or application events changed document state")
	}
	if err := p.Close(); err != nil || len(p.Rooms()) != 0 {
		t.Fatal("closing the provider did not release its rooms")
	}
	wire, err := json.Marshal(map[string]any{"rooms": rooms, "connected": connected, "disconnected": disconnected, "inbound": inbound, "frames": frames})
	var got map[string]any
	if err != nil || json.Unmarshal(wire, &got) != nil || !reflect.DeepEqual(got, want) {
		t.Fatal("Go and the published Yjs provider reported different room lifecycle events")
	}
}

func TestYjsNodePeerConvergenceLive(t *testing.T) {
	engine := os.Getenv("MOLECULE_TEST_YJS_NODE_DIR")
	if engine == "" {
		t.Skip("set MOLECULE_TEST_YJS_NODE_DIR to run the pinned Yjs clients")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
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
left.getMap('go-metadata').set('owner', 'go-node-owner');
right.getArray('go-tags').push(['go-node-tag']);
left.getText('go-format').insert(0, 'go-node-format ', {bold:true});
const section = new Y.XmlElement('p');
const sentence = new Y.XmlText();
sentence.insert(0, 'go-node-xml');
section.insert(0, [sentence]);
left.getXmlFragment('go-xml').insert(0, [section]);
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
	if err := p.EditDocument(ctx, room.ID, func(doc *ygo.Doc) error {
		page := ygo.NewText(doc, "page")
		metadata := ygo.NewMap(doc, "go-metadata")
		tags := ygo.NewArray(doc, "go-tags")
		format := ygo.NewText(doc, "go-format")
		markup := ygo.NewXmlFragment(doc, "go-xml")
		tx := doc.WriteTxn()
		defer tx.Commit()
		metadata.Set(tx, "source", "go-server-owner")
		tags.Insert(tx, 1, "go-server-tag")
		paragraph := markup.InsertXmlElement(tx, 1, "p")
		paragraph.SetAttribute(tx, "kind", "go-generated")
		if err := paragraph.InsertXmlText(tx, 0).Insert(tx, 0, "go-server-xml"); err != nil {
			return err
		}
		if err := format.InsertWithAttributes(tx, uint64(len("go-node-format ")), "go-server-format", map[string]any{"italic": true}); err != nil {
			return err
		}
		return page.Insert(tx, 0, "go-server ")
	}); err != nil {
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
	if err := p.SetLocalAwareness(ctx, room.ID, map[string]any{"user": "go-editor"}); err != nil {
		t.Fatal(err)
	}
	local := p.Pending()
	if err := p.SetLocalAwareness(ctx, room.ID, nil); err != nil {
		t.Fatal(err)
	}
	clearedLocal := p.Pending()
	if len(local) != 1 || len(clearedLocal) != 1 || local[0].Event != yjs.AwarenessEvent || clearedLocal[0].Event != yjs.AwarenessEvent {
		t.Fatal("server awareness did not reach the remaining peer")
	}
	server := p.GetDoc(room.ID)
	input, err := json.Marshal(map[string]any{"state": ygo.EncodeStateAsUpdate(server), "added": added, "removed": frames[0].Data.([]byte),
		"serverID": p.GetAwareness(room.ID).ClientID(), "serverAdded": local[0].Data, "serverRemoved": clearedLocal[0].Data})
	if err != nil {
		t.Fatal(err)
	}
	const replay = `
const fs = require('node:fs');
const Y = require('yjs');
const A = require('y-protocols/awareness');
const assert = require('node:assert/strict');
const wire = JSON.parse(fs.readFileSync(0, 'utf8'));
const right = new Y.Doc();
const awareness = new A.Awareness(right);
const bytes = name => Buffer.from(wire[name],'base64');
async function replay() {
  Y.applyUpdate(right, bytes('state'));
  assert.deepEqual(right.getMap('go-metadata').toJSON(), {owner:'go-node-owner',source:'go-server-owner'});
  assert.deepEqual(right.getArray('go-tags').toArray(), ['go-node-tag','go-server-tag']);
  assert.deepEqual(right.getText('go-format').toDelta(), [
    {insert:'go-node-format ',attributes:{bold:true}},
    {insert:'go-server-format',attributes:{italic:true}},
  ]);
  assert.equal(right.getXmlFragment('go-xml').toString(), '<p>go-node-xml</p><p kind="go-generated">go-server-xml</p>');
  A.applyAwarenessUpdate(awareness, bytes('added'),'go-server');
  const present = awareness.getStates().get(1101)?.cursor?.x === 42;
  A.applyAwarenessUpdate(awareness, bytes('removed'),'go-server');
  const gone = !awareness.getStates().has(1101);
  A.applyAwarenessUpdate(awareness, bytes('serverAdded'),'go-server');
  assert.equal(awareness.getStates().get(wire.serverID)?.user, 'go-editor');
  A.applyAwarenessUpdate(awareness, bytes('serverRemoved'),'go-server');
  assert.equal(awareness.getStates().has(wire.serverID), false);
  const text = right.getText('page').toString();
  const {createProvider, YJS_UPDATE_EVENT, YJS_AWARENESS_EVENT} = await import('@molecule/api-realtime-yjs');
  const provider = createProvider();
  try {
    const room = await provider.createRoom('go-published-room', {persistent:true});
    const clientId = 'go-node-alice';
    await provider.joinRoom(room.id, clientId);
    await provider.joinRoom(room.id, 'go-node-bob');
    provider.pending();
    const inbound = (event, data) => provider.applyInbound({roomId:room.id,clientId,event,data});
    inbound(YJS_UPDATE_EVENT, bytes('state'));
    assert.equal(provider.getDoc(room.id).getText('page').toString(), text);
    inbound(YJS_AWARENESS_EVENT, bytes('added'));
    const presentFromProvider = (await provider.getPresence(room.id)).find(peer => peer.clientId === clientId);
    assert.equal(presentFromProvider.metadata.awareness.cursor.x, 42);
    inbound(YJS_AWARENESS_EVENT, bytes('removed'));
    assert.equal(provider.getAwareness(room.id).getStates().has(1101), false);
    const relay = provider.pending();
    assert.equal(relay.length, 3);
    assert.ok(relay.every(message => message.clientId === 'go-node-bob'));
    const document = provider.getDoc(room.id);
    document.getText('page').insert(document.getText('page').length,'go-published ');
    const published = Buffer.from(Y.encodeStateAsUpdate(document)).toString('base64');
    process.stdout.write(JSON.stringify({text,present,gone,published}));
  } finally {
    await provider.close();
  }
}
replay().finally(() => { awareness.destroy(); right.destroy(); }).catch(() => { process.exitCode = 1; });
`
	var result struct {
		Text, Published string
		Present, Gone   bool
	}
	if err := json.Unmarshal(run(replay, input), &result); err != nil || !result.Present || !result.Gone ||
		!strings.Contains(result.Text, "go-server ") || result.Text != docText(server) {
		t.Fatalf("pinned Node peer did not consume native document and awareness frames, %+v %v", result, err)
	}
	if err := p.ApplyInbound(ctx, yjs.Message{RoomID: room.ID, ClientID: "go-node-bob", Event: yjs.UpdateEvent, Data: decode(result.Published)}); err != nil {
		t.Fatal("Go did not apply a document update from the published provider")
	}
	if shared := docText(p.GetDoc(room.ID)); shared != result.Text+"go-published " {
		t.Fatalf("the shared document did not contain the published edit: %q", shared)
	}
}
