package app

import (
	"encoding/json"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/medication"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestSQLiteMedicationHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-medications.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite medication fixture")
	}
	medicationHTTP(t, pool)
}

func TestPostgreSQLMedicationHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL medication fixture")
	}
	medicationHTTP(t, pool)
}

func medicationHTTP(t *testing.T, pool database.Pool) {
	const root = "/api/medications"
	clock := func() time.Time { return time.Date(2026, 12, 7, 17, 0, 0, 0, time.UTC) }
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceMedication}, Clock: clock})
	owner, ownerID := f.signup("go-medication-owner")
	foreign, foreignID := f.signup("go-medication-foreign")
	f.call(401, "GET", root, "", "")
	f.call(401, "GET", root+"/adherence", "", "")
	failure := func(method, path, payload string, want ...validation.Issue) {
		t.Helper()
		var result struct {
			Errors []validation.Issue `json:"errors"`
		}
		body := f.call(400, method, path, owner, payload).Body.Bytes()
		if json.Unmarshal(body, &result) != nil || !slices.Equal(result.Errors, want) {
			t.Fatalf("structured medication validation differed: %s", body)
		}
	}
	failure("POST", root, `[]`, validation.Issue{Code: "invalid_type", Message: "Invalid input: expected object, received array"})
	failure("POST", root, `{"name":[],"dosage":[],"unit":[`+strings.Repeat(`"go-unit",`, 40)+`"go-unit"]}`,
		validation.Issue{Field: "name", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
		validation.Issue{Field: "name", Code: "too_small", Message: "Too small: expected array to have >=1 items"},
		validation.Issue{Field: "dosage", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
		validation.Issue{Field: "dosage", Code: "too_small", Message: "Too small: expected array to have >=1 items"},
		validation.Issue{Field: "unit", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
		validation.Issue{Field: "unit", Code: "too_big", Message: "Too big: expected array to have <=40 items"})
	failure("POST", root, `{"unit":5,"times_of_day":[false,"go-invalid","07:30"],"NAME":"go-ignore","dosage":""}`,
		validation.Issue{Field: "name", Code: "invalid_type", Message: "Invalid input: expected string, received undefined"},
		validation.Issue{Field: "dosage", Code: "too_small", Message: "Too small: expected string to have >=1 characters"},
		validation.Issue{Field: "unit", Code: "invalid_type", Message: "Invalid input: expected string, received number"},
		validation.Issue{Field: "times_of_day.0", Code: "invalid_type", Message: "Invalid input: expected string, received boolean"},
		validation.Issue{Field: "times_of_day.1", Code: "invalid_format", Message: `Invalid string: must match pattern /^\d{2}:\d{2}$/`})
	f.call(400, "POST", root, owner, `{"name":"go-invalid"}`)
	f.call(400, "POST", root, owner, `{"name":"go-invalid","dosage":"go-synthetic","times_of_day":["99:99"]}`)
	f.call(400, "POST", root, owner, `{"name":"go-invalid","dosage":"go-synthetic","start_date":"2026-12-30","end_date":"2026-12-29"}`)
	var first medication.Medication
	glyphs := strings.Repeat("🐱", 128)
	response := f.call(201, "POST", root, owner, `{"owner_id":"`+foreignID+`","name":"Go logged item","dosage":"go-synthetic",`+
		`"is_active":false,"generic_name":"`+glyphs+`","start_date":"2026-12-05","times_of_day":["09:00","17:30"],"notes":"Go private schedule"}`)
	if json.Unmarshal(response.Body.Bytes(), &first) != nil || !isID(first.ID) || first.OwnerID != ownerID || first.StartDate == nil ||
		*first.StartDate != "2026-12-05T00:00:00.000Z" || !first.IsActive || first.Frequency != medication.Daily || len(first.TimesOfDay) != 2 ||
		first.Notes == nil || first.GenericName == nil || *first.GenericName != glyphs || first.CreatedAt == "" {
		t.Fatal("schedule did not retain private scope, canonical date, defaults and local clock times")
	}
	var other medication.Medication
	if json.Unmarshal(f.call(201, "POST", root, foreign, `{"name":"Go other item","dosage":"go-other"}`).Body.Bytes(), &other) != nil || other.TimesOfDay == nil {
		t.Fatal("new schedule did not return the default empty array")
	}
	ownPath := root + "/" + first.ID
	otherPath := root + "/" + other.ID
	failure("PUT", ownPath, `{"name":[]}`,
		validation.Issue{Field: "name", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
		validation.Issue{Field: "name", Code: "too_small", Message: "Too small: expected array to have >=1 items"})
	failure("PUT", ownPath, `{"is_active":null,"name":null,"dosage":null,"notes":null}`,
		validation.Issue{Field: "name", Code: "invalid_type", Message: "Invalid input: expected string, received null"},
		validation.Issue{Field: "dosage", Code: "invalid_type", Message: "Invalid input: expected string, received null"},
		validation.Issue{Field: "is_active", Code: "invalid_type", Message: "Invalid input: expected boolean, received null"})
	failure("POST", ownPath+"/logs", `{"notes":{},"status":null,"taken_at":null}`,
		validation.Issue{Field: "taken_at", Code: "invalid_type", Message: "Invalid input: expected string, received null"},
		validation.Issue{Field: "status", Code: "invalid_value", Message: `Invalid option: expected one of "taken"|"skipped"|"late"|"missed"`},
		validation.Issue{Field: "notes", Code: "invalid_type", Message: "Invalid input: expected string, received object"})
	failure("POST", ownPath+"/logs", `{"notes":[`+strings.Repeat(`"go-note",`, 2000)+`"go-note"]}`,
		validation.Issue{Field: "notes", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
		validation.Issue{Field: "notes", Code: "too_big", Message: "Too big: expected array to have <=2000 items"})
	f.call(404, "GET", ownPath, foreign, "")
	f.call(404, "PUT", ownPath, foreign, `{"is_active":false}`)
	f.call(404, "DELETE", ownPath, foreign, "")
	f.call(404, "GET", ownPath+"/logs", foreign, "")
	f.call(404, "POST", ownPath+"/logs", foreign, "{}")
	f.call(400, "PUT", ownPath, owner, `{"end_date":"2026-12-04"}`)
	var modified medication.Medication
	response = f.call(200, "PUT", ownPath, owner, `{"name":"Go renamed","is_active":false,"unit":null,`+
		`"end_date":"2026-12-31","times_of_day":[],"notes":null,"frequency":"as_needed","owner_id":"`+foreignID+`"}`)
	if json.Unmarshal(response.Body.Bytes(), &modified) != nil || modified.OwnerID != ownerID || modified.IsActive ||
		modified.Notes != nil || modified.Unit != nil || modified.EndDate == nil || *modified.EndDate != "2026-12-31T00:00:00.000Z" ||
		modified.TimesOfDay == nil || len(modified.TimesOfDay) != 0 || modified.Dosage != first.Dosage || modified.Frequency != medication.AsNeeded {
		t.Fatal("schedule patch did not preserve nullable fields or trusted ownership")
	}
	var visible []medication.Medication
	if json.Unmarshal(f.call(200, "GET", root, owner, "").Body.Bytes(), &visible) != nil || len(visible) != 1 || visible[0].IsActive {
		t.Fatal("owner collection did not include inactive schedules")
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	service, err := medication.New(store, pool, clock)
	if err != nil {
		t.Fatal("could not initialize medication library")
	}
	if active, err := service.List(t.Context(), ownerID, false); err != nil || len(active) != 0 || active == nil {
		t.Fatal("library active-only collection ignored schedule status")
	}

	var entry medication.Log
	response = f.call(201, "POST", ownPath+"/logs", owner,
		`{"taken_at":"2026-12-06T09:05:00+02:00","medication_id":"go-forged","owner_id":"`+foreignID+`","notes":"Go fixture logged"}`)
	if json.Unmarshal(response.Body.Bytes(), &entry) != nil || !isID(entry.ID) || entry.OwnerID != ownerID || entry.MedicationID != first.ID ||
		entry.Status != medication.Taken || entry.TakenAt != "2026-12-06T07:05:00.000Z" || entry.Notes == nil {
		t.Fatal("dose log lost trusted scope, canonical timestamp, or default status")
	}
	f.call(201, "POST", ownPath+"/logs", owner, `{"taken_at":"2026-12-06T16:00:00Z","status":"late"}`)
	f.call(201, "POST", ownPath+"/logs", owner, `{"taken_at":"2026-12-07T10:00:00Z","status":"skipped"}`)
	f.call(201, "POST", ownPath+"/logs", owner, `{"taken_at":"2026-10-02T08:00:00Z","status":"missed"}`)
	f.call(201, "POST", otherPath+"/logs", foreign, `{"taken_at":"2026-12-06T08:00:00Z","status":"taken"}`)
	f.call(400, "POST", ownPath+"/logs", owner, `{"status":"go-invalid"}`)
	f.call(400, "GET", ownPath+"/logs?from=go-invalid", owner, "")
	query := url.Values{"from": {"2026-12-06T09:05:00+02:00"}, "to": {"2026-12-06T16:00:00Z"}}
	var logs []medication.Log
	if json.Unmarshal(f.call(200, "GET", ownPath+"/logs?"+query.Encode(), owner, "").Body.Bytes(), &logs) != nil || len(logs) != 2 ||
		logs[0].Status != medication.Late || logs[1].ID != entry.ID {
		t.Fatal("dose log filter lost inclusive endpoints, order, or owner scope")
	}
	if json.Unmarshal(f.call(200, "GET", ownPath+"/logs?from=go-ignore&from=go-ignore", owner, "").Body.Bytes(), &logs) != nil || len(logs) != 4 {
		t.Fatal("repeated log dates were treated as single-value filters")
	}
	var stats medication.Adherence
	if json.Unmarshal(f.call(200, "GET", root+"/adherence?"+query.Encode(), owner, "").Body.Bytes(), &stats) != nil ||
		stats.Taken != 1 || stats.Total != 2 || stats.Rate != 0.5 {
		t.Fatal("adherence mixed dose owners, dates, or statuses")
	}
	if json.Unmarshal(f.call(200, "GET", root+"/adherence", owner, "").Body.Bytes(), &stats) != nil ||
		stats.Taken != 1 || stats.Total != 3 || stats.Rate != 1.0/3 {
		t.Fatal("default 30-day adherence window included an older dose or miscomputed its rate")
	}
	if json.Unmarshal(f.call(200, "GET", root+"/adherence", foreign, "").Body.Bytes(), &stats) != nil || stats.Taken != 1 || stats.Rate != 1 {
		t.Fatal("second owner's adherence included another schedule")
	}
	f.call(204, "DELETE", ownPath, owner, "")
	f.call(404, "GET", ownPath+"/logs", owner, "")
	f.call(404, "POST", ownPath+"/logs", owner, "{}")
	if response := f.call(200, "GET", root+"/adherence", owner, ""); response.Body.String() != `{"taken":0,"total":0,"rate":0}` ||
		strings.Contains(response.Body.String(), "go-fixture") {
		t.Fatal("schedule deletion did not cascade its logs or preserve the zero summary")
	}
}
