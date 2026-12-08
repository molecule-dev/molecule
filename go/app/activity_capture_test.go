package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"path/filepath"
	"strings"
	"testing"

	httpactivity "github.com/molecule-dev/molecule/go/bonds/activity/http"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/core/activity"
)

func TestActivityCaptureRoutesPasswordResetEmail(t *testing.T) {
	recorded := make(chan activity.Event, 1)
	sink := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var event activity.Event
		if err := json.NewDecoder(r.Body).Decode(&event); err != nil || r.Header.Get("Authorization") != "Bearer go-activity-fixture" {
			t.Error("application did not send a scoped activity event")
		}
		select {
		case recorded <- event:
		default:
			t.Error("application recorded a duplicate reset email")
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer sink.Close()
	t.Setenv(httpactivity.URLKey, sink.URL)
	t.Setenv(httpactivity.TokenKey, "go-activity-fixture")
	t.Setenv(httpactivity.AppIDKey, "go-reset-fixture")
	t.Setenv("MOLECULE_ACTIVITY_MODE", "sandbox")
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-activity.sqlite"))
	if err != nil {
		t.Fatal("could not prepare isolated SQLite email fixture")
	}
	outbox := new(capture.Provider)
	application, err := New(t.Context(), Config{
		Database: pool, Emails: outbox, EmailFrom: mail.Address{Address: "go-reset@example.invalid"},
		JWTSecret: strings.Repeat("x", 40), Resources: []Resource{ResourceUser},
	})
	if err != nil {
		_ = pool.Close()
		t.Fatal(err)
	}
	defer application.Close()
	request := func(path, body string, status int) {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		application.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("activity fixture route %s returned %d, want %d", path, w.Code, status)
		}
	}
	request("/api/users", `{"username":"go-activity-user","email":"go-user@example.invalid","password":"go-activity-fixture-credential"}`, http.StatusCreated)
	request("/api/users/forgot-password", `{"email":"go-user@example.invalid"}`, http.StatusOK)
	select {
	case event := <-recorded:
		if event.Type != activity.Email || event.Status != activity.Captured || event.Payload != nil || event.Recipient != "" {
			t.Fatal("password reset activity did not preserve capture-only credential handling")
		}
	default:
		t.Fatal("password reset used the unwrapped email transport")
	}
	if len(outbox.Messages()) != 0 {
		t.Fatal("an intercepted reset email reached the configured mail transport")
	}
}
