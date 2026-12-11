package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/message"
)

func TestSQLiteDirectMessagesHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-direct-messages.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite direct messages fixture")
	}
	directMessagesHTTP(t, pool)
}

func TestPostgreSQLDirectMessagesHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL direct messages fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	directMessagesHTTP(t, pool)
}

type messageBroadcast func(context.Context, string, string, any) error

func (fn messageBroadcast) Broadcast(ctx context.Context, room, event string, payload any) error {
	return fn(ctx, room, event, payload)
}

func directMessagesHTTP(t *testing.T, pool database.Pool) {
	const api = "/api/message-threads"
	const direct = api + "/messages/"
	var mu sync.Mutex
	var sent, read int
	var deliveredRoom string
	clock := func() time.Time { return time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC) }
	publisher := messageBroadcast(func(ctx context.Context, room, event string, payload any) error {
		mu.Lock()
		defer mu.Unlock()
		if ctx.Err() != nil || room != deliveredRoom {
			t.Error("an event was not scoped to the authorized conversation")
		}
		switch body := payload.(type) {
		case message.Message:
			if event != message.SentEvent || !isID(body.ID) || body.Body == "" {
				t.Error("the realtime event lacked its persisted message")
			}
			sent++
		case message.ReadNotice:
			if event != message.ReadEvent || body.ReadAt == "" || !isID(body.ReaderID) {
				t.Error("the read receipt lacked its authenticated participant")
			}
			read++
		default:
			t.Error("unexpected realtime event payload")
		}
		return errors.New("test event transport unavailable")
	})
	f := newResourceFixture(t, Config{Database: pool, Realtime: publisher, Clock: clock, Resources: []Resource{ResourceUser, ResourceMessage}})
	firstToken, first := f.signup("go-direct-first")
	secondToken, second := f.signup("go-direct-second")
	outsider, foreign := f.signup("go-direct-outsider")
	withUser := func(id string) string { return fmt.Sprintf(`{"participantId":%q}`, id) }
	errorIs := func(status int, method, target, token, payload, key, diagnostic string) {
		t.Helper()
		var response struct {
			Error    string `json:"error"`
			ErrorKey string `json:"errorKey"`
		}
		if json.Unmarshal(f.call(status, method, target, token, payload).Body.Bytes(), &response) != nil || response.ErrorKey != key || response.Error != diagnostic {
			t.Fatalf("%s returned diagnostic %q with key %q, want %q with key %q", method, response.Error, response.ErrorKey, diagnostic, key)
		}
	}
	const validationKey = "message.error.validationFailed"
	f.call(401, "GET", api, "", "")
	f.call(400, "POST", api, firstToken, withUser(strings.ToUpper(first)))
	errorIs(400, "POST", api, firstToken, withUser("go-invalid"), validationKey, "Participant ID is invalid")
	errorIs(400, "POST", api, firstToken, `{"participantId":[]}`, validationKey,
		"participantId: Invalid input: expected string, received array, participantId: Too small: expected array to have >=1 items")
	errorIs(500, "POST", api, firstToken, withUser(uuid.New()), "message.error.threadCreateFailed", "Failed to create thread")
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	svc := message.New(store, pool, publisher, clock)
	var wg sync.WaitGroup
	const workers = 12
	ids := make(chan string, workers)
	for n := range workers {
		wg.Go(func() {
			actors := []string{first, second}
			conversation, err := svc.GetOrCreateThread(t.Context(), actors[n%2], actors[(n+1)%2])
			if err != nil || !isID(conversation.ID) {
				t.Error("canonical participant locks could not create the conversation")
				return
			}
			ids <- conversation.ID
		})
	}
	wg.Wait()
	close(ids)
	var threadID string
	for id := range ids {
		if threadID != "" && threadID != id {
			t.Fatal("the two participants did not share the same canonical conversation")
		}
		threadID = id
	}
	if threadID == "" {
		t.Fatal("no conversation was persisted")
	}
	mu.Lock()
	deliveredRoom = message.Room(threadID)
	mu.Unlock()
	path := api + "/" + threadID
	var thread message.Thread
	if json.Unmarshal(f.call(201, "POST", api, secondToken, withUser("urn:uuid:{"+strings.ToUpper(first)+"}")).Body.Bytes(), &thread) != nil || thread.ID != threadID ||
		thread.ParticipantA >= thread.ParticipantB || thread.UnreadA != 0 || thread.UnreadB != 0 {
		t.Fatal("HTTP conversation did not reuse the ordered participant pair")
	}
	f.call(403, "GET", path, outsider, "")
	f.call(403, "GET", path+"/messages", outsider, "")
	f.call(403, "GET", path+"/messages?before=go-invalid", outsider, "")
	f.call(403, "POST", path+"/read", outsider, "")
	f.call(403, "POST", path+"/messages", outsider, `{"body":"Go unauthorized"}`)
	f.call(400, "POST", path+"/messages", firstToken, `{"body":"Go unsafe attachment","attachments":[{"url":"javascript:bad","mime":"text/html"}]}`)
	errorIs(400, "GET", path+"/messages?before=go-invalid", firstToken, "", validationKey, "Invalid message timestamp")
	errorIs(400, "POST", path+"/messages", firstToken, `{"body":"","attachments":[{"url":"bad","mime":""},null]}`, validationKey,
		"body: Too small: expected string to have >=1 characters, attachments.0.url: Invalid URL, attachments.0.mime: Too small: expected string to have >=1 characters, attachments.1: Invalid input: expected object, received null")
	errorIs(400, "POST", path+"/messages", firstToken, `{"body":"\ufeff","attachments":null}`, validationKey,
		"body: Message body must be non-empty, attachments: Invalid input: expected array, received null")
	var firstMessage message.Message
	alias := api + "/" + strings.ToUpper(strings.ReplaceAll(threadID, "-", ""))
	response := f.call(201, "POST", alias+"/messages", firstToken,
		`{"body":"Go saved message","senderId":"go-forged","attachments":[{"url":"https://example.test/go-upload","mime":"image/png"}]}`)
	if json.Unmarshal(response.Body.Bytes(), &firstMessage) != nil || firstMessage.SenderID != first || firstMessage.ThreadID != threadID ||
		len(firstMessage.Attachments) != 1 || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("saved message lacked the trusted author, attachments, or privacy policy")
	}
	f.call(404, "PATCH", direct+firstMessage.ID, secondToken, `{"body":"Go unauthorized edit"}`)
	f.call(404, "DELETE", direct+firstMessage.ID, secondToken, "")
	f.call(200, "PATCH", direct+strings.ToUpper(firstMessage.ID), firstToken, `{"body":`+fmt.Sprintf("%q", strings.Repeat("😀", 5001))+`}`)
	f.call(200, "PATCH", direct+firstMessage.ID, firstToken, `{"body":"Go edited"}`)
	for i := range workers {
		wg.Go(func() {
			if _, err := svc.Send(t.Context(), first, threadID, fmt.Sprintf("Go parallel message %d", i), nil); err != nil {
				t.Error("parallel send did not preserve the counter and conversation state")
			}
		})
	}
	wg.Wait()
	unread := func(token string, expected int) {
		t.Helper()
		var state struct {
			Count int `json:"unreadCount"`
		}
		if json.Unmarshal(f.call(200, "GET", api+"/unread-count", token, "").Body.Bytes(), &state) != nil || state.Count != expected {
			t.Fatal("unread count drifted from the authenticated participant's messages")
		}
	}
	unread(firstToken, 0)
	unread(secondToken, workers+1)
	unread(outsider, 0)
	var page message.MessagePage
	if json.Unmarshal(f.call(200, "GET", path+"/messages?limit=200", secondToken, "").Body.Bytes(), &page) != nil ||
		page.Limit != 200 || len(page.Data) != workers+1 || page.Data[workers].ID != firstMessage.ID || page.Data[workers].Body != "Go edited" {
		t.Fatal("message pagination or real-time delivery failure lost a persisted message")
	}
	boundary := page.Data[2].CreatedAt
	if json.Unmarshal(f.call(200, "GET", alias+"/messages?limit=1go&before="+url.QueryEscape(boundary), secondToken, "").Body.Bytes(), &page) != nil ||
		page.Limit != 1 || len(page.Data) != 1 || page.Data[0].CreatedAt >= boundary {
		t.Fatal("timestamp cursor did not select only older messages")
	}
	if json.Unmarshal(f.call(200, "GET", path+"/messages?limit=-5&before=2026-12-08", secondToken, "").Body.Bytes(), &page) != nil || page.Limit != 1 || len(page.Data) != 1 {
		t.Fatal("a date-only cursor or negative limit did not follow TypeScript pagination")
	}
	if json.Unmarshal(f.call(200, "GET", path+"/messages?limit=1&before=2026-12-08T00:00Z", secondToken, "").Body.Bytes(), &page) != nil ||
		page.Limit != 1 || len(page.Data) != 1 {
		t.Fatal("an ISO cursor with minute precision did not select the same page")
	}
	errorIs(400, "GET", path+"/messages?before=2026-12-08T00:00:00,1Z", secondToken, "", validationKey, "Invalid message timestamp")
	f.call(204, "POST", alias+"/read", secondToken, "")
	unread(secondToken, 0)
	f.call(204, "DELETE", direct+firstMessage.ID, firstToken, "")
	f.call(404, "PATCH", direct+firstMessage.ID, firstToken, `{"body":"Go resurrect"}`)
	f.call(404, "DELETE", direct+firstMessage.ID, firstToken, "")
	if json.Unmarshal(f.call(200, "GET", path+"/messages", secondToken, "").Body.Bytes(), &page) != nil || len(page.Data) != workers+1 {
		t.Fatal("message list lost the documented soft-deleted placeholder")
	}
	deleted := page.Data[len(page.Data)-1]
	if deleted.ID != firstMessage.ID || deleted.DeletedAt == nil || deleted.Body != "" || deleted.Attachments == nil || len(deleted.Attachments) != 0 {
		t.Fatal("soft deletion retained message content or attachments")
	}
	if count, err := svc.CountMessages(t.Context(), second, strings.ToUpper(threadID)); err != nil || count != workers+1 {
		t.Fatal("participant message count omitted a tombstone")
	}
	if _, err := svc.CountMessages(t.Context(), foreign, threadID); !errors.Is(err, message.ErrParticipant) {
		t.Fatal("an outsider could count messages")
	}
	// An empty conversation must follow the busy one on both SQL backends.
	other, err := svc.GetOrCreateThread(t.Context(), first, foreign)
	if err != nil {
		t.Fatal("could not initialize a separate conversation")
	}
	var threads message.ThreadPage
	if json.Unmarshal(f.call(200, "GET", api+"?limit=1", firstToken, "").Body.Bytes(), &threads) != nil ||
		len(threads.Data) != 1 || threads.Data[0].ID != threadID || threads.Data[0].LastMessageAt == nil {
		t.Fatal("active conversation was displaced by an empty one")
	}
	if json.Unmarshal(f.call(200, "GET", api+"?offset=99999999999999999999", firstToken, "").Body.Bytes(), &threads) != nil ||
		threads.Offset != 2_147_483_647 || threads.Limit != 50 || threads.Data == nil || len(threads.Data) != 0 {
		t.Fatal("a high offset did not return an empty page with the public bounds")
	}
	mu.Lock()
	if sent != workers+1 || read != 1 {
		t.Error("event transport was not invoked exactly once for each committed send and read")
	}
	mu.Unlock()
	seedDirectMessagePages(t, pool, first, other.ID)
	assertDirectMessagePages(t, f, firstToken, other.ID)
}

// seedDirectMessagePages fills both lists past the service's 200-row limit.
func seedDirectMessagePages(t *testing.T, pool database.Pool, actor, threadID string) {
	t.Helper()
	ctx := t.Context()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal("could not begin a transaction for direct message pagination")
	}
	defer tx.Close()
	base := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	for i := range 202 {
		at := base.Add(time.Duration(i) * time.Second)
		peer := uuid.New()
		if _, err := tx.Exec(ctx, `INSERT INTO "users" ("id", "createdAt", "updatedAt") VALUES ($1, $2, $2)`, peer, at); err != nil {
			t.Fatal("could not seed a direct message pagination participant")
		}
		if _, err := tx.Exec(ctx, `INSERT INTO "message_threads" ("id", "participantAId", "participantBId", "createdAt", "updatedAt")
			VALUES ($1, $2, $3, $4, $4)`, uuid.New(), min(actor, peer), max(actor, peer), at); err != nil {
			t.Fatal("could not seed a direct message pagination thread")
		}
		attachments := `[]`
		if i == 201 {
			attachments = `{"oldFormat":true}`
		}
		if _, err := tx.Exec(ctx, `INSERT INTO "messages" ("id", "threadId", "senderId", "body", "attachments", "createdAt")
			VALUES ($1, $2, $3, $4, $5, $6)`, uuid.New(), threadID, actor, fmt.Sprintf("go-page-%d", i), attachments, at); err != nil {
			t.Fatal("could not seed a direct message pagination message")
		}
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal("could not commit the direct message pagination fixture")
	}
}

func assertDirectMessagePages(t *testing.T, f resourceFixture, token, threadID string) (message.ThreadPage, message.MessagePage) {
	t.Helper()
	var threads message.ThreadPage
	if json.Unmarshal(f.call(200, "GET", "/api/message-threads?limit=500&offset=1", token, "").Body.Bytes(), &threads) != nil ||
		len(threads.Data) != 200 || threads.Limit != 500 || threads.Offset != 1 {
		t.Fatal("thread list did not preserve the public bounds with at most 200 rows")
	}
	var messages message.MessagePage
	if json.Unmarshal(f.call(200, "GET", "/api/message-threads/"+threadID+"/messages?limit=500", token, "").Body.Bytes(), &messages) != nil ||
		len(messages.Data) != 200 || messages.Limit != 500 || messages.Data[0].Body != "go-page-201" ||
		messages.Data[0].Attachments == nil || len(messages.Data[0].Attachments) != 0 || messages.Data[199].Body != "go-page-2" {
		t.Fatal("message list did not recover legacy attachments and return the latest 200 rows")
	}
	return threads, messages
}
