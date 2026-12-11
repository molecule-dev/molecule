package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/meeting"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestSQLiteMeetingHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-meetings.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite meeting fixture")
	}
	meetingHTTP(t, pool)
}

func TestPostgreSQLMeetingHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL meeting fixture")
	}
	meetingHTTP(t, pool)
}

func meetingHTTP(t *testing.T, pool database.Pool) {
	const root = "/api/meetings"
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceMeeting}})
	owner, ownerID := f.signup("go-meeting-owner")
	other, otherID := f.signup("go-meeting-other")
	if response := f.call(401, "GET", root, "", ""); !strings.Contains(response.Body.String(), `"error":"Unauthorized.`) {
		t.Fatal("unauthenticated meeting list changed its response shape")
	}
	checkIssues := func(method, path, token, body string, want ...validation.Issue) {
		t.Helper()
		type problem struct {
			Error  string             `json:"error"`
			Errors []validation.Issue `json:"errors"`
		}
		var got problem
		response := f.call(400, method, path, token, body)
		if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil || got.Error != "Validation failed" || len(got.Errors) != len(want) {
			t.Fatalf("invalid meeting validation response: %s", response.Body.String())
		}
		for i, issue := range want {
			if got.Errors[i] != issue {
				t.Fatalf("meeting validation issue %d = %+v, want %+v", i, got.Errors[i], issue)
			}
		}
	}
	checkIssues("POST", root, "", `{"Title":"go-unknown","description":false,"attendees":[null,{"name":"","email":""}]}`,
		validation.Issue{Field: "title", Code: "invalid_type", Message: "Invalid input: expected string, received undefined"},
		validation.Issue{Field: "description", Code: "invalid_type", Message: "Invalid input: expected string, received boolean"},
		validation.Issue{Field: "attendees.0", Code: "invalid_type", Message: "Invalid input: expected object, received null"},
		validation.Issue{Field: "attendees.1.name", Code: "too_small", Message: "Too small: expected string to have >=1 characters"},
		validation.Issue{Field: "attendees.1.email", Code: "invalid_format", Message: "Invalid email address"})
	checkIssues("POST", root, owner, `{"title":"go-meeting","attendees":null}`,
		validation.Issue{Field: "attendees", Code: "invalid_type", Message: "Invalid input: expected array, received null"})
	checkIssues("POST", root, owner, `{"title":[],"description":[`+strings.Repeat("0,", 2000)+`0],"attendees":[{"name":[]}]}`,
		validation.Issue{Field: "title", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
		validation.Issue{Field: "title", Code: "too_small", Message: "Too small: expected array to have >=1 items"},
		validation.Issue{Field: "description", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
		validation.Issue{Field: "description", Code: "too_big", Message: "Too big: expected array to have <=2000 items"},
		validation.Issue{Field: "attendees.0.name", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
		validation.Issue{Field: "attendees.0.name", Code: "too_small", Message: "Too small: expected array to have >=1 items"})
	f.call(400, "POST", root, owner, `{"title":"go-invalid","attendees":[{"name":"go-guest","email":"invalid"}]}`)
	f.call(400, "POST", root, owner, `{"title":"go-invalid","scheduled_at":"invalid date"}`)
	read := func(response *httptest.ResponseRecorder) meeting.Meeting {
		t.Helper()
		var value meeting.Meeting
		if json.Unmarshal(response.Body.Bytes(), &value) != nil || !isID(value.ID) || value.CreatedAt == "" {
			t.Fatal("meeting response did not contain its wire identity")
		}
		return value
	}
	first := read(f.call(201, "POST", root, owner, `{"title":"go-planning","description":"go-notes",`+
		`"owner_id":"`+otherID+`","scheduled_at":"2026-12-08T10:00:00+02:00","attendees":[{"name":"Go Guest","email":"go-guest@example.test"}]}`))
	second := read(f.call(201, "POST", root, owner, `{"title":"go-standup","scheduled_at":"2026-12-08T14:00:00Z"}`))
	completed := read(f.call(201, "POST", root, other, `{"title":"go-completed"}`))
	if first.OwnerID != ownerID || first.Status != meeting.Scheduled || first.DurationSeconds != 0 || first.ScheduledAt == nil ||
		*first.ScheduledAt != "2026-12-08T08:00:00.000Z" || len(first.Attendees) != 1 || completed.Status != meeting.Completed || completed.Attendees == nil {
		t.Fatal("meeting creation changed defaults, normalization or owner scope")
	}
	var page meeting.Page
	if json.Unmarshal(f.call(200, "GET", root+"?status=scheduled&page=1&limit=1", owner, "").Body.Bytes(), &page) != nil ||
		page.Total != 2 || len(page.Data) != 1 || page.Data[0].ID != second.ID {
		t.Fatal("meeting list did not retain status, pagination, or time order")
	}
	if got := f.call(200, "GET", root+"?status=unknown", owner, "").Body.String(); got != `{"data":[],"total":0}` {
		t.Fatalf("unknown status changed the empty result shape: %s", got)
	}
	if got := f.call(200, "GET", root+"?status=scheduled&page=2&limit=0", owner, "").Body.String(); got != `{"data":[],"total":2}` {
		t.Fatal("the count-only page did not preserve the owner's filtered total")
	}
	if json.Unmarshal(f.call(200, "GET", root+"?page=1.0&limit=1&status=unknown&status=scheduled", owner, "").Body.Bytes(), &page) != nil || page.Total != 2 || len(page.Data) != 1 {
		t.Fatal("numeric coercion or repeated status semantics changed")
	}
	unscheduled := read(f.call(201, "POST", root, owner, `{"title":"go-unscheduled"}`))
	for i, expected := range []string{unscheduled.ID, second.ID, first.ID} {
		query := fmt.Sprintf("?page=%d&limit=1", i+1)
		if json.Unmarshal(f.call(200, "GET", root+query, owner, "").Body.Bytes(), &page) != nil ||
			page.Total != 3 || len(page.Data) != 1 || page.Data[0].ID != expected {
			t.Fatalf("the meeting order changed on page %d", i+1)
		}
	}
	f.call(400, "GET", root+"?page=-1", owner, "")
	path := root + "/" + first.ID
	f.call(404, "GET", path, other, "")
	f.call(404, "PUT", path, other, `{"title":"go-forged"}`)
	f.call(404, "DELETE", path, other, "")
	f.call(400, "PUT", path, owner, `{"title":null}`)
	checkIssues("PUT", path, owner, `{"status":"missing","recording_url":"go-invalid"}`,
		validation.Issue{Field: "status", Code: "invalid_value", Message: `Invalid option: expected one of "scheduled"|"in_progress"|"completed"|"cancelled"`},
		validation.Issue{Field: "recording_url", Code: "invalid_format", Message: "Invalid URL"})
	f.call(400, "PUT", path, owner, `{"recording_url":"javascript:void(0)"}`)
	var callers sync.WaitGroup
	for _, patch := range []string{`{"started_at":"2026-12-08T08:03:00Z"}`, `{"ended_at":"2026-12-08T08:17:30.750Z"}`} {
		callers.Go(func() {
			request := httptest.NewRequest(http.MethodPut, path, strings.NewReader(patch))
			request.Header.Set("Authorization", "Bearer "+owner)
			request.Header.Set("Content-Type", "application/json")
			response := httptest.NewRecorder()
			f.runtime.ServeHTTP(response, request)
			if response.Code != http.StatusOK {
				t.Errorf("concurrent meeting patch returned HTTP %d", response.Code)
			}
		})
	}
	callers.Wait()
	updated := read(f.call(200, "PUT", path, owner, `{"status":"completed","recording_url":"https://example.test/go-recording",`+
		`"attendees":[],"description":null,"transcript":"go-transcript","duration_seconds":999,"owner_id":"`+otherID+`"}`))
	if updated.Status != meeting.Completed || updated.DurationSeconds != 871 || updated.Description != nil || updated.RecordingURL == nil ||
		updated.Transcript == nil || updated.OwnerID != ownerID || updated.Attendees == nil || len(updated.Attendees) != 0 {
		t.Fatal("duration was lost on concurrent updates or the patch changed unrelated fields")
	}
	title, description := strings.Repeat("🧪", 255), strings.Repeat("🧪", 2000)
	checkIssues("POST", root, owner, `{"title":"`+title+`🧪","description":"`+description+`🧪"}`,
		validation.Issue{Field: "title", Code: "too_big", Message: "Too big: expected string to have <=255 characters"},
		validation.Issue{Field: "description", Code: "too_big", Message: "Too big: expected string to have <=2000 characters"})
	boundaryMeeting := read(f.call(201, "POST", root, owner, `{"title":"`+title+`","description":"`+description+`"}`))
	stored := read(f.call(200, "GET", root+"/"+boundaryMeeting.ID, owner, ""))
	if stored.Title != title || stored.Description == nil || *stored.Description != description {
		t.Fatal("meeting did not retain text at the Unicode character limit")
	}
	earlier := read(f.call(200, "PUT", path, owner, `{"ended_at":"2026-12-08T07:00:00Z"}`))
	if earlier.DurationSeconds != updated.DurationSeconds || earlier.EndedAt == nil || *earlier.EndedAt != "2026-12-08T07:00:00.000Z" {
		t.Fatal("an earlier end changed the last measured duration")
	}
	same := read(f.call(200, "PUT", path, owner, `{"ended_at":"2026-12-08T08:03:00Z"}`))
	if same.DurationSeconds != updated.DurationSeconds || same.EndedAt == nil || updated.StartedAt == nil || *same.EndedAt != *updated.StartedAt {
		t.Fatal("equal timestamps changed the last measured duration")
	}
	reset := read(f.call(200, "PUT", path, owner, `{"ended_at":null}`))
	if reset.DurationSeconds != updated.DurationSeconds || reset.EndedAt != nil || reset.StartedAt == nil {
		t.Fatal("clearing the end discarded the last measured duration or changed the start")
	}
	fractional := read(f.call(200, "PUT", path, owner, `{"started_at":"2026-12-08T08:00:00.001900Z","ended_at":"2026-12-08T08:00:00.501100Z"}`))
	if fractional.DurationSeconds != 1 {
		t.Fatal("duration did not round using millisecond precision")
	}
	cleared := read(f.call(200, "PUT", path, owner, `{"started_at":null,"ended_at":"2026-12-08T08:00:02Z"}`))
	if cleared.DurationSeconds != 2 || cleared.StartedAt != nil {
		t.Fatal("updating the end while clearing the start did not retain the measured interval")
	}
	items := path + "/action-items"
	f.call(404, "GET", items, other, "")
	f.call(404, "POST", items, other, `{"description":"go-other-item"}`)
	checkIssues("POST", items, owner, `{"description":[]}`,
		validation.Issue{Field: "description", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
		validation.Issue{Field: "description", Code: "too_small", Message: "Too small: expected array to have >=1 items"})
	response := f.call(201, "POST", items, owner, `{"description":"go-follow-up","assignee":"go-owner","due_date":"2026-12-12T01:00:00+02:00",`+
		`"source_excerpt":"go-signed-off","meeting_id":"go-forged","is_completed":true}`)
	var item meeting.ActionItem
	if json.Unmarshal(response.Body.Bytes(), &item) != nil || !isID(item.ID) || item.MeetingID != first.ID || item.IsCompleted ||
		item.DueDate == nil || *item.DueDate != "2026-12-12" {
		t.Fatal("action creation trusted client scope or changed the date shape")
	}
	var actions []meeting.ActionItem
	if json.Unmarshal(f.call(200, "GET", items, owner, "").Body.Bytes(), &actions) != nil || len(actions) != 1 || actions[0].ID != item.ID {
		t.Fatal("created action item did not appear under its parent")
	}
	target := items + "/" + item.ID
	checkIssues("PUT", target, owner, `{"description":"","is_completed":null}`,
		validation.Issue{Field: "description", Code: "too_small", Message: "Too small: expected string to have >=1 characters"},
		validation.Issue{Field: "is_completed", Code: "invalid_type", Message: "Invalid input: expected boolean, received null"})
	f.call(404, "PUT", target, other, `{"is_completed":true}`)
	f.call(404, "DELETE", root+"/"+second.ID+"/action-items/"+item.ID, owner, "")
	if json.Unmarshal(f.call(200, "PUT", target, owner, `{"is_completed":true,"due_date":null,"description":"`+description+`"}`).Body.Bytes(), &item) != nil ||
		!item.IsCompleted || item.DueDate != nil || item.SourceExcerpt == nil || item.Description != description {
		t.Fatal("action item update changed scope or discarded untouched content")
	}
	f.call(204, "DELETE", target, owner, "")
	f.call(404, "DELETE", target, owner, "")
	f.call(201, "POST", items, owner, `{"description":"go-child-cleanup"}`)
	f.call(204, "DELETE", path, owner, "")
	f.call(404, "GET", items, owner, "")
	rows, err := pool.Query(t.Context(), `SELECT "id" FROM "meeting_action_items" WHERE "meeting_id"=$1`, first.ID)
	if err != nil || len(rows.Values) != 0 {
		t.Fatal("deleting a meeting left child action items behind")
	}
}
