package sqlite_test

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
)

func TestSQLiteValueRoundTrip(t *testing.T) {
	ctx := t.Context()
	p, err := sqlite.OpenConfig(ctx, sqlite.Config{Path: filepath.Join(t.TempDir(), "go-database-values.sqlite")})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if _, err := p.Exec(ctx, `CREATE TABLE typed_values (
		id INTEGER PRIMARY KEY, enabled BOOLEAN, settings JSONB, flags JSON, payload BLOB, raw TEXT
	)`); err != nil {
		t.Fatal(err)
	}
	payload := []byte{0, 1, 254, 255}
	settings := map[string]any{"count": float64(3), "active": true}
	store := p.DataStore()
	row, err := store.Create(ctx, "typed_values", database.Record{
		"enabled": 2, "settings": settings, "flags": []string{"alpha", "beta"},
		"payload": payload, "raw": json.RawMessage(`{"active":true}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	if row.Data["id"] != int64(1) || row.Data["enabled"] != true || !reflect.DeepEqual(row.Data["settings"], settings) ||
		!reflect.DeepEqual(row.Data["flags"], []any{"alpha", "beta"}) || !reflect.DeepEqual(row.Data["payload"], payload) || row.Data["raw"] != `{"active":true}` {
		t.Fatal("SQLite failed to round-trip typed columns or changed a non-JSON column")
	}
	if _, err := p.Exec(ctx, `INSERT INTO typed_values (enabled, settings) VALUES (0, 'legacy')`); err != nil {
		t.Fatal(err)
	}
	result, err := p.Query(ctx, `SELECT enabled, settings, 'false' FROM typed_values WHERE id = 2`)
	if err != nil || !reflect.DeepEqual(result.Values, [][]any{{false, "legacy", "false"}}) {
		t.Fatal("SQLite changed an expression or an incompatible stored value")
	}
	if _, err := p.Exec(ctx, `INSERT INTO typed_values (settings) VALUES ($1)`, json.RawMessage(`invalid`)); !errors.Is(err, sqlite.ErrBind) {
		t.Fatal("invalid raw JSON must fail safely during binding")
	}
}
