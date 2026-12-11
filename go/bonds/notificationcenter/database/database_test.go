package database

import (
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	center "github.com/molecule-dev/molecule/go/core/notificationcenter"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestSQLiteLegacyNotificationCenterLive(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-notification-legacy.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite legacy notifications")
	}
	legacyNotificationCenter(t, pool)
}

func TestPostgreSQLLegacyNotificationCenterLive(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL legacy notifications")
	}
	legacyNotificationCenter(t, pool)
}

func legacyNotificationCenter(t *testing.T, pool database.Pool) {
	t.Helper()
	defer pool.Close()
	ctx := t.Context()
	for _, sql := range []string{
		`CREATE TABLE go_notifications (id TEXT NOT NULL PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL,
			title TEXT NOT NULL, body TEXT NOT NULL, read BOOLEAN NOT NULL DEFAULT FALSE, data TEXT, channels TEXT, created_at TIMESTAMPTZ NOT NULL)`,
		`CREATE TABLE go_preferences (id TEXT NOT NULL PRIMARY KEY, user_id TEXT NOT NULL UNIQUE,
			email BOOLEAN NOT NULL, push BOOLEAN NOT NULL, sms BOOLEAN NOT NULL, channels TEXT)`,
		`INSERT INTO go_notifications (id, user_id, type, title, body, data, created_at) VALUES
			('5cfe1ef5-d16d-4e5a-8ffd-0b53ec15d270', 'go-legacy-owner', 'go-legacy', 'go-legacy-title', 'go-legacy-body', 'unreadable-json', CURRENT_TIMESTAMP)`,
	} {
		if _, err := pool.Exec(ctx, sql); err != nil {
			t.Fatalf("could not seed the TypeScript-compatible schema: %v", err)
		}
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	config := Config{Table: "go_notifications", PreferencesTable: "go_preferences", Store: store}
	direct, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	provider, err := Open(ctx, pool, config)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []*Provider{direct, provider} {
		item, err := p.Send(ctx, "go-legacy-owner", center.Create{Type: "go-fixture", Title: "go-title", Body: "go-body",
			Data: map[string]any{"go-visible": true}, Channels: []center.Channel{center.InApp}})
		if err != nil || item.UserID != "go-legacy-owner" || item.ID == "" || item.Data["go-visible"] != true {
			t.Fatalf("legacy layout could not accept a Go notification: %v", err)
		}
		if removed, err := p.Delete(ctx, "go-unrelated-owner", item.ID); err != nil || removed {
			t.Fatal("notification deletion escaped the trusted owner scope")
		}
	}
	if page, err := provider.GetAll(ctx, "go-legacy-owner", center.Query{LimitSet: true, Offset: 1}); err != nil ||
		page.Total != 3 || page.Limit != 0 || page.Offset != 1 || page.Items == nil || len(page.Items) != 0 {
		t.Fatal("an explicit empty page lost its owner total or pagination")
	}
	if page, err := provider.GetAll(ctx, "go-legacy-owner", center.Query{Type: "go-legacy"}); err != nil ||
		len(page.Items) != 1 || page.Items[0].Data != nil || page.Items[0].Title != "go-legacy-title" {
		t.Fatal("old malformed JSON prevented reading the existing notification")
	}
	enabled, disabled := true, false
	if err := direct.SetPreferences(ctx, "go-legacy-owner", center.PreferencesPatch{Email: &disabled}); err != nil {
		t.Fatal(err)
	}
	if err := provider.SetPreferences(ctx, "go-legacy-owner", center.PreferencesPatch{SMS: &enabled, Channels: map[string]bool{"go-channel": true}}); err != nil {
		t.Fatal(err)
	}
	preferences, err := direct.GetPreferences(ctx, "go-legacy-owner")
	if err != nil || preferences.Email || !preferences.Push || !preferences.SMS || !preferences.Channels["go-channel"] {
		t.Fatal("partial preference writes lost defaults or prior values in a legacy table")
	}
}
