package app

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/task"
)

func TestSQLiteTasksHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-tasks.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	tasksHTTP(t, pool)
}

func TestPostgreSQLTasksHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	tasksHTTP(t, pool)
}

func tasksHTTP(t *testing.T, pool database.Pool) {
	const entries = "/api/tasks"
	today := time.Date(2026, 12, 7, 11, 0, 0, 0, time.UTC)
	var ticks atomic.Int64
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceTask},
		Clock: func() time.Time { return today.Add(time.Duration(ticks.Add(1)) * time.Second) }})
	owner, id := f.signup("go-task-owner")
	outsider, foreignID := f.signup("go-task-outsider")
	read := func(body []byte) task.Task {
		t.Helper()
		var result task.Task
		if err := json.Unmarshal(body, &result); err != nil || !isID(result.ID) || result.CreatedAt == "" || result.UpdatedAt == "" {
			t.Fatal("task did not contain required fields")
		}
		return result
	}
	create := func(token, body string) task.Task {
		t.Helper()
		return read(f.call(201, "POST", entries, token, body).Body.Bytes())
	}
	list := func(token, query string) []task.Task {
		t.Helper()
		var result []task.Task
		if err := json.Unmarshal(f.call(200, "GET", entries+query, token, "").Body.Bytes(), &result); err != nil || result == nil {
			t.Fatal("task list did not contain its array response")
		}
		return result
	}
	if response := f.call(401, "GET", entries, "", ""); strings.Contains(response.Body.String(), "errorKey") {
		t.Fatal("task authorization changed its error-only response shape")
	}
	f.call(400, "GET", entries+"?limit=501", owner, "")
	f.call(400, "GET", entries+"?offset=1.5", owner, "")
	if got := list(owner, "?completed=false&limit=0x10&offset=2147483648"); len(got) != 0 {
		t.Fatal("list coercion changed for hexadecimal limits, string booleans or large offsets")
	}
	if response := f.call(400, "POST", entries, owner, `[]`); response.Body.String() != `{"error":"Validation failed","errors":[{"field":"","message":"Invalid input: expected object, received array","code":"invalid_type"}]}` {
		t.Fatal("top-level input diagnostics did not match the TypeScript schema")
	}
	if response := f.call(400, "POST", entries, owner, `{"title":null,"priority":5}`); !strings.Contains(response.Body.String(), `"errors"`) {
		t.Fatal("task validation error omitted its issue array")
	}
	main := create(owner, fmt.Sprintf(`{"title":"Go task","description":"Go description","due_date":"2026-12-07","due_time":"09:00","recurrence_rule":"every 2 weeks","position":10.25,"owner_id":%q,"is_completed":true}`, foreignID))
	child := create(owner, fmt.Sprintf(`{"title":"Go child","parent_id":%q,"position":2.5}`, main.ID))
	foreign := create(outsider, `{"title":"Go private task","position":-10}`)
	if main.Priority != 4 || main.Completed || main.CompletedAt != nil || main.Position != 10.25 || main.DueDate == nil ||
		*main.DueDate != "2026-12-07" || main.Recurring == nil || *main.Recurring != "weekly" || main.DueTime == nil || *main.DueTime != "09:00" {
		t.Fatal("task creation lost due date, position, recurrence or defaults")
	}
	if child.ParentID == nil || *child.ParentID != main.ID {
		t.Fatal("subtask did not preserve the parent ID")
	}
	if own := list(owner, "?owner_id="+foreignID); len(own) != 2 || own[0].ID != child.ID || own[1].ID != main.ID {
		t.Fatal("list leaked foreign rows or sorted numeric position lexically")
	}
	if own := list(owner, "?parent_id="+main.ID); len(own) != 1 || own[0].ID != child.ID {
		t.Fatal("parent filter did not scope children")
	}
	if own := list(owner, "?filter=today"); len(own) != 1 || own[0].ID != main.ID {
		t.Fatal("today filter returned tasks outside the current UTC day")
	}
	if own := list(owner, "?filter=upcoming&limit=1&offset=0"); len(own) != 1 || own[0].ID != main.ID {
		t.Fatal("upcoming pagination did not preserve due-date filtering")
	}
	path := entries + "/" + main.ID
	if denied := f.call(404, "GET", path, outsider, ""); denied.Body.String() != `{"error":"Task not found"}` {
		t.Fatal("foreign task changed its error-only status")
	}
	f.call(404, "PUT", path, outsider, `{"title":"Go outsider"}`)
	f.call(404, "DELETE", path, outsider, "")
	completed := read(f.call(200, "PUT", path, owner, `{"is_completed":true}`).Body.Bytes())
	if !completed.Completed || completed.CompletedAt == nil || completed.UpdatedAt == main.UpdatedAt {
		t.Fatal("completion did not stamp the task")
	}
	second := read(f.call(200, "PUT", path, owner, `{"is_completed":true,"title":"Go updated","due_time":null}`).Body.Bytes())
	if second.CompletedAt == nil || *second.CompletedAt != *completed.CompletedAt || second.DueTime != nil || second.Title != "Go updated" {
		t.Fatal("updating a completed task reset its completion date or ignored fields")
	}
	if done := list(owner, "?completed=true"); len(done) != 1 || done[0].ID != main.ID {
		t.Fatal("completion filter did not return the task")
	}
	if next := list(owner, "?filter=upcoming"); len(next) != 0 {
		t.Fatal("completion did not remove the task from upcoming")
	}
	reopened := read(f.call(200, "PUT", path, owner, `{"is_completed":false,"recurrence_rule":null,"due_date":null}`).Body.Bytes())
	if reopened.Completed || reopened.CompletedAt != nil || reopened.Recurring != nil || reopened.DueDate != nil {
		t.Fatal("reopening did not clear completion, recurrence, or due date")
	}

	ordered := fmt.Sprintf(`{"tasks":[{"id":%q,"position":-5.5},{"id":%q,"position":-8},{"id":%q,"position":1.125}]}`, main.ID, foreign.ID, child.ID)
	if response := f.call(400, "POST", entries+"/reorder", owner, fmt.Sprintf(`{"tasks":[{"id":%q,"position":-99},null]}`, main.ID)); response.Body.String() != `{"error":"Validation failed","errors":[{"field":"tasks.1","message":"Invalid input: expected object, received null","code":"invalid_type"}]}` {
		t.Fatal("invalid reorder did not return an array-element diagnostic")
	}
	if got := read(f.call(200, "GET", path, owner, "").Body.Bytes()); got.Position != main.Position {
		t.Fatal("invalid reorder mutated an earlier item")
	}
	if result := f.call(200, "POST", entries+"/reorder", owner, ordered); result.Body.String() != `{"updated":2}` {
		t.Fatal("bulk reorder did not report only the caller's rows")
	}
	if own := list(owner, ""); len(own) != 2 || own[0].ID != main.ID || own[0].Position != -5.5 || own[1].Position != 1.125 {
		t.Fatal("bulk reorder did not persist fractional item positions")
	}
	if other := list(outsider, ""); len(other) != 1 || other[0].ID != foreign.ID || other[0].Position != -10 {
		t.Fatal("bulk reorder touched another owner's row")
	}
	store := pool.(database.Stores).DataStore()
	if record, err := store.FindByID(t.Context(), "tasks", main.ID); err != nil || record == nil || record["owner_id"] == nil {
		t.Fatal("task persistence did not retain the owner")
	}
	if owned, err := store.Count(t.Context(), "tasks", []database.Condition{{Field: "owner_id", Operator: database.Equal, Value: id}}); err != nil || owned != 2 {
		t.Fatal("task input bypassed assignment to the authenticated owner")
	}
	f.call(204, "DELETE", path, owner, "")
	f.call(404, "GET", path, owner, "")
}
