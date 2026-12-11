package app

import (
	"encoding/json"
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
	"github.com/molecule-dev/molecule/go/resources/eventtype"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestSQLiteEventTypeHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-event-types.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite event type fixture")
	}
	eventTypeHTTP(t, pool)
}

func TestPostgreSQLEventTypeHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL event type fixture")
	}
	eventTypeHTTP(t, pool)
}

func eventTypeHTTP(t *testing.T, pool database.Pool) {
	const root = "/api/event-types"
	const rulesPath = root + "/availability/rules"
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceEventType}})
	owner, ownerID := f.signup("go-event-owner")
	foreign, foreignID := f.signup("go-event-foreign")
	f.call(401, "GET", root, "", "")
	f.call(401, "GET", rulesPath, "", "")
	issue := func(response *httptest.ResponseRecorder, want validation.Issue) {
		t.Helper()
		var result struct {
			Errors []validation.Issue
		}
		if json.Unmarshal(response.Body.Bytes(), &result) != nil || len(result.Errors) != 1 || result.Errors[0] != want {
			t.Fatalf("expected exact validation issue %+v, got %s", want, response.Body)
		}
	}
	issue(f.call(400, "POST", root, "", `{"name":"go-invalid","slug":"Go_Invalid"}`),
		validation.Issue{Field: "slug", Code: "invalid_format", Message: "slug must be lowercase kebab-case"})
	issue(f.call(400, "POST", root, owner, `{"name":"go-invalid","slug":"go-invalid","duration_minutes":4}`),
		validation.Issue{Field: "duration_minutes", Code: "too_small", Message: "Too small: expected number to be >=5"})
	read := func(response *httptest.ResponseRecorder) eventtype.Event {
		t.Helper()
		var result eventtype.Event
		if json.Unmarshal(response.Body.Bytes(), &result) != nil || !isID(result.ID) || result.CreatedAt == "" {
			t.Fatal("event response did not contain its wire identity")
		}
		return result
	}
	active := read(f.call(201, "POST", root, owner, `{"name":"go-consult","slug":"go-consult","owner_id":"`+foreignID+`",`+
		`"location_value":"go-video-room","buffer_before_minutes":5.0,"buffer_after_minutes":5e0,"max_per_day":4}`))
	if active.OwnerID != ownerID || active.DurationMinutes != 30 || active.LocationKind != eventtype.Video || !active.IsActive || active.MinNoticeMinutes != 240 ||
		active.MaxPerDay == nil || *active.MaxPerDay != 4 || string(active.LocationValue) != `"go-video-room"` {
		t.Fatal("event creation lost trusted ownership, defaults, or an exact JSON value")
	}
	inactive := read(f.call(201, "POST", root, owner, `{"name":"go-draft","slug":"go-draft","position":-1,"is_active":false}`))
	f.call(409, "POST", root, foreign, `{"name":"go-duplicate","slug":"go-consult"}`)
	f.call(404, "GET", root+"/"+active.ID, foreign, "")
	f.call(404, "PUT", root+"/"+active.ID, foreign, `{"name":"go-overwrite"}`)
	f.call(404, "DELETE", root+"/"+active.ID, foreign, "")
	f.call(404, "GET", root+"/by-slug/go-draft", "", "")
	var public struct{ EventType eventtype.Event }
	if json.Unmarshal(f.call(200, "GET", root+"/by-slug/go-consult", "", "").Body.Bytes(), &public) != nil || public.EventType.ID != active.ID {
		t.Fatal("public slug lookup changed response shape")
	}
	var listed []eventtype.Event
	if json.Unmarshal(f.call(200, "GET", root, owner, "").Body.Bytes(), &listed) != nil || len(listed) != 2 || listed[0].ID != inactive.ID {
		t.Fatal("owner catalog lost an unpublished event or ignored position ordering")
	}
	if json.Unmarshal(f.call(200, "GET", root, foreign, "").Body.Bytes(), &listed) != nil || len(listed) != 0 {
		t.Fatal("owner catalog crossed account boundaries")
	}
	updated := read(f.call(200, "PUT", root+"/"+active.ID, owner,
		`{"location_value":{"room":"go-updated"},"description":"go-description","max_per_day":null,"color":"`+strings.Repeat("😀", 21)+`"}`))
	if updated.MaxPerDay != nil || updated.Description == nil || active.Name != updated.Name ||
		!strings.Contains(string(updated.LocationValue), `"go-updated"`) || updated.Color == nil || *updated.Color != strings.Repeat("😀", 21) {
		t.Fatal("event patch did not preserve nullable column and JSON object semantics")
	}
	const firstRules = `[{"day_of_week":1,"start_minute":600,"end_minute":720,"timezone":"Europe/Tallinn"},` +
		`{"day_of_week":2,"start_minute":600,"end_minute":650,"timezone":"UTC"}]`
	f.call(400, "PUT", rulesPath, owner, `{}`)
	f.call(200, "PUT", rulesPath, owner, firstRules)
	f.call(400, "PUT", rulesPath, owner, `[{"day_of_week":1,"start_minute":530,"end_minute":520,"timezone":"UTC"}]`)
	issue(f.call(400, "PUT", rulesPath, owner, `[{"day_of_week":1,"end_minute":520,"timezone":"UTC"}]`),
		validation.Issue{Field: "0.start_minute", Code: "invalid_type", Message: "Invalid input: expected number, received undefined"})
	var rules []eventtype.Rule
	if json.Unmarshal(f.call(200, "GET", rulesPath, owner, "").Body.Bytes(), &rules) != nil || len(rules) != 2 || rules[0].UserID != ownerID {
		t.Fatal("invalid replacement altered stored rules or owner scope")
	}
	if json.Unmarshal(f.call(200, "GET", rulesPath, foreign, "").Body.Bytes(), &rules) != nil || len(rules) != 0 {
		t.Fatal("availability rules leaked to another owner")
	}
	availability := root + "/by-slug/go-consult/availability"
	issue(f.call(400, "GET", availability, "", ""),
		validation.Issue{Field: "date", Code: "invalid_type", Message: "Invalid input: expected string, received undefined"})
	issue(f.call(400, "GET", availability+"?date=2026-12-07&date=2026-12-08", "", ""),
		validation.Issue{Field: "date", Code: "invalid_type", Message: "Invalid input: expected string, received array"})
	var slots eventtype.Availability
	if json.Unmarshal(f.call(200, "GET", availability+"?date=2026-12-07", "", "").Body.Bytes(), &slots) != nil ||
		slots.DurationMinutes != 30 || len(slots.Slots) != 3 || (slots.Slots[0] != eventtype.Slot{Start: "2026-12-07T10:00:00.000Z",
		End: "2026-12-07T10:30:00.000Z", Available: true}) || slots.Slots[1].Start != "2026-12-07T10:40:00.000Z" {
		t.Fatal("public availability lost UTC date, duration, or buffer rules")
	}
	if json.Unmarshal(f.call(200, "GET", availability+"?date=2026-02-30", "", "").Body.Bytes(), &slots) != nil ||
		len(slots.Slots) != 3 || slots.Slots[0].Start != "2026-03-02T10:00:00.000Z" {
		t.Fatal("availability did not follow JavaScript UTC calendar normalization")
	}
	if json.Unmarshal(f.call(200, "GET", availability+"?date=2026-13-10", "", "").Body.Bytes(), &slots) != nil ||
		slots.Slots == nil || len(slots.Slots) != 0 || slots.DurationMinutes != 30 {
		t.Fatal("invalid JavaScript date did not return an empty slot array")
	}
	const secondRules = `[{"day_of_week":3,"start_minute":540,"end_minute":620,"timezone":"UTC"}]`
	var calls sync.WaitGroup
	for _, data := range []string{firstRules, secondRules} {
		calls.Go(func() {
			r := httptest.NewRequest(http.MethodPut, rulesPath, strings.NewReader(data))
			r.Header.Set("Authorization", "Bearer "+owner)
			r.Header.Set("Content-Type", "application/json")
			resp := httptest.NewRecorder()
			f.runtime.ServeHTTP(resp, r)
			if resp.Code != http.StatusOK {
				t.Errorf("parallel availability replacement returned HTTP %d", resp.Code)
			}
		})
	}
	calls.Wait()
	if json.Unmarshal(f.call(200, "GET", rulesPath, owner, "").Body.Bytes(), &rules) != nil ||
		!(len(rules) == 1 && rules[0].DayOfWeek == 3 || len(rules) == 2 && rules[0].DayOfWeek == 1 && rules[1].DayOfWeek == 2) {
		t.Fatal("concurrent replacement left a partial rule set")
	}
	f.call(200, "PUT", rulesPath, owner, `[]`)
	if json.Unmarshal(f.call(200, "GET", availability+"?date=2026-12-07", "", "").Body.Bytes(), &slots) != nil || slots.Slots == nil || len(slots.Slots) != 0 {
		t.Fatal("clearing availability did not leave an empty public array")
	}
	f.call(200, "PUT", root+"/"+active.ID, owner, `{"is_active":false}`)
	f.call(404, "GET", root+"/by-slug/go-consult", "", "")
	f.call(204, "DELETE", root+"/"+active.ID, owner, "")
	f.call(404, "GET", root+"/"+active.ID, owner, "")
}
