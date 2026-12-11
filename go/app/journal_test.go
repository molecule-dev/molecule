package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/encryption/aes"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/journal"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestSQLiteJournalHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-journal.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite journal fixture")
	}
	journalHTTP(t, pool)
}

func TestPostgreSQLJournalHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL journal fixture")
	}
	journalHTTP(t, pool)
}

func journalHTTP(t *testing.T, pool database.Pool) {
	const root = "/api/journal"
	const entries = root + "/entries"
	clock := func() time.Time { return time.Date(2026, 12, 7, 17, 0, 0, 0, time.UTC) }
	cipher, err := aes.New(aes.Config{Key: strings.Repeat("3a", 32)})
	if err != nil {
		t.Fatal("could not initialize synthetic journal encryption")
	}
	f := newResourceFixture(t, Config{Database: pool, Encryption: cipher, Clock: clock, Resources: []Resource{ResourceUser, ResourceJournalEntry}})
	owner, ownerID := f.signup("go-journal-owner")
	foreign, otherID := f.signup("go-journal-foreign")
	f.call(401, "GET", entries, "", "")
	f.call(401, "GET", root+"/export/json", "", "")
	f.call(401, "POST", entries, "", `{"body":"go-valid"}`)
	if rejected := f.call(400, "POST", entries, "", `{"body":""}`); !strings.Contains(rejected.Body.String(), `"field":"body"`) {
		t.Fatal("invalid journal body did not return its validation error before authorization")
	}
	if response := f.call(400, "POST", entries, owner, `{"body":"","tags":[]}`); !strings.Contains(response.Body.String(), `"field":"body"`) {
		t.Fatal("invalid journal body did not identify its field")
	}
	f.call(400, "POST", entries, owner, `{"body":"Go entry","mood":"go-forged"}`)
	f.call(400, "POST", entries, owner, `{"body":"Go entry","tags":null}`)
	f.call(400, "POST", entries, owner, `{"body":"Go entry","written_at":"go-invalid-date"}`)
	invalid := f.call(400, "POST", entries, owner, `{"mood":"go-other","title":null,"body":"","tags":[null,""],"prompt_id":"go-invalid","written_at":17}`)
	var failure struct {
		Error  string             `json:"error"`
		Issues []validation.Issue `json:"errors"`
	}
	expectedIssues := []validation.Issue{
		{Field: "mood", Code: "invalid_value", Message: `Invalid option: expected one of "radiant"|"good"|"neutral"|"low"|"struggling"`},
		{Field: "title", Code: "invalid_type", Message: "Invalid input: expected string, received null"},
		{Field: "body", Code: "too_small", Message: "Too small: expected string to have >=1 characters"},
		{Field: "tags.0", Code: "invalid_type", Message: "Invalid input: expected string, received null"},
		{Field: "tags.1", Code: "too_small", Message: "Too small: expected string to have >=1 characters"},
		{Field: "prompt_id", Code: "invalid_format", Message: "Invalid UUID"},
		{Field: "written_at", Code: "invalid_type", Message: "Invalid input: expected string, received number"},
	}
	if json.Unmarshal(invalid.Body.Bytes(), &failure) != nil || failure.Error != "Validation failed" || !slices.Equal(failure.Issues, expectedIssues) {
		t.Fatalf("journal validation changed its envelope: %s", invalid.Body.String())
	}
	f.call(400, "POST", entries, owner, `{"Body":"Go entry"}`)
	f.call(400, "POST", entries, owner, `false`)
	read := func(response *httptest.ResponseRecorder) journal.Entry {
		t.Helper()
		var result journal.Entry
		if json.Unmarshal(response.Body.Bytes(), &result) != nil || !isID(result.ID) || result.Date == "" {
			t.Fatal("journal entry did not have its wire identity and date")
		}
		return result
	}
	first := read(f.call(201, "POST", entries, owner, `{"title":"Go notes, \"quoted\"","body":"Go first\n\nprivate line",`+
		`"written_at":"2026-12-06T09:00:00+02:00","mood":"radiant","tags":["go-study","go-review"],"user_id":"`+otherID+`"}`))
	second := read(f.call(201, "POST", entries, owner, `{"body":"Go second entry","written_at":"2026-12-05"}`))
	other := read(f.call(201, "POST", entries, foreign, `{"body":"go-foreign-only-opaque-content","mood":"low"}`))
	for _, check := range []struct {
		query string
		count int
	}{{"limit=0x1", 1}, {"limit=1&limit=2", 2}} {
		var entriesList []journal.Entry
		body := f.call(200, "GET", entries+"?"+check.query, owner, "").Body.Bytes()
		if json.Unmarshal(body, &entriesList) != nil || len(entriesList) != check.count {
			t.Fatalf("journal limit %s did not follow the public numeric coercion", check.query)
		}
	}
	if first.Date != "2026-12-06T07:00:00.000Z" || first.Mood != journal.Radiant || first.Preview != "Go first private line" ||
		first.WordCount != 4 || first.Body != "Go first\n\nprivate line" || first.Prompt != nil || first.AIThemes == nil ||
		second.Mood != journal.Neutral || second.Tags == nil {
		t.Fatal("journal response lost its decrypted body, UTC date, defaults or preview")
	}
	raw, err := pool.Query(t.Context(), `SELECT "body","body_encrypted","user_id" FROM "journal_entries" WHERE "id"=$1`, first.ID)
	if err != nil || len(raw.Values) != 1 || raw.Values[0][0] != nil || raw.Values[0][1] == nil {
		t.Fatal("protected journal entry persisted plaintext or lacked ciphertext")
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	service := journal.New(store, cipher, clock)
	stored, err := store.FindByID(t.Context(), "journal_entries", first.ID)
	if err != nil || stored == nil {
		t.Fatal("could not read the scoped journal fixture")
	}
	decrypted, err := service.DecryptIfNeeded(ownerID, stored)
	if err != nil || decrypted != first.Body {
		t.Fatal("direct journal decryption did not authenticate the owner's body")
	}
	shaped, err := service.ShapeEntry(t.Context(), ownerID, stored, decrypted)
	if err != nil || shaped.ID != first.ID || shaped.Mood != first.Mood || shaped.Preview != first.Preview || !slices.Equal(shaped.Tags, first.Tags) {
		t.Fatal("direct journal shaping diverged from the authenticated HTTP representation")
	}
	if _, err := service.DecryptIfNeeded(otherID, stored); !errors.Is(err, journal.ErrNotFound) {
		t.Fatal("direct decryption did not enforce owner scope")
	}
	if _, err := service.ShapeEntry(t.Context(), otherID, stored, "go-foreign-body"); !errors.Is(err, journal.ErrNotFound) {
		t.Fatal("direct journal shaping did not enforce owner scope")
	}
	foreignStored, err := store.FindByID(t.Context(), "journal_entries", other.ID)
	if err != nil || foreignStored["mood_id"] == nil {
		t.Fatal("could not set up the foreign mood fixture")
	}
	stored["mood_id"] = foreignStored["mood_id"]
	shaped, err = service.ShapeEntry(t.Context(), ownerID, stored, decrypted)
	if err != nil || shaped.Mood != journal.Neutral {
		t.Fatal("direct journal shaping disclosed another owner's mood")
	}
	limited, err := service.ExportEntries(t.Context(), ownerID, 1)
	if err != nil || len(limited) != 1 || limited[0].ID != first.ID || limited[0].Body != first.Body {
		t.Fatal("direct journal export did not honor the owner and limit")
	}
	all, err := service.ExportEntries(t.Context(), ownerID, 0)
	if err != nil || len(all) != 2 || all[0].ID != first.ID || all[1].ID != second.ID {
		t.Fatal("direct journal export did not preserve owner scope and date order")
	}
	withoutEncryption := journal.New(store, nil, clock)
	if _, err := withoutEncryption.Read(t.Context(), ownerID, first.ID); !errors.Is(err, journal.ErrEncryption) {
		t.Fatal("missing encryption provider did not fail closed on a protected row")
	}
	if _, err := withoutEncryption.DecryptIfNeeded(ownerID, stored); !errors.Is(err, journal.ErrEncryption) {
		t.Fatal("direct journal decryption returned a protected body without the bond")
	}
	path := entries + "/" + first.ID
	f.call(404, "GET", path, foreign, "")
	f.call(404, "PUT", path, foreign, `{"title":"Go forged"}`)
	f.call(404, "DELETE", path, foreign, "")
	var list []journal.Entry
	if json.Unmarshal(f.call(200, "GET", entries+"?limit=1", owner, "").Body.Bytes(), &list) != nil || len(list) != 1 || list[0].ID != first.ID {
		t.Fatal("owner entry list lost private scope, order or limit")
	}
	if body := f.call(200, "GET", root+"/streak", owner, "").Body.String(); !strings.Contains(body, `"streak":2`) {
		t.Fatal("UTC streak did not count consecutive days ending yesterday")
	}
	edited := read(f.call(200, "PUT", path, owner, `{"mood":"good","tags":[],"title":"Go updated","written_at":"2026-01-01","body":"Go revised"}`))
	if edited.Date != first.Date || edited.Mood != journal.Good || edited.Body != "Go revised" || edited.WordCount != 2 || edited.Tags == nil || len(edited.Tags) != 0 {
		t.Fatal("journal update lost the immutable written date or its nullable fields")
	}
	codes := make(chan int, 2)
	gate := make(chan struct{})
	attempt := func(body string) {
		<-gate
		request := httptest.NewRequest(http.MethodPost, entries, strings.NewReader(body))
		request.Header.Set("Authorization", "Bearer "+owner)
		request.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		f.runtime.ServeHTTP(response, request)
		codes <- response.Code
	}
	go attempt(`{"title":"go-quote, \"two\"","body":"Go daily one\nNew line","mood":"good","tags":["go-study"]}`)
	go attempt(`{"body":"Go daily two","mood":"neutral"}`)
	close(gate)
	left, right := <-codes, <-codes
	if left != 201 || right != 201 {
		t.Fatalf("concurrent journal creation returned HTTP %d and %d", left, right)
	}
	moods, err := pool.Query(t.Context(), `SELECT "id" FROM "mood_entries" WHERE "user_id"=$1`, ownerID)
	if err != nil || len(moods.Values) != 1 {
		t.Fatal("concurrent same-day writes did not reuse the owner's mood entry")
	}
	if body := f.call(200, "GET", root+"/streak", owner, "").Body.String(); !strings.Contains(body, `"streak":3`) {
		t.Fatal("multiple entries in a UTC day counted more than once")
	}
	f.call(400, "GET", root+"/export/pdf", owner, "")
	for format, content := range map[string]string{"JSON": "application/json", "csv": "text/csv", "txt": "text/plain"} {
		response := f.call(200, "GET", root+"/export/"+format, owner, "")
		if response.Header().Get("Content-Type") != content+"; charset=utf-8" || response.Header().Get("Content-Disposition") !=
			`attachment; filename="journal-2026-12-07.`+strings.ToLower(format)+`"` || response.Header().Get("Cache-Control") != "no-store" ||
			strings.Contains(response.Body.String(), "go-foreign-only-opaque-content") || !strings.Contains(response.Body.String(), "Go revised") {
			t.Fatalf("private %s download lost headers, owner scope, or decrypted content", format)
		}
		switch format {
		case "JSON":
			var data struct {
				ExportedAt string                 `json:"exported_at"`
				Records    []journal.ExportRecord `json:"records"`
			}
			if json.Unmarshal(response.Body.Bytes(), &data) != nil || data.ExportedAt != "2026-12-07T17:00:00.000Z" || len(data.Records) != 4 {
				t.Fatal("journal JSON export changed its envelope")
			}
		case "csv":
			if !strings.HasPrefix(response.Body.String(), "id,date,title,mood,tags,word_count,body\n") ||
				!strings.Contains(response.Body.String(), `"go-quote, ""two"""`) ||
				!strings.Contains(response.Body.String(), "\"Go daily one\nNew line\"") {
				t.Fatal("journal CSV did not escape multiline content, commas, and double quotes")
			}
		case "txt":
			if !strings.HasPrefix(response.Body.String(), "Journal export — 2026-12-07T17:00:00.000Z\n\n# ") ||
				!strings.Contains(response.Body.String(), "Tags: go-study") {
				t.Fatal("journal text export changed its heading or tags")
			}
		}
	}
	legacy := randomID()
	if _, err := pool.Exec(t.Context(), `INSERT INTO "journal_entries" ("id","user_id","title","body","body_encrypted")
		VALUES ($1,$2,'Go legacy title','Go legacy fallback','invalid-old-ciphertext')`, legacy, ownerID); err != nil {
		t.Fatal("could not create pre-existing dual-format journal row")
	}
	if older := read(f.call(200, "GET", entries+"/"+legacy, owner, "")); older.Body != "Go legacy fallback" {
		t.Fatal("legacy plaintext fallback became unavailable")
	}
	var replacement journal.Input
	if json.Unmarshal([]byte(`{"body":"Go replacement"}`), &replacement) != nil {
		t.Fatal("invalid fixture update")
	}
	if _, err := withoutEncryption.Update(t.Context(), ownerID, first.ID, replacement); !errors.Is(err, journal.ErrEncryption) {
		t.Fatal("editing with missing encryption downgraded a protected entry")
	}
	plain, err := withoutEncryption.Create(t.Context(), ownerID, replacement)
	if err != nil || plain.Body != "Go replacement" || plain.Mood != journal.Neutral {
		t.Fatal("the plaintext compatibility configuration did not create an entry")
	}
	if newlyReadable := read(f.call(200, "GET", entries+"/"+plain.ID, owner, "")); newlyReadable.Body != plain.Body {
		t.Fatal("encrypted configuration could not read an entry created before encryption")
	}
	f.call(204, "DELETE", path, owner, "")
	f.call(404, "GET", path, owner, "")
}
