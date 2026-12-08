package sqlite_test

import (
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
)

func TestSQLiteConfiguration(t *testing.T) {
	t.Setenv("SQLITE_PATH", "")
	if got := sqlite.ConfigFromEnvironment().Path; got != "./data/app.db" {
		t.Fatalf("unexpected default SQLite path: %q", got)
	}
	p, err := sqlite.OpenConfig(t.Context(), sqlite.Config{
		Path:               filepath.Join(t.TempDir(), "go-pragma-options.sqlite"),
		DisableWAL:         true,
		DisableForeignKeys: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if got := p.SQLCapabilities()[database.ForeignKeyAction].Support; got != database.SQLUnsupported {
		t.Fatalf("disabled foreign-key enforcement must report unsupported, got %q", got)
	}
	for statement, expected := range map[string]any{"PRAGMA journal_mode": "delete", "PRAGMA foreign_keys": int64(0)} {
		rows, err := p.Query(t.Context(), statement)
		if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != expected {
			t.Fatalf("SQLite ignored the explicit override for %s", statement)
		}
	}
}
