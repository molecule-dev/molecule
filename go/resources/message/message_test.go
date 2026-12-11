package message

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/realtimehub"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type broadcastRecord struct {
	room    string
	event   string
	payload any
}

type mockPublisher struct {
	mu      sync.Mutex
	records []broadcastRecord
	err     error
}

func (m *mockPublisher) Broadcast(_ context.Context, room, event string, payload any) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.records = append(m.records, broadcastRecord{room: room, event: event, payload: payload})
	return m.err
}

func (m *mockPublisher) snapshot() []broadcastRecord {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]broadcastRecord, len(m.records))
	copy(out, m.records)
	return out
}

func openMessageFixture(t *testing.T) (database.Pool, database.TransactionalDataStore, string, string, string) {
	t.Helper()
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "message.sqlite"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	for _, stmt := range []string{
		`CREATE TABLE "users" ("id" UUID PRIMARY KEY NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
		`CREATE TABLE "message_threads" (
			"id" UUID PRIMARY KEY NOT NULL, "participantAId" UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
			"participantBId" UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE, "lastMessageAt" TIMESTAMPTZ,
			"unreadCountA" INTEGER NOT NULL DEFAULT 0 CHECK ("unreadCountA" >= 0), "unreadCountB" INTEGER NOT NULL DEFAULT 0 CHECK ("unreadCountB" >= 0),
			"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
			CONSTRAINT "message_threads_canonical_order" CHECK ("participantAId" < "participantBId"),
			CONSTRAINT "message_threads_pair_unique" UNIQUE ("participantAId", "participantBId")
		)`,
		`CREATE TABLE "messages" (
			"id" UUID PRIMARY KEY NOT NULL, "threadId" UUID NOT NULL REFERENCES "message_threads" ("id") ON DELETE CASCADE,
			"senderId" UUID NOT NULL, "body" TEXT NOT NULL, "attachments" JSONB NOT NULL DEFAULT '[]',
			"createdAt" TIMESTAMPTZ NOT NULL, "editedAt" TIMESTAMPTZ, "deletedAt" TIMESTAMPTZ
		)`,
	} {
		if _, err := pool.Exec(t.Context(), stmt); err != nil {
			t.Fatalf("create schema: %v", err)
		}
	}
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	for _, id := range []string{a, b, c} {
		if _, err := pool.Exec(t.Context(), `INSERT INTO "users" ("id") VALUES ($1)`, id); err != nil {
			t.Fatalf("seed user: %v", err)
		}
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	return pool, store, a, b, c
}

func TestMessageValidationCanonicalAndRoom(t *testing.T) {
	if Room("t-1") != "thread:t-1" {
		t.Fatalf("Room = %q, want thread:t-1", Room("t-1"))
	}
	idA := "11111111-1111-1111-1111-111111111111"
	idB := "22222222-2222-2222-2222-222222222222"
	gotA, gotB, err := CanonicalParticipants("urn:uuid:{"+strings.ToUpper(idB)+"}", "uuid:"+strings.ReplaceAll(idA, "-", ""))
	if err != nil || gotA != idA || gotB != idB {
		t.Fatalf("CanonicalParticipants = (%q, %q, %v)", gotA, gotB, err)
	}
	if _, _, err := CanonicalParticipants(idA, strings.ToUpper(idA)); !errors.Is(err, ErrSelf) {
		t.Fatalf("self thread error = %v, want ErrSelf", err)
	}
	if _, _, err := CanonicalParticipants(idA, "not-a-uuid"); !errors.Is(err, ErrInput) {
		t.Fatalf("invalid id error = %v, want ErrInput", err)
	}

	if p, issues := DecodeThreadInput(json.RawMessage(`{"participantId":"` + idB + `"}`)); len(issues) != 0 || p != idB {
		t.Fatalf("DecodeThreadInput valid = (%q, %v)", p, issues)
	}
	if _, issues := DecodeThreadInput(json.RawMessage(`{}`)); len(issues) != 1 {
		t.Fatalf("DecodeThreadInput empty = %v", issues)
	}

	sent, issues := DecodeSendInput(json.RawMessage(`{"body":"hello","attachments":[{"url":"https://example.test/a.png","mime":"image/png"}]}`))
	if len(issues) != 0 || sent.Body != "hello" || len(sent.Attachments) != 1 {
		t.Fatalf("DecodeSendInput valid = (%+v, %v)", sent, issues)
	}
	if _, issues := DecodeSendInput(json.RawMessage(`{"body":"\ufeff","attachments":[{"url":"javascript:x","mime":""}]}`)); len(issues) != 3 {
		t.Fatalf("DecodeSendInput invalid issues = %v, want 3", issues)
	}
	tooMany := make([]Attachment, 21)
	for i := range tooMany {
		tooMany[i] = Attachment{URL: "https://example.test/f.png", MIME: "image/png"}
	}
	rawTooMany, _ := json.Marshal(map[string]any{"body": "ok", "attachments": tooMany})
	if _, issues := DecodeSendInput(rawTooMany); len(issues) != 1 || !strings.Contains(issues[0], "<=20 items") {
		t.Fatalf("DecodeSendInput >20 attachments = %v", issues)
	}

	if body, issues := DecodeEditInput(json.RawMessage(`{"body":"edited"}`)); len(issues) != 0 || body != "edited" {
		t.Fatalf("DecodeEditInput valid = (%q, %v)", body, issues)
	}
	if _, issues := DecodeEditInput(json.RawMessage(`{"body":"   "}`)); len(issues) != 1 {
		t.Fatalf("DecodeEditInput whitespace = %v", issues)
	}
}

func TestMessageServiceLifecycleRealtimeAndRooms(t *testing.T) {
	pool, store, u1, u2, outsider := openMessageFixture(t)
	pub := &mockPublisher{}
	base := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	svc := New(store, pool, pub, func() time.Time { return base })

	// Auth and validation errors
	if _, err := svc.GetOrCreateThread(t.Context(), "bad-actor", u2); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("bad actor = %v, want ErrUnauthorized", err)
	}
	if _, err := svc.GetOrCreateThread(t.Context(), u1, uuid.New()); !errors.Is(err, ErrThread) {
		t.Fatalf("missing recipient = %v, want ErrThread", err)
	}

	// Canonical thread creation under concurrency and uppercase UUIDs
	var wg sync.WaitGroup
	ids := make(chan string, 6)
	for i := range 6 {
		wg.Go(func() {
			a, b := u1, u2
			if i%2 == 1 {
				a, b = strings.ToUpper(u2), strings.ToUpper(u1)
			}
			th, err := svc.GetOrCreateThread(t.Context(), a, b)
			if err != nil {
				t.Errorf("concurrent GetOrCreateThread: %v", err)
				return
			}
			ids <- th.ID
		})
	}
	wg.Wait()
	close(ids)
	var threadID string
	for id := range ids {
		if threadID != "" && threadID != id {
			t.Fatalf("divergent thread IDs: %s vs %s", threadID, id)
		}
		threadID = id
	}

	// Read and participant isolation
	th, err := svc.Read(t.Context(), strings.ToUpper(u1), strings.ToUpper(threadID))
	if err != nil || th.ID != threadID || th.ParticipantA >= th.ParticipantB {
		t.Fatalf("Read thread: %+v %v", th, err)
	}
	if _, err := svc.Read(t.Context(), outsider, threadID); !errors.Is(err, ErrParticipant) {
		t.Fatalf("outsider Read = %v, want ErrParticipant", err)
	}
	if _, err := svc.Read(t.Context(), u1, uuid.New()); !errors.Is(err, ErrThread) {
		t.Fatalf("missing Read = %v, want ErrThread", err)
	}

	// ProtectRooms authorizes only participants on exact canonical room ID
	rt := realtime.New(nil)
	hub, err := realtimehub.New(realtimehub.Config{})
	if err != nil {
		t.Fatalf("realtimehub.New: %v", err)
	}
	t.Cleanup(func() { _ = hub.Close() })
	if err := rt.SetProvider(hub); err != nil {
		t.Fatalf("SetProvider: %v", err)
	}
	if err := svc.ProtectRooms(rt); err != nil {
		t.Fatalf("ProtectRooms: %v", err)
	}
	for _, tc := range []struct {
		subject string
		room    string
		want    string
	}{
		{u1, Room(threadID), realtime.JoinedEvent},
		{outsider, Room(threadID), realtime.DeniedEvent},
		{u1, Room(strings.ToUpper(threadID)), realtime.DeniedEvent},
	} {
		cid, stream, err := hub.Connect(tc.subject, nil, nil)
		if err != nil || hub.ProtocolJoin(t.Context(), cid, tc.room) != nil {
			t.Fatalf("ProtocolJoin(%s, %s): %v", tc.subject, tc.room, err)
		}
		if ev := <-stream; ev.Event != tc.want {
			t.Fatalf("ProtectRooms(%s, %s) = %q, want %q", tc.subject, tc.room, ev.Event, tc.want)
		}
	}

	// Send messages: monotonic timestamps even on frozen clock, unread counter bumps, best-effort broadcast
	pub.err = errors.New("broker temporarily down")
	m1, err := svc.Send(t.Context(), strings.ToUpper(u1), threadID, "first", []Attachment{{URL: "https://example.test/1.png", MIME: "image/png"}})
	if err != nil || m1.SenderID != u1 || len(m1.Attachments) != 1 || m1.EditedAt != nil || m1.DeletedAt != nil {
		t.Fatalf("Send m1: %+v %v", m1, err)
	}
	m2, err := svc.Send(t.Context(), u1, threadID, "second", nil)
	if err != nil || m2.CreatedAt <= m1.CreatedAt || m2.Attachments == nil || len(m2.Attachments) != 0 {
		t.Fatalf("Send m2 monotonic timestamp: m1=%s m2=%s err=%v", m1.CreatedAt, m2.CreatedAt, err)
	}
	if _, err := svc.Send(t.Context(), outsider, threadID, "blocked", nil); !errors.Is(err, ErrParticipant) {
		t.Fatalf("outsider Send = %v, want ErrParticipant", err)
	}
	if _, err := svc.Send(t.Context(), u1, threadID, "   ", nil); !errors.Is(err, ErrInput) {
		t.Fatalf("blank Send = %v, want ErrInput", err)
	}

	// Unread counts for u1 (0) and u2 (2)
	if c, err := svc.Unread(t.Context(), u1); err != nil || c != 0 {
		t.Fatalf("Unread u1 = (%d, %v), want 0", c, err)
	}
	if c, err := svc.Unread(t.Context(), strings.ToUpper(u2)); err != nil || c != 2 {
		t.Fatalf("Unread u2 = (%d, %v), want 2", c, err)
	}

	// ListMessages cursor + limit clamping + CountMessages
	cursor, err := time.Parse(time.RFC3339Nano, m2.CreatedAt)
	if err != nil {
		t.Fatalf("parse m2.CreatedAt: %v", err)
	}
	page, err := svc.ListMessages(t.Context(), u2, threadID, 999, &cursor)
	if err != nil || page.Limit != 500 || len(page.Data) != 1 || page.Data[0].ID != m1.ID {
		t.Fatalf("ListMessages before m2: %+v %v", page, err)
	}
	if cnt, err := svc.CountMessages(t.Context(), u2, threadID); err != nil || cnt != 2 {
		t.Fatalf("CountMessages = (%d, %v), want 2", cnt, err)
	}

	// Edit & soft-delete author-only rules
	if _, err := svc.Edit(t.Context(), u2, m1.ID, "hijack"); !errors.Is(err, ErrMessage) {
		t.Fatalf("non-author Edit = %v, want ErrMessage", err)
	}
	edited, err := svc.Edit(t.Context(), strings.ToUpper(u1), strings.ToUpper(m1.ID), "first-edited")
	if err != nil || edited.Body != "first-edited" || edited.EditedAt == nil {
		t.Fatalf("Edit m1: %+v %v", edited, err)
	}
	if err := svc.Delete(t.Context(), u2, m1.ID); !errors.Is(err, ErrMessage) {
		t.Fatalf("non-author Delete = %v, want ErrMessage", err)
	}
	if err := svc.Delete(t.Context(), u1, m1.ID); err != nil {
		t.Fatalf("Delete m1: %v", err)
	}
	if _, err := svc.Edit(t.Context(), u1, m1.ID, "after-delete"); !errors.Is(err, ErrMessage) {
		t.Fatalf("Edit soft-deleted = %v, want ErrMessage", err)
	}
	if err := svc.Delete(t.Context(), u1, m1.ID); !errors.Is(err, ErrMessage) {
		t.Fatalf("double Delete = %v, want ErrMessage", err)
	}
	allMsgs, err := svc.ListMessages(t.Context(), u2, threadID, 50, nil)
	if err != nil || len(allMsgs.Data) != 2 || allMsgs.Data[1].DeletedAt == nil || allMsgs.Data[1].Body != "" || len(allMsgs.Data[1].Attachments) != 0 {
		t.Fatalf("tombstone list: %+v %v", allMsgs, err)
	}

	// MarkRead resets unread counter and broadcasts message:read
	if err := svc.MarkRead(t.Context(), strings.ToUpper(u2), threadID); err != nil {
		t.Fatalf("MarkRead: %v", err)
	}
	if c, err := svc.Unread(t.Context(), u2); err != nil || c != 0 {
		t.Fatalf("Unread u2 after MarkRead = (%d, %v), want 0", c, err)
	}

	// ListThreads orders active threads ahead of empty threads (NULLS LAST)
	emptyThread, err := svc.GetOrCreateThread(t.Context(), u1, outsider)
	if err != nil {
		t.Fatalf("create empty thread: %v", err)
	}
	tPage, err := svc.ListThreads(t.Context(), u1, 10, 0)
	if err != nil || len(tPage.Data) != 2 || tPage.Data[0].ID != threadID || tPage.Data[1].ID != emptyThread.ID {
		t.Fatalf("ListThreads order: %+v %v", tPage, err)
	}

	// Verify realtime events emitted: 2 message:sent + 1 message:read
	var events []string
	for _, r := range pub.snapshot() {
		if r.room != Room(threadID) {
			t.Errorf("unexpected room %q", r.room)
		}
		events = append(events, r.event)
	}
	if !reflect.DeepEqual(events, []string{SentEvent, SentEvent, ReadEvent}) {
		t.Fatalf("broadcast events = %v", events)
	}
}
