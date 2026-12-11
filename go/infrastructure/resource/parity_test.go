package resource_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type captureLog struct {
	entries []struct {
		level   logger.Level
		message string
		fields  []logger.Field
	}
}

func (l *captureLog) Log(_ context.Context, level logger.Level, message string, fields ...logger.Field) {
	l.entries = append(l.entries, struct {
		level   logger.Level
		message string
		fields  []logger.Field
	}{level: level, message: message, fields: append([]logger.Field(nil), fields...)})
}

type failingRateLimiter struct{ err error }

func (f failingRateLimiter) Check(context.Context, string) (ratelimit.Result, error) {
	return ratelimit.Result{}, f.err
}
func (f failingRateLimiter) Consume(context.Context, string, int64, ratelimit.Override) (ratelimit.Result, error) {
	return ratelimit.Result{}, f.err
}
func (f failingRateLimiter) Reset(context.Context, string) error                 { return f.err }
func (f failingRateLimiter) GetRemaining(context.Context, string) (int64, error) { return 0, f.err }
func (f failingRateLimiter) Refund(context.Context, string, int64) error         { return f.err }
func (f failingRateLimiter) Configure(ratelimit.Options) error                   { return f.err }

type statusError struct {
	code int
	msg  string
}

func (e statusError) Error() string   { return e.msg }
func (e statusError) StatusCode() int { return e.code }

type failingStore struct {
	database.DataStore
	createErr error
	updateErr error
	deleteErr error
	findErr   error
	findCalls int
}

func (s *failingStore) Create(ctx context.Context, table string, data database.Record) (database.Mutation, error) {
	if s.createErr != nil {
		return database.Mutation{}, s.createErr
	}
	return s.DataStore.Create(ctx, table, data)
}

func (s *failingStore) FindByID(ctx context.Context, table string, id any) (database.Record, error) {
	s.findCalls++
	if s.findErr != nil {
		return nil, s.findErr
	}
	return s.DataStore.FindByID(ctx, table, id)
}

func (s *failingStore) UpdateByID(ctx context.Context, table string, id any, data database.Record) (database.Mutation, error) {
	if s.updateErr != nil {
		return database.Mutation{}, s.updateErr
	}
	return s.DataStore.UpdateByID(ctx, table, id, data)
}

func (s *failingStore) DeleteByID(ctx context.Context, table string, id any) (database.Mutation, error) {
	if s.deleteErr != nil {
		return database.Mutation{}, s.deleteErr
	}
	return s.DataStore.DeleteByID(ctx, table, id)
}

func TestResourceRouteHelperParity(t *testing.T) {
	provider := i18n.NewMemory("en")
	provider.Add("fr", map[string]string{
		"resource.error.unauthorized": "Non autorise.",
		"resource.error.notFound":     "Introuvable.",
		"resource.error.forbidden":    "Interdit.",
	})
	translate := httpmiddleware.TranslateErrors(provider)

	// RequireUser returns 401 without errorKey matching TS requireUser, and translates.
	t.Run("RequireUser", func(t *testing.T) {
		var gotID string
		var gotOK bool
		handler := translate(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotID, gotOK = resource.RequireUser(w, r, func(req *http.Request) string {
				return req.Header.Get("X-User")
			})
			if gotOK {
				w.WriteHeader(http.StatusNoContent)
			}
		}))
		req := httptest.NewRequest(http.MethodGet, "/items", nil)
		req.Header.Set("Accept-Language", "fr")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if gotOK || rec.Code != http.StatusUnauthorized || rec.Body.String() != `{"error":"Non autorise."}` {
			t.Fatalf("unexpected RequireUser anonymous response: ok=%v code=%d body=%s", gotOK, rec.Code, rec.Body.String())
		}
		req = httptest.NewRequest(http.MethodGet, "/items", nil)
		req.Header.Set("X-User", "user-42")
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if !gotOK || gotID != "user-42" || rec.Code != http.StatusNoContent {
			t.Fatalf("unexpected RequireUser authenticated response: ok=%v id=%q code=%d", gotOK, gotID, rec.Code)
		}
	})

	t.Run("ValidateParamID", func(t *testing.T) {
		if id, issues := resource.ValidateParamID("item-1"); len(issues) != 0 || id != "item-1" {
			t.Fatalf("valid param ID rejected: id=%q issues=%v", id, issues)
		}
		if id, issues := resource.ValidateParamID(""); id != "" || len(issues) != 1 || issues[0].Field != "id" {
			t.Fatalf("empty param ID accepted: id=%q issues=%v", id, issues)
		}
	})

	t.Run("SendHelpers", func(t *testing.T) {
		cases := []struct {
			name   string
			lang   string
			invoke func(http.ResponseWriter, *http.Request)
			status int
			body   string
		}{
			{
				name:   "SendUnauthorized",
				lang:   "fr",
				invoke: func(w http.ResponseWriter, _ *http.Request) { resource.SendUnauthorized(w) },
				status: http.StatusUnauthorized,
				body:   `{"error":"Non autorise.","errorKey":"resource.error.unauthorized"}`,
			},
			{
				name:   "SendNotFound default",
				lang:   "fr",
				invoke: func(w http.ResponseWriter, _ *http.Request) { resource.SendNotFound(w, "", "") },
				status: http.StatusNotFound,
				body:   `{"error":"Introuvable.","errorKey":"resource.error.notFound"}`,
			},
			{
				name: "SendNotFound custom",
				invoke: func(w http.ResponseWriter, _ *http.Request) {
					resource.SendNotFound(w, "item.error.missing", "Item missing.")
				},
				status: http.StatusNotFound,
				body:   `{"error":"Item missing.","errorKey":"item.error.missing"}`,
			},
			{
				name:   "SendForbidden default",
				lang:   "fr",
				invoke: func(w http.ResponseWriter, _ *http.Request) { resource.SendForbidden(w, "", "") },
				status: http.StatusForbidden,
				body:   `{"error":"Interdit.","errorKey":"resource.error.forbidden"}`,
			},
			{
				name: "SendValidationError",
				invoke: func(w http.ResponseWriter, _ *http.Request) {
					resource.SendValidationError(w, "item.error.validationFailed", []validation.Issue{
						{Field: "name", Message: "Required"},
						{Field: "count", Message: "Must be positive"},
					})
				},
				status: http.StatusBadRequest,
				body:   `{"error":"name: Required, count: Must be positive","errorKey":"item.error.validationFailed"}`,
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				req := httptest.NewRequest(http.MethodGet, "/test", nil)
				if tc.lang != "" {
					req.Header.Set("Accept-Language", tc.lang)
				}
				rec := httptest.NewRecorder()
				translate(http.HandlerFunc(tc.invoke)).ServeHTTP(rec, req)
				if rec.Code != tc.status || rec.Body.String() != tc.body {
					t.Fatalf("got %d %s, want %d %s", rec.Code, rec.Body.String(), tc.status, tc.body)
				}
			})
		}
	})

	t.Run("SendServerError and WriteRespondError", func(t *testing.T) {
		log := new(captureLog)
		req := httptest.NewRequest(http.MethodPost, "/test", nil)
		rec := httptest.NewRecorder()
		resource.SendServerError(rec, req, log, "item.error.failed", "Failed to save.", errors.New("boom"), logger.Field{Key: "id", Value: "123"})
		if rec.Code != http.StatusInternalServerError || rec.Body.String() != `{"error":"Failed to save.","errorKey":"item.error.failed"}` {
			t.Fatalf("unexpected SendServerError response: %d %s", rec.Code, rec.Body.String())
		}
		if len(log.entries) != 1 || log.entries[0].level != logger.Error || log.entries[0].message != "Failed to save." {
			t.Fatalf("SendServerError did not log error: %+v", log.entries)
		}

		rec = httptest.NewRecorder()
		resource.WriteRespondError(rec, req, log, expectedResourceFailure{}, resource.ErrorFallback{Status: 500, Message: "Fallback.", ErrorKey: "fallback"})
		if rec.Code != 503 || rec.Body.String() != `{"error":"Public message.","errorKey":"config.notConfigured"}` {
			t.Fatalf("WriteRespondError did not preserve tagged error: %d %s", rec.Code, rec.Body.String())
		}
	})
}

func TestResourceSchemaAndCRUDParity(t *testing.T) {
	t.Run("Schema helpers", func(t *testing.T) {
		schema := func(input any) (string, []validation.Issue) {
			s, ok := input.(string)
			if !ok || s == "" {
				return "", []validation.Issue{{Field: "title", Code: "invalid_type", Message: "Expected non-empty string"}}
			}
			return s, nil
		}
		if got, err := resource.Validate(schema, "ok"); err != nil || got != "ok" {
			t.Fatalf("Validate failed on valid input: %q %v", got, err)
		}
		if _, err := resource.Validate(schema, 42); err == nil || err.Error() != "Validation failed: title: Expected non-empty string" {
			t.Fatalf("Validate error mismatch: %v", err)
		}
		if got, issues := resource.SafeParse(schema, "hello"); len(issues) != 0 || got != "hello" {
			t.Fatalf("SafeParse valid mismatch: %q %v", got, issues)
		}
		if _, issues := resource.SafeParse(schema, ""); len(issues) != 1 || issues[0].Field != "title" {
			t.Fatalf("SafeParse invalid mismatch: %v", issues)
		}

		partial, issues := resource.ValidateBasePropsPartial(database.Record{"updatedAt": "2026-01-07T09:30:10.000Z", "extra": "ignored"})
		if len(issues) != 0 || len(partial) != 1 || partial["updatedAt"] != "2026-01-07T09:30:10.000Z" {
			t.Fatalf("ValidateBasePropsPartial valid mismatch: %v %v", partial, issues)
		}
		if _, issues := resource.ValidateBasePropsPartial(database.Record{"id": "not-a-uuid", "createdAt": 123}); len(issues) != 2 {
			t.Fatalf("ValidateBasePropsPartial invalid mismatch: %v", issues)
		}

		picked := resource.PickRecord(database.Record{"a": 1, "b": 2, "c": 3}, "a", "c", "missing")
		if len(picked) != 2 || picked["a"] != 1 || picked["c"] != 3 {
			t.Fatalf("PickRecord mismatch: %v", picked)
		}
	})

	t.Run("CRUD edge cases", func(t *testing.T) {
		pool, err := sqlite.OpenConfig(t.Context(), sqlite.Config{Path: filepath.Join(t.TempDir(), "crud-parity.sqlite")})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = pool.Close() })
		if _, err := pool.Exec(t.Context(), `CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL)`); err != nil {
			t.Fatal(err)
		}

		store := &failingStore{DataStore: pool.DataStore()}
		log := new(captureLog)
		tr := i18n.NewMemory("en")
		tr.Add("en", map[string]string{
			"resource.error.unableToCreate": "Cannot create {{name}}.",
			"resource.error.unableToUpdate": "Cannot update {{name}}.",
			"resource.error.unableToDelete": "Cannot delete {{name}}.",
		})
		now := time.Date(2026, 2, 1, 10, 0, 0, 0, time.UTC)
		validate := func(values database.Record) (database.Record, []validation.Issue) {
			title, _ := values["title"].(string)
			if title == "" {
				return nil, []validation.Issue{{Field: "title", Message: "Required"}}
			}
			return database.Record{"title": title}, nil
		}
		crud, err := resource.NewCRUD(store, resource.CRUDConfig{
			Name: "Item", Table: "items",
			ValidateCreate: validate, ValidateUpdate: validate,
			Clock: func() time.Time { return now }, Translator: tr, Logger: log,
		})
		if err != nil {
			t.Fatal(err)
		}

		created := crud.Create(t.Context(), "item-1", database.Record{"title": "First"})
		if created.StatusCode != http.StatusCreated {
			t.Fatalf("Create failed: %+v", created)
		}

		// Read with matching pre-loaded authorized record skips DB FindByID.
		callsBefore := store.findCalls
		authRow := database.Record{"id": "item-1", "title": "Cached", "createdAt": now, "updatedAt": now}
		readCached := crud.Read(t.Context(), "item-1", authRow)
		if store.findCalls != callsBefore || readCached.StatusCode != http.StatusOK {
			t.Fatalf("Read with matching authorized record queried DB or failed: calls=%d resp=%+v", store.findCalls-callsBefore, readCached)
		}
		if body := readCached.Body.(map[string]database.Record); body["props"]["title"] != "Cached" {
			t.Fatalf("Read did not return authorized props: %+v", body)
		}

		// Read with mismatched authorized record falls back to DB.
		readFallback := crud.Read(t.Context(), "item-1", database.Record{"id": "other-id", "title": "Wrong"})
		if store.findCalls != callsBefore+1 || readFallback.StatusCode != http.StatusOK {
			t.Fatalf("Read with mismatched authorized record did not fall back to DB: calls=%d resp=%+v", store.findCalls-callsBefore, readFallback)
		}
		if body := readFallback.Body.(map[string]database.Record); body["props"]["title"] != "First" {
			t.Fatalf("Read fallback returned wrong row: %+v", body)
		}

		// Update missing row returns 400 unableToUpdate with translated name.
		missingUpdate := crud.Update(t.Context(), "nonexistent", database.Record{"title": "New"})
		if missingUpdate.StatusCode != http.StatusBadRequest {
			t.Fatalf("Update missing row status=%d, want 400", missingUpdate.StatusCode)
		}
		if body, _ := missingUpdate.Body.(httpmiddleware.ErrorBody); body.Error != "Cannot update Item." || body.ErrorKey != "resource.error.unableToUpdate" {
			t.Fatalf("Update missing row body mismatch: %+v", body)
		}

		// Tagged status code from store error is preserved on Create / Update / Delete.
		store.createErr = statusError{code: http.StatusConflict, msg: "duplicate"}
		conflict := crud.Create(t.Context(), "item-2", database.Record{"title": "Dup"})
		if conflict.StatusCode != http.StatusConflict {
			t.Fatalf("Create did not preserve store status code: %+v", conflict)
		}
		store.createErr = nil

		store.deleteErr = statusError{code: http.StatusServiceUnavailable, msg: "db down"}
		delErr := crud.Delete(t.Context(), "item-1")
		if delErr.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("Delete did not preserve store status code: %+v", delErr)
		}
		store.deleteErr = nil

		// Query with after/before filters and empty array serialization.
		now = now.Add(time.Hour)
		if res := crud.Create(t.Context(), "item-2", database.Record{"title": "Second"}); res.StatusCode != http.StatusCreated {
			t.Fatalf("second Create failed: %+v", res)
		}
		qAfter := crud.Query(t.Context(), url.Values{
			"after[createdAt]": {"2026-02-01T10:00:00.000Z"},
			"orderBy":          {"createdAt"},
			"orderDirection":   {"asc"},
		})
		if qAfter.StatusCode != http.StatusOK {
			t.Fatalf("Query after failed: %+v", qAfter)
		}
		rows := qAfter.Body.([]database.Record)
		if len(rows) != 1 || rows[0]["id"] != "item-2" {
			t.Fatalf("Query after mismatch: %+v", rows)
		}

		qEmpty := crud.Query(t.Context(), url.Values{"after[updatedAt]": {"2099-01-01T00:00:00.000Z"}})
		raw, _ := json.Marshal(qEmpty.Body)
		if qEmpty.StatusCode != http.StatusOK || string(raw) != "[]" {
			t.Fatalf("empty Query should return [], got %d %s", qEmpty.StatusCode, raw)
		}

		qBad := crud.Query(t.Context(), url.Values{"limit": {"0"}, "orderBy": {"title"}, "before": {"not-an-object"}})
		if qBad.StatusCode != http.StatusBadRequest {
			t.Fatalf("invalid Query should return 400, got %+v", qBad)
		}
		if body, _ := qBad.Body.(httpmiddleware.ErrorBody); body.ErrorKey != "resource.error.badRequest" || !strings.Contains(body.Error, "Query.limit") || !strings.Contains(body.Error, "Query.orderBy") || !strings.Contains(body.Error, "Query.before") {
			t.Fatalf("invalid Query error body mismatch: %+v", body)
		}

		if len(log.entries) == 0 {
			t.Fatal("CRUD errors were not forwarded to configured logger")
		}
	})

	t.Run("RateLimitRoute fails open on provider error", func(t *testing.T) {
		registry := new(bond.Registry)
		log := new(captureLog)
		if err := ratelimit.SetProvider(registry, failingRateLimiter{err: errors.New("redis unavailable")}); err != nil {
			t.Fatal(err)
		}
		mw, err := resource.RateLimitRoute(registry, "items:create", nil, log)
		if err != nil {
			t.Fatal(err)
		}
		called := false
		handler := mw(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			called = true
			w.WriteHeader(http.StatusOK)
		}))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/items", nil))
		if !called || rec.Code != http.StatusOK {
			t.Fatalf("RateLimitRoute did not fail open on provider error: called=%v code=%d", called, rec.Code)
		}
		if len(log.entries) != 1 || log.entries[0].level != logger.Error {
			t.Fatalf("RateLimitRoute did not log error on provider failure: %+v", log.entries)
		}
	})
}
