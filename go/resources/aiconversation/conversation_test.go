package aiconversation

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type stubAI func(context.Context, ai.Chat, ai.Emit) error

func (stubAI) Name() string { return "stub-ai" }
func (fn stubAI) Chat(ctx context.Context, req ai.Chat, emit ai.Emit) error {
	return fn(ctx, req, emit)
}

type recordAnalytics struct {
	mu     sync.Mutex
	events []analytics.Event
}

func (r *recordAnalytics) Identify(context.Context, analytics.User) error { return nil }
func (r *recordAnalytics) Page(context.Context, analytics.PageView) error { return nil }
func (r *recordAnalytics) Track(_ context.Context, ev analytics.Event) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, ev)
	return nil
}
func (r *recordAnalytics) snapshot() []analytics.Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]analytics.Event, len(r.events))
	copy(out, r.events)
	return out
}

type failingStore struct {
	database.TransactionalDataStore
	failFindOne bool
}

func (f failingStore) FindOne(ctx context.Context, table string, where []database.Condition) (database.Record, error) {
	if f.failFindOne {
		return nil, errors.New("db unavailable")
	}
	return f.TransactionalDataStore.FindOne(ctx, table, where)
}

func openConversationFixture(t *testing.T) (database.Pool, database.TransactionalDataStore, string, string, string) {
	t.Helper()
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "conversation.sqlite"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	for _, ddl := range []string{
		`CREATE TABLE "projects" ("id" UUID PRIMARY KEY NOT NULL, "userId" UUID NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
		`CREATE TABLE "conversations" (
			"id" UUID PRIMARY KEY NOT NULL, "projectId" UUID NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
			"messages" JSONB NOT NULL DEFAULT '[]', "aiContext" JSONB NOT NULL DEFAULT '{}',
			"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
		)`,
	} {
		if _, err := pool.Exec(t.Context(), ddl); err != nil {
			t.Fatalf("create schema: %v", err)
		}
	}
	owner, outsider, project := uuid.New(), uuid.New(), uuid.New()
	if _, err := pool.Exec(t.Context(), `INSERT INTO "projects" ("id","userId") VALUES ($1,$2)`, project, owner); err != nil {
		t.Fatalf("seed project: %v", err)
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	return pool, store, owner, outsider, project
}

func TestDecodeChatAndUpdateInput(t *testing.T) {
	valid, err := DecodeChatInput(json.RawMessage(`{"message":"hello","model":null,"attachments":[{"mediaType":"image/png","data":"Z28=","filename":null}]}`))
	if err != nil || valid.Message != "hello" || valid.Model != "" || len(valid.Attachments) != 1 || valid.Attachments[0].Filename != "" {
		t.Fatalf("valid chat decode failed: %+v %v", valid, err)
	}
	withModel, err := DecodeChatInput(json.RawMessage(`{"message":"hi","model":"m1"}`))
	if err != nil || withModel.Model != "m1" || withModel.Attachments != nil {
		t.Fatalf("model decode failed: %+v %v", withModel, err)
	}
	for _, raw := range []string{
		`null`, `[]`, `{}`, `{"message":""}`, `{"message":7}`, `{"Message":"wrong-case"}`,
		`{"message":"hi","model":123}`, `{"message":"hi","attachments":null}`, `{"message":"hi","attachments":"x"}`,
		`{"message":"hi","attachments":[null]}`, `{"message":"hi","attachments":[{"data":"Z28="}]}`,
		`{"message":"hi","attachments":[{"mediaType":"image/png"}]}`,
		`{"message":"hi","attachments":[{"mediaType":"image/png","data":"Z28=","filename":7}]}`,
	} {
		if _, err := DecodeChatInput(json.RawMessage(raw)); !errors.Is(err, ErrMessage) {
			t.Errorf("DecodeChatInput(%s) error = %v, want ErrMessage", raw, err)
		}
	}

	omitted, err := DecodeUpdateInput(json.RawMessage(`{}`))
	if err != nil || omitted != nil {
		t.Fatalf("omitted aiContext = (%+v, %v), want (nil, nil)", omitted, err)
	}
	emptyRaw, err := DecodeUpdateInput(nil)
	if err != nil || emptyRaw != nil {
		t.Fatalf("empty body = (%+v, %v), want (nil, nil)", emptyRaw, err)
	}
	ctxVal, err := DecodeUpdateInput(json.RawMessage(`{"aiContext":{"system":"Be helpful","model":"m1","toolState":{"k":1}}}`))
	if err != nil || ctxVal == nil || ctxVal.System != "Be helpful" || ctxVal.Model != "m1" || string(ctxVal.ToolState["k"]) != "1" {
		t.Fatalf("valid update decode = (%+v, %v)", ctxVal, err)
	}
	for _, raw := range []string{
		`[]`, `{"aiContext":null}`, `{"aiContext":[]}`, `{"aiContext":"text"}`, `{"aiContext":123}`,
	} {
		if _, err := DecodeUpdateInput(json.RawMessage(raw)); !errors.Is(err, ErrContext) {
			t.Errorf("DecodeUpdateInput(%s) error = %v, want ErrContext", raw, err)
		}
	}
}

func TestConversationAuthorizationAndLifecycle(t *testing.T) {
	if _, err := New(nil, nil, nil, nil, nil); err == nil {
		t.Fatal("New(nil store) should fail")
	}
	pool, store, owner, outsider, project := openConversationFixture(t)
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	tracker := &recordAnalytics{}
	svc, err := New(store, nil, []string{"m1"}, tracker, func() time.Time { return now })
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	// Authorization fail-closed checks
	if err := svc.Authorize(t.Context(), "not-a-uuid", project); !errors.Is(err, ErrForbidden) {
		t.Fatalf("invalid user uuid: %v", err)
	}
	if err := svc.Authorize(t.Context(), outsider, project); !errors.Is(err, ErrForbidden) {
		t.Fatalf("outsider access: %v", err)
	}
	if err := svc.Authorize(t.Context(), owner, uuid.New()); !errors.Is(err, ErrForbidden) {
		t.Fatalf("missing project: %v", err)
	}
	failSvc, _ := New(failingStore{TransactionalDataStore: store, failFindOne: true}, nil, nil, nil, nil)
	if err := failSvc.Authorize(t.Context(), owner, project); !errors.Is(err, ErrForbidden) {
		t.Fatalf("db error on Authorize should fail closed with ErrForbidden, got %v", err)
	}
	if _, err := failSvc.UpdateContext(t.Context(), owner, project, &Context{System: "x"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("db error on UpdateContext should fail closed with ErrForbidden, got %v", err)
	}
	if err := failSvc.Clear(t.Context(), owner, project, ""); !errors.Is(err, ErrForbidden) {
		t.Fatalf("db error on Clear should fail closed with ErrForbidden, got %v", err)
	}

	// Empty project: Read returns ErrNotFound, History returns empty slice, UpdateContext returns ErrNotFound, Clear is no-op
	if _, err := svc.Read(t.Context(), owner, project); !errors.Is(err, ErrNotFound) {
		t.Fatalf("empty Read = %v, want ErrNotFound", err)
	}
	if hist, err := svc.History(t.Context(), owner, project); err != nil || len(hist) != 0 {
		t.Fatalf("empty History = (%+v, %v)", hist, err)
	}
	if _, err := svc.UpdateContext(t.Context(), owner, project, &Context{System: "x"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("empty UpdateContext = %v, want ErrNotFound", err)
	}
	if err := svc.Clear(t.Context(), owner, project, ""); err != nil {
		t.Fatalf("empty Clear = %v", err)
	}

	// Unconfigured provider preserves user turn and emits conversation + error + done
	var events []Event
	err = svc.Chat(t.Context(), owner, project, Input{Message: "hello offline"}, func(e Event) error {
		events = append(events, e)
		return nil
	})
	if err != nil {
		t.Fatalf("offline Chat: %v", err)
	}
	if len(events) != 3 || events[0].Type != "conversation" || events[1].Type != "error" ||
		events[1].ErrorKey != "conversation.error.aiNotConfigured" || events[1].Message != "AI provider not configured" ||
		events[2].Type != "done" {
		t.Fatalf("unexpected offline SSE events: %+v", events)
	}
	conv, err := svc.Read(t.Context(), owner, project)
	if err != nil || conv.ID != events[0].ID || len(conv.Messages) != 1 || conv.Messages[0].Content != "hello offline" {
		t.Fatalf("Read after offline chat: %+v %v", conv, err)
	}

	// UpdateContext: nil preserves existing aiContext, non-nil updates and tracks analytics
	now = now.Add(time.Minute)
	updated, err := svc.UpdateContext(t.Context(), owner, project, &Context{System: "Be concise", Model: "m1"})
	if err != nil || updated.Context.System != "Be concise" || updated.Context.Model != "m1" {
		t.Fatalf("UpdateContext non-nil: %+v %v", updated, err)
	}
	now = now.Add(time.Minute)
	preserved, err := svc.UpdateContext(t.Context(), owner, project, nil)
	if err != nil || preserved.Context.System != "Be concise" || preserved.UpdatedAt == updated.UpdatedAt {
		t.Fatalf("UpdateContext nil: %+v %v", preserved, err)
	}

	// Multiple legacy conversations: Clear without id refuses with ErrIDRequired; non-UUID id is no-op; targeted id deletes only that row
	secondID := uuid.New()
	if _, err := pool.Exec(t.Context(),
		`INSERT INTO "conversations" ("id","projectId","messages","aiContext","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$5)`,
		secondID, project, `[]`, `{}`, now.Add(time.Hour)); err != nil {
		t.Fatalf("seed second conversation: %v", err)
	}
	if err := svc.Clear(t.Context(), owner, project, ""); !errors.Is(err, ErrIDRequired) {
		t.Fatalf("ambiguous Clear = %v, want ErrIDRequired", err)
	}
	if err := svc.Clear(t.Context(), owner, project, "not-a-uuid"); err != nil {
		t.Fatalf("non-uuid Clear = %v, want nil", err)
	}
	if err := svc.Clear(t.Context(), owner, project, secondID); err != nil {
		t.Fatalf("targeted Clear = %v", err)
	}
	if err := svc.Clear(t.Context(), owner, project, ""); err != nil {
		t.Fatalf("single Clear = %v", err)
	}
	if _, err := svc.Read(t.Context(), owner, project); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Read after Clear = %v, want ErrNotFound", err)
	}

	// Verify analytics events emitted
	var names []string
	for _, ev := range tracker.snapshot() {
		names = append(names, ev.Name)
	}
	wantNames := []string{
		"conversation.message_sent",
		"conversation.context_updated",
		"conversation.context_updated",
		"conversation.cleared",
		"conversation.cleared",
	}
	if !reflect.DeepEqual(names, wantNames) {
		t.Fatalf("analytics events = %v, want %v", names, wantNames)
	}
}

func TestConversationChatAttachmentsStreamingAndErrors(t *testing.T) {
	_, store, owner, _, project := openConversationFixture(t)
	var seenReq ai.Chat
	mode := "ok"
	provider := stubAI(func(ctx context.Context, req ai.Chat, emit ai.Emit) error {
		seenReq = req
		switch mode {
		case "ok":
			for _, ev := range []ai.Event{
				{Type: "text", Content: "Hello "},
				{Type: "text", Content: "world"},
				{Type: "tool_use", ID: "tc-1", Name: "lookup", Input: json.RawMessage{}},
				{Type: "usage", Usage: &ai.Usage{InputTokens: 12, OutputTokens: 5}},
				{Type: "done"},
			} {
				if err := emit(ev); err != nil {
					return err
				}
			}
			return nil
		case "provider_error":
			_ = emit(ai.Event{Type: "text", Content: "partial"})
			return emit(ai.Event{Type: "error", Message: "secret upstream trace"})
		case "no_done":
			return emit(ai.Event{Type: "text", Content: "truncated"})
		case "oversized":
			return emit(ai.Event{Type: "text", Content: strings.Repeat("a", (1<<20)+1)})
		default:
			return errors.New("stream failure")
		}
	})
	tracker := &recordAnalytics{}
	svc, err := New(store, provider, []string{"allowed-model"}, tracker, nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	// Input validation
	if err := svc.Chat(t.Context(), owner, project, Input{Message: ""}, func(Event) error { return nil }); !errors.Is(err, ErrMessage) {
		t.Fatalf("empty message = %v", err)
	}
	if err := svc.Chat(t.Context(), owner, project, Input{Message: "a\x00b"}, func(Event) error { return nil }); !errors.Is(err, ErrMessage) {
		t.Fatalf("NUL message = %v", err)
	}
	if err := svc.Chat(t.Context(), owner, project, Input{Message: "hi", Model: "blocked"}, func(Event) error { return nil }); !errors.Is(err, ErrModel) {
		t.Fatalf("unapproved model = %v", err)
	}
	if err := svc.Chat(t.Context(), owner, project, Input{Message: "hi"}, nil); err == nil {
		t.Fatal("nil emit should fail")
	}

	// Attachment validation failures
	badAttachments := [][]Attachment{
		make([]Attachment, 17),
		{{MediaType: "not-a-mime", Data: "Z28="}},
		{{MediaType: "image/png; charset=utf-8", Data: "Z28="}},
		{{MediaType: "image/png", Data: "Z28=", Filename: "bad\nname"}},
		{{MediaType: "image/png", Data: ""}},
		{{MediaType: "image/png", Data: "%%%"}},
	}
	for i, atts := range badAttachments {
		if err := svc.Chat(t.Context(), owner, project, Input{Message: "hi", Attachments: atts}, func(Event) error { return nil }); !errors.Is(err, ErrAttachment) {
			t.Errorf("bad attachment case %d: got %v, want ErrAttachment", i, err)
		}
	}

	// Attachment mapping across image, pdf, audio, video, and unsupported MIME types
	payload := base64.StdEncoding.EncodeToString([]byte("abc"))
	var events []Event
	err = svc.Chat(t.Context(), owner, project, Input{
		Message: "inspect files",
		Model:   "allowed-model",
		Attachments: []Attachment{
			{MediaType: "IMAGE/PNG", Data: payload, Filename: "pic.png"},
			{MediaType: "application/pdf", Data: payload, Filename: "spec.pdf"},
			{MediaType: "audio/mpeg", Data: payload, Filename: "clip.mp3"},
			{MediaType: "video/mp4", Data: payload, Filename: "demo.mp4"},
			{MediaType: "text/csv", Data: payload, Filename: "data.csv"},
			{MediaType: "application/octet-stream", Data: payload},
		},
	}, func(e Event) error {
		events = append(events, e)
		return nil
	})
	if err != nil {
		t.Fatalf("Chat with attachments: %v", err)
	}
	if seenReq.Model != "allowed-model" || len(seenReq.Messages) != 1 || len(seenReq.Messages[0].Blocks) != 7 {
		t.Fatalf("unexpected provider request: %+v", seenReq)
	}
	blocks := seenReq.Messages[0].Blocks
	if blocks[0].Type != "text" || blocks[0].Text != "inspect files" ||
		blocks[1].Type != "image" || blocks[1].MediaType != "image/png" || blocks[1].Filename != "" ||
		blocks[2].Type != "document" || blocks[2].MediaType != "application/pdf" || blocks[2].Filename != "spec.pdf" ||
		blocks[3].Type != "audio" || blocks[3].Filename != "" ||
		blocks[4].Type != "video" || blocks[4].Filename != "" ||
		blocks[5].Type != "text" || blocks[5].Text != "[Unsupported attachment: data.csv]" ||
		blocks[6].Type != "text" || blocks[6].Text != "[Unsupported attachment: application/octet-stream]" {
		t.Fatalf("unexpected attachment blocks: %+v", blocks)
	}
	if len(events) != 5 || events[4].Type != "done" || events[4].Usage == nil || events[4].Usage.InputTokens != 12 || events[4].Usage.OutputTokens != 5 {
		t.Fatalf("unexpected stream events: %+v", events)
	}
	hist, err := svc.History(t.Context(), owner, project)
	if err != nil || len(hist) != 2 || len(hist[0].Attachments) != 6 || hist[0].Attachments[0].Size != 3 ||
		hist[1].Content != "Hello world" || len(hist[1].ToolCalls) != 1 || string(hist[1].ToolCalls[0].Input) != "null" {
		t.Fatalf("persisted history mismatch: %+v %v", hist, err)
	}

	// Provider error event, missing done, and oversized reply all sanitize error and emit error + done
	for _, tc := range []string{"provider_error", "no_done", "oversized"} {
		mode = tc
		var errEvents []Event
		if err := svc.Chat(t.Context(), owner, project, Input{Message: "trigger " + tc}, func(e Event) error {
			errEvents = append(errEvents, e)
			return nil
		}); err != nil {
			t.Fatalf("mode %s returned error: %v", tc, err)
		}
		n := len(errEvents)
		if n < 3 || errEvents[n-2].Type != "error" || errEvents[n-2].ErrorKey != "conversation.error.streamError" ||
			errEvents[n-2].Message != "AI streaming error" || errEvents[n-1].Type != "done" {
			t.Fatalf("mode %s unexpected tail events: %+v", tc, errEvents)
		}
	}

	// Context cancellation stops streaming cleanly
	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	mode = "ok"
	if err := svc.Chat(canceledCtx, owner, project, Input{Message: "canceled"}, func(Event) error { return nil }); err == nil {
		t.Fatal("canceled chat should return error")
	}
}
