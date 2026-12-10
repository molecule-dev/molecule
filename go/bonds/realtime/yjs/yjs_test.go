package yjs_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	ygo "github.com/Deln0r/ygo"
	"github.com/molecule-dev/molecule/go/bonds/realtime/yjs"
	"github.com/molecule-dev/molecule/go/core/realtime"
)

func TestNativeYjsRoomConvergenceAndRevocation(t *testing.T) {
	ctx := t.Context()
	p, err := yjs.New(yjs.Config{RoomID: func() string { return "go-yjs-room" }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.Close() })
	room, err := p.CreateRoom(ctx, "go-board", realtime.RoomOptions{Persistent: true, MaxClients: 2})
	if err != nil {
		t.Fatal(err)
	}
	if err := p.JoinRoom(ctx, room.ID, "go-alice"); err != nil {
		t.Fatal(err)
	}
	if err := p.JoinRoom(ctx, room.ID, "go-bob"); err != nil {
		t.Fatal(err)
	}
	if err := p.JoinRoom(ctx, room.ID, "go-bob"); err != nil {
		t.Fatal("idempotent join was rejected at capacity")
	}
	if err := p.JoinRoom(ctx, room.ID, "go-outsider"); !errors.Is(err, realtime.ErrCapacity) {
		t.Fatalf("full room accepted a third member, %v", err)
	}
	if frames := p.Pending(); len(frames) != 2 || frames[0].Event != yjs.UpdateEvent || frames[1].ClientID != "go-bob" {
		t.Fatal("join did not emit independent state snapshots")
	}
	first, second := newUpdate(t, 1101, "go-α"), newUpdate(t, 2202, "go-β")
	if err := p.ApplyInbound(ctx, yjs.Message{RoomID: room.ID, ClientID: "go-outsider", Event: yjs.UpdateEvent, Data: first}); !errors.Is(err, realtime.ErrDenied) {
		t.Fatalf("unjoined client injected a document update, %v", err)
	}
	if err := p.ApplyInbound(ctx, yjs.Message{RoomID: room.ID, ClientID: "go-alice", Event: yjs.UpdateEvent, Data: append(first, 0)}); !errors.Is(err, realtime.ErrInvalid) {
		t.Fatalf("malformed update accepted, %v", err)
	}
	if err := p.ApplyInbound(ctx, yjs.Message{RoomID: room.ID, ClientID: "go-bob", Event: yjs.UpdateEvent, Data: second}); err != nil {
		t.Fatal(err)
	}
	if err := p.ApplyInbound(ctx, yjs.Message{RoomID: room.ID, ClientID: "go-alice", Event: yjs.UpdateEvent, Data: first}); err != nil {
		t.Fatal(err)
	}
	if text := docText(p.GetDoc(room.ID)); !strings.Contains(text, "go-α") || !strings.Contains(text, "go-β") {
		t.Fatalf("native relay lost an independent edit, %q", text)
	}
	frames := p.Pending()
	if len(frames) != 2 || frames[0].ClientID != "go-alice" || frames[1].ClientID != "go-bob" {
		t.Fatal("updates were not relayed exclusively to their peers")
	}
	if err := p.EditDocument(ctx, room.ID, func(doc *ygo.Doc) error { return insert(doc, "go-server ") }); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(docText(p.GetDoc(room.ID)), "go-server ") {
		t.Fatal("server-side doc edit did not merge into room state")
	}
	clone := p.GetDoc(room.ID)
	if err := insert(clone, "go-uncommitted"); err != nil || strings.Contains(docText(p.GetDoc(room.ID)), "go-uncommitted") {
		t.Fatal("reading a snapshot unexpectedly mutated live room state")
	}
	p.Pending()
	alice := ygo.NewAwareness(6001)
	if err := alice.SetLocalStateJSON(map[string]string{"name": "go-alice"}); err != nil {
		t.Fatal(err)
	}
	bytes := alice.EncodeLive()
	if err := p.ApplyInbound(ctx, yjs.Message{RoomID: room.ID, ClientID: "go-alice", Event: yjs.AwarenessEvent, Data: bytes}); err != nil {
		t.Fatal(err)
	}
	if err := p.ApplyInbound(ctx, yjs.Message{RoomID: room.ID, ClientID: "go-bob", Event: yjs.AwarenessEvent, Data: bytes}); !errors.Is(err, realtime.ErrDenied) {
		t.Fatalf("one member could take another member's awareness ID, %v", err)
	}
	peer := ygo.NewAwareness(6002)
	for _, update := range p.Pending() {
		if update.ClientID != "go-bob" || update.Event != yjs.AwarenessEvent {
			t.Fatal("awareness frame was sent outside its intended peer")
		}
		if _, err := peer.Apply(update.Data.([]byte), "server"); err != nil {
			t.Fatal(err)
		}
	}
	if peer.States()[6001] == nil {
		t.Fatal("peer missed actual awareness announcement")
	}
	if err := p.LeaveRoom(ctx, room.ID, "go-alice"); err != nil {
		t.Fatal(err)
	}
	for _, update := range p.Pending() {
		if _, err := peer.Apply(update.Data.([]byte), "server"); err != nil {
			t.Fatal(err)
		}
	}
	if peer.States()[6001] != nil || p.GetAwareness(room.ID).States()[6001] != nil {
		t.Fatal("leaving client remained visible to the native peer or server")
	}
}

func TestServerAwarenessSynchronizesWithExistingAndLatePeers(t *testing.T) {
	ctx := t.Context()
	provider, err := yjs.New(yjs.Config{MaxPending: 2})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	room, err := provider.CreateRoom(ctx, "go-server-presence", realtime.RoomOptions{Persistent: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := provider.JoinRoom(ctx, room.ID, "go-first-peer"); err != nil {
		t.Fatal(err)
	}
	provider.Pending()
	if err := provider.SetLocalAwareness(ctx, room.ID, map[string]any{"role": "go-guide"}); err != nil {
		t.Fatal(err)
	}
	if err := provider.JoinRoom(ctx, room.ID, "go-late-peer"); !errors.Is(err, realtime.ErrBackpressure) {
		t.Fatal("the late join did not reserve space for both initial frames")
	}
	current := provider.Pending()
	if len(current) != 1 || current[0].ClientID != "go-first-peer" || current[0].Event != yjs.AwarenessEvent {
		t.Fatal("the existing peer missed the server awareness update")
	}
	if err := provider.JoinRoom(ctx, room.ID, "go-late-peer"); err != nil {
		t.Fatal(err)
	}
	if err := provider.SetLocalAwareness(ctx, room.ID, nil); !errors.Is(err, realtime.ErrBackpressure) {
		t.Fatal("clearing server awareness failed to reserve outbound capacity")
	}
	late := provider.Pending()
	if len(late) != 2 || late[0].Event != yjs.UpdateEvent || late[1].ClientID != "go-late-peer" || late[1].Event != yjs.AwarenessEvent {
		t.Fatal("the new peer did not receive a server awareness snapshot")
	}
	server := provider.GetAwareness(room.ID)
	id := server.ClientID()
	peer := ygo.NewAwareness(6002)
	for _, update := range []yjs.Message{current[0], late[1]} {
		if _, err := peer.Apply(update.Data.([]byte), "server"); err != nil || !strings.Contains(string(peer.States()[id]), "go-guide") {
			t.Fatal("the peer could not decode the server-owned presence")
		}
	}
	if state, _ := server.LocalState(); !strings.Contains(string(state), "go-guide") {
		t.Fatal("backpressure altered live server awareness")
	}
	if err := provider.SetLocalAwareness(ctx, room.ID, nil); err != nil {
		t.Fatal(err)
	}
	cleared := provider.Pending()
	if len(cleared) != 2 {
		t.Fatal("the provider did not fan out the server awareness removal")
	}
	if _, err := peer.Apply(cleared[1].Data.([]byte), "server"); err != nil || peer.States()[id] != nil || provider.GetAwareness(room.ID).States()[id] != nil {
		t.Fatal("cleared server awareness remained present on the server or peer")
	}
}

func insert(doc *ygo.Doc, value string) error {
	text := ygo.NewText(doc, "page")
	txn := doc.WriteTxn()
	defer txn.Commit()
	return text.Insert(txn, 0, value)
}

func newUpdate(t *testing.T, id uint64, value string) []byte {
	t.Helper()
	doc := ygo.NewDocWithOptions(ygo.Options{ClientID: id})
	if err := insert(doc, value); err != nil {
		t.Fatal(err)
	}
	return ygo.EncodeStateAsUpdate(doc)
}

func docText(doc *ygo.Doc) string {
	text := ygo.NewText(doc, "page")
	read := doc.ReadTxn()
	defer read.Close()
	return text.String()
}

func TestYjsTransportCallbacksAndQueueOwnership(t *testing.T) {
	ctx := t.Context()
	p, err := yjs.New(yjs.Config{MaxPending: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	var connected, disconnected int
	var message json.RawMessage
	p.OnConnection(func(string) { connected++ })
	p.OnDisconnection(func(string, string) { disconnected++ })
	p.OnMessage(func(_ context.Context, _, _, _ string, payload json.RawMessage) { message = payload })
	room, err := p.CreateRoom(ctx, "go-queue", realtime.RoomOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := p.JoinRoom(ctx, room.ID, "go-peer-one"); err != nil {
		t.Fatal(err)
	}
	if err := p.JoinRoom(ctx, room.ID, "go-peer-two"); !errors.Is(err, realtime.ErrBackpressure) || connected != 1 {
		t.Fatalf("room was modified without room for its snapshot, %v", err)
	}
	p.Pending()
	if err := p.ApplyInbound(ctx, yjs.Message{RoomID: room.ID, ClientID: "go-peer-one", Event: "go-note", Data: map[string]int{"index": 3}}); err != nil || string(message) != `{"index":3}` {
		t.Fatalf("app event delivery differs from provider contract, %v", err)
	}
	if err := p.Close(); err != nil || disconnected != 1 || len(p.Rooms()) != 0 {
		t.Fatalf("provider close did not release its members, %v", err)
	}
}
