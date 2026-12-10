package app

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/thread"
)

func TestSQLiteThreadsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-threads.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite thread fixture")
	}
	threadsHTTP(t, pool)
}

func TestPostgreSQLThreadsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL thread fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	threadsHTTP(t, pool)
}

func threadsHTTP(t *testing.T, pool database.Pool) {
	const api = "/api/threads"
	const messageRoute = api + "/messages/"
	clock := func() time.Time { return time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC) }
	f := newResourceFixture(t, Config{Database: pool, Clock: clock, Resources: []Resource{ResourceUser, ResourceThread}})
	owner, ownerID := f.signup("go-thread-owner")
	other, otherID := f.signup("go-thread-other")
	readThread := func(response []byte) thread.Thread {
		t.Helper()
		var value thread.Thread
		if json.Unmarshal(response, &value) != nil || !isID(value.ID) || value.CreatedAt == "" {
			t.Fatal("thread response did not contain its canonical identity")
		}
		return value
	}
	readMessage := func(response []byte) thread.Message {
		t.Helper()
		var value thread.Message
		if json.Unmarshal(response, &value) != nil || !isID(value.ID) || !isID(value.ThreadID) || value.CreatedAt == "" {
			t.Fatal("message response did not contain its canonical identity")
		}
		return value
	}
	unread := func(token string, expected int) {
		t.Helper()
		if response := f.call(200, "GET", api+"/unread", token, ""); !strings.Contains(response.Body.String(), fmt.Sprintf(`"count":%d`, expected)) {
			t.Fatal("unread count did not reflect the latest owner-scoped cursor")
		}
	}
	invalid := func(method, path, body, message string) {
		t.Helper()
		var failure struct {
			Error    string `json:"error"`
			ErrorKey string `json:"errorKey"`
		}
		response := f.call(400, method, path, owner, body)
		if json.Unmarshal(response.Body.Bytes(), &failure) != nil || failure.ErrorKey != threadValidationKey || failure.Error != message {
			t.Fatalf("unexpected thread validation response: %s", response.Body.String())
		}
	}
	f.call(401, "GET", api, "", "")
	f.call(401, "POST", api, "", `{"title":"go-anonymous"}`)
	f.call(400, "POST", api, owner, `{"title":""}`)
	spacing := readThread(f.call(201, "POST", api, owner, `{"title":" "}`).Body.Bytes())
	if spacing.Title != " " {
		t.Fatal("thread creation did not preserve the submitted title verbatim")
	}
	f.call(204, "DELETE", api+"/"+spacing.ID, owner, "")
	invalid("POST", api, "[]", ": Invalid input: expected object, received array")
	invalid("POST", api, `{"title":[],"resourceType":null,"resourceId":false}`,
		"title: Invalid input: expected string, received array, title: Too small: expected array to have >=1 items, "+
			"resourceType: Invalid input: expected string, received null, resourceId: Invalid input: expected string, received boolean")
	conversation := readThread(f.call(201, "POST", api, owner, `{"title":"Go private thread","resourceType":"go-project","resourceId":"go-example","creatorId":"go-forged","closed":true}`).Body.Bytes())
	if conversation.CreatorID != ownerID || conversation.Closed || conversation.ResourceID == nil || *conversation.ResourceID != "go-example" {
		t.Fatal("create did not bind the authenticated owner and preserve resource identity")
	}
	path := api + "/" + conversation.ID
	invalid("PATCH", path, `{"title":null,"closed":"false"}`,
		"title: Invalid input: expected string, received null, closed: Invalid input: expected boolean, received string")
	invalid("POST", path+"/messages", `{"body":[]}`,
		"body: Invalid input: expected string, received array, body: Too small: expected array to have >=1 items")
	alien := readThread(f.call(201, "POST", api, other, `{"title":"Go separate thread"}`).Body.Bytes())
	alienMessage := readMessage(f.call(201, "POST", api+"/"+alien.ID+"/messages", other, `{"body":"Go foreign message"}`).Body.Bytes())
	if alienMessage.UserID != otherID {
		t.Fatal("message did not use the authenticated owner")
	}
	f.call(404, "GET", path, other, "")
	f.call(404, "GET", path+"/messages", other, "")
	f.call(404, "PATCH", path, other, `{"closed":true}`)
	f.call(404, "POST", path+"/messages", other, `{"body":"Go unauthorized"}`)
	f.call(404, "DELETE", path, other, "")
	f.call(200, "GET", path, owner, "")
	unread(owner, 0)
	unread(other, 1)
	first := readMessage(f.call(201, "POST", path+"/messages", owner, `{"body":"Go first"}`).Body.Bytes())
	second := readMessage(f.call(201, "POST", path+"/messages", owner, `{"body":"Go second"}`).Body.Bytes())
	if first.ThreadID != conversation.ID || first.UserID != ownerID || first.CreatedAt >= second.CreatedAt {
		t.Fatal("message scopes or order were lost under a frozen clock")
	}
	unread(owner, 1)
	cursor := func(id string) string { return fmt.Sprintf(`{"lastReadMessageId":%q}`, id) }
	f.call(404, "POST", path+"/read", owner, cursor(alienMessage.ID))
	f.call(404, "POST", path+"/read", other, cursor(second.ID))
	f.call(400, "POST", path+"/read", owner, `{}`)
	f.call(204, "POST", path+"/read", owner, cursor(first.ID))
	unread(owner, 1)
	f.call(204, "POST", path+"/read", owner, cursor(second.ID))
	unread(owner, 0)
	f.call(204, "POST", path+"/read", owner, cursor(first.ID))
	unread(owner, 1)
	var page thread.Page[thread.Message]
	if json.Unmarshal(f.call(200, "GET", path+"/messages?limit=1&offset=1", owner, "").Body.Bytes(), &page) != nil ||
		len(page.Data) != 1 || page.Total != 2 || page.Data[0].ID != second.ID || page.Offset != 1 || page.Limit != 1 {
		t.Fatal("message paging did not preserve the chronological position")
	}
	body := strings.Repeat("🧪", 10_000)
	invalid("PUT", messageRoute+second.ID, fmt.Sprintf(`{"body":%q}`, body+"🧪"),
		"body: Too big: expected string to have <=10000 characters")
	edited := readMessage(f.call(200, "PUT", messageRoute+second.ID, owner, fmt.Sprintf(`{"body":%q}`, body)).Body.Bytes())
	if edited.EditedAt == nil || edited.Body != body || edited.ID != second.ID || edited.UpdatedAt <= second.UpdatedAt {
		t.Fatal("message edit did not advance its timestamp while preserving identity")
	}
	f.call(404, "PUT", messageRoute+second.ID, other, `{"body":"Go unauthorized"}`)
	f.call(404, "DELETE", messageRoute+second.ID, other, "")
	closed := readThread(f.call(200, "PATCH", path, owner, `{"closed":true,"title":"Go closed"}`).Body.Bytes())
	if !closed.Closed || closed.Title != "Go closed" {
		t.Fatal("thread closure did not update its owner-visible state")
	}
	if result := f.call(404, "POST", path+"/messages", owner, `{"body":"Go late"}`); !strings.Contains(result.Body.String(), `"thread.error.closedOrNotFound"`) {
		t.Fatal("closed thread accepted or incorrectly reported a new message")
	}
	var threads thread.Page[thread.Thread]
	if json.Unmarshal(f.call(200, "GET", api+"?resourceId=go-example&closed=true", owner, "").Body.Bytes(), &threads) != nil ||
		threads.Total != 1 || len(threads.Data) != 1 || threads.Data[0].ID != conversation.ID {
		t.Fatal("thread listing did not filter the owner, resource and closed state")
	}
	f.call(200, "PATCH", path, owner, `{"closed":false}`)
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	svc := thread.New(store, pool, clock)
	const workers = 8
	var wg sync.WaitGroup
	for i := range workers {
		wg.Go(func() {
			if _, err := svc.AddMessage(t.Context(), ownerID, conversation.ID, fmt.Sprintf("Go parallel message %d", i)); err != nil {
				t.Error("parallel message creation could not lock the owning thread")
			}
		})
	}
	wg.Wait()
	all, err := svc.Messages(t.Context(), ownerID, conversation.ID, 0, 0)
	if err != nil || all.Total != workers+2 || len(all.Data) != workers+2 {
		t.Fatal("a concurrent message was lost")
	}
	for index := 1; index < len(all.Data); index++ {
		if all.Data[index-1].CreatedAt >= all.Data[index].CreatedAt {
			t.Fatalf("concurrent creation produced ambiguous message positions at %d: %s before %s", index, all.Data[index-1].CreatedAt, all.Data[index].CreatedAt)
		}
	}
	f.call(204, "DELETE", messageRoute+second.ID, owner, "")
	f.call(404, "POST", path+"/read", owner, cursor(second.ID))
	f.call(204, "DELETE", path, owner, "")
	f.call(404, "GET", path, owner, "")
	unread(owner, 0)
	unread(other, 1)
	title, reference := strings.Repeat("🧪", 500), strings.Repeat("🧪", 255)
	boundary := readThread(f.call(201, "POST", api, owner,
		fmt.Sprintf(`{"title":%q,"resourceId":%q}`, title, reference)).Body.Bytes())
	persisted := readThread(f.call(200, "GET", api+"/"+boundary.ID, owner, "").Body.Bytes())
	if persisted.Title != title || persisted.ResourceID == nil || *persisted.ResourceID != reference {
		t.Fatal("thread storage did not retain text at the Unicode character limit")
	}
}
