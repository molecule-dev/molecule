package resource_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestSQLiteBaseResourceCRUD(t *testing.T) {
	pool, err := sqlite.OpenConfig(t.Context(), sqlite.Config{Path: filepath.Join(t.TempDir(), "go-resource.sqlite")})
	if err != nil {
		t.Fatal("could not open isolated SQLite pool")
	}
	t.Cleanup(func() { _ = pool.Close() })
	testBaseResourceCRUD(t, pool, http.StatusBadRequest)
}

func TestPostgreSQLBaseResourceCRUD(t *testing.T) {
	pool, err := postgresql.OpenConfig(t.Context(), postgresql.Config{URL: dbtest.PostgreSQLURL(t)})
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL pool")
	}
	t.Cleanup(func() { _ = pool.Close() })
	testBaseResourceCRUD(t, pool, http.StatusOK)
}

func testBaseResourceCRUD(t *testing.T, pool interface {
	database.Pool
	database.Stores
}, fractionalLimitStatus int) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), `CREATE TABLE go_entries (id UUID PRIMARY KEY, label TEXT NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL)`); err != nil {
		t.Fatal("could not create disposable resource table")
	}
	validate := func(values database.Record) (database.Record, []validation.Issue) {
		if label, ok := values["label"].(string); ok && label != "" {
			return database.Record{"label": label}, nil
		}
		return nil, []validation.Issue{{Field: "label", Message: "Required"}}
	}
	now := time.Date(2026, 1, 7, 9, 30, 0, int(640*time.Millisecond), time.UTC)
	crud, err := resource.NewCRUD(pool.DataStore(), resource.CRUDConfig{
		Name: "Entry", Table: "go_entries", ValidateCreate: validate, ValidateUpdate: validate,
		Clock: func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	serve := func(handler resource.Handler) http.Handler {
		return resource.CreateRequestHandler(handler, resource.HandlerOptions{})(nil)
	}
	mutate := func(operation func(*http.Request, database.Record) resource.Response) http.Handler {
		return serve(func(r *http.Request) (*resource.Response, error) {
			var data database.Record
			if err := json.NewDecoder(r.Body).Decode(&data); err != nil {
				return nil, err
			}
			response := operation(r, data)
			return &response, nil
		})
	}
	router := chi.NewRouter()
	router.Method(http.MethodPost, "/entries", mutate(func(r *http.Request, data database.Record) resource.Response {
		return crud.Create(r.Context(), "", data)
	}))
	router.Method(http.MethodPut, "/entries/{id}", mutate(func(r *http.Request, data database.Record) resource.Response {
		return crud.Update(r.Context(), resource.ParamID(r, ""), data)
	}))
	router.Method(http.MethodGet, "/entries/{id}", serve(func(r *http.Request) (*resource.Response, error) {
		response := crud.Read(r.Context(), resource.ParamID(r, ""), nil)
		return &response, nil
	}))
	router.Method(http.MethodDelete, "/entries/{id}", serve(func(r *http.Request) (*resource.Response, error) {
		response := crud.Delete(r.Context(), resource.ParamID(r, ""))
		return &response, nil
	}))
	router.Method(http.MethodGet, "/entries", serve(func(r *http.Request) (*resource.Response, error) {
		response := crud.Query(r.Context(), r.URL.Query())
		return &response, nil
	}))
	request := func(method, path, payload string, status int) []byte {
		t.Helper()
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest(method, path, strings.NewReader(payload)))
		if response.Code != status {
			t.Fatalf("%s %s returned %d, expected %d: %s", method, path, response.Code, status, response.Body.String())
		}
		return response.Body.Bytes()
	}
	decode := func(payload []byte) database.Record {
		t.Helper()
		var wire struct{ Props database.Record }
		if err := json.Unmarshal(payload, &wire); err != nil || wire.Props == nil {
			t.Fatalf("invalid resource envelope: %s", payload)
		}
		return wire.Props
	}
	bad := request(http.MethodPost, "/entries", `{"extra":"go-discard"}`, 400)
	if string(bad) != `{"error":"Error: Entry.label: Required","errorKey":"resource.error.unknownError"}` {
		t.Fatalf("invalid validation response: %s", bad)
	}
	created := decode(request(http.MethodPost, "/entries", `{"id":"go-forged","label":"go-first","createdAt":"2000-01-01","extra":"go-discard"}`, 201))
	id, _ := created["id"].(string)
	if len(id) != 36 || created["createdAt"] != "2026-01-07T09:30:00.640Z" || created["updatedAt"] != created["createdAt"] || created["extra"] != nil {
		t.Fatal("the create response did not enforce server metadata and validated fields")
	}
	now = now.Add(10 * time.Second)
	updated := decode(request(http.MethodPut, "/entries/"+id, `{"id":"go-forged","createdAt":"2000-01-01","updatedAt":"2000-01-01","label":"go-edited"}`, 200))
	if updated["label"] != "go-edited" || len(updated) != 2 || updated["updatedAt"] != "2026-01-07T09:30:10.640Z" {
		t.Fatal("the update response did not return the validated patch and server timestamp")
	}
	read := decode(request(http.MethodGet, "/entries/"+id, "", 200))
	if read["createdAt"] != created["createdAt"] || read["updatedAt"] != updated["updatedAt"] || read["label"] != "go-edited" {
		t.Fatal("the read response did not preserve stored metadata and field edits")
	}
	now = now.Add(10 * time.Second)
	request(http.MethodPost, "/entries", `{"label":"go-second"}`, 201)
	query := request(http.MethodGet, "/entries?orderBy=updatedAt&orderDirection=asc&before[createdAt]=2026-01-07T09:30:20.640Z&limit=1", "", 200)
	var rows []database.Record
	if err := json.Unmarshal(query, &rows); err != nil || len(rows) != 1 || rows[0]["id"] != id || rows[0]["label"] != "go-edited" {
		t.Fatalf("query did not match the strict timestamp filter: %s", query)
	}
	request(http.MethodGet, "/entries?orderBy=label", "", 400)
	request(http.MethodGet, "/entries?limit=1&limit=2", "", 400)
	request(http.MethodGet, "/entries?limit=1.5", "", fractionalLimitStatus)
	if deleted := decode(request(http.MethodDelete, "/entries/"+id, "", 200)); len(deleted) != 1 || deleted["id"] != id {
		t.Fatal("delete did not return the deleted identity")
	}
	request(http.MethodGet, "/entries/"+id, "", 404)
	request(http.MethodDelete, "/entries/"+id, "", 404)
}
