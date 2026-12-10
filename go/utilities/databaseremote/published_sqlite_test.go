package databaseremote

import (
	"bytes"
	"math"
	"path/filepath"
	"testing"
)

func TestPublishedRemoteSQLiteSharesQueryResults(t *testing.T) {
	fixture := publishedDatabaseFixture(t)
	root := t.TempDir()
	input := Connection{Type: SQLite, URL: filepath.Join(root, "go-remote-query-results.sqlite")}
	db, err := Connect(t.Context(), input, Options{SQLiteRoots: []string{root}})
	if err != nil {
		t.Fatal("could not open the isolated SQLite database from Go")
	}
	defer db.Disconnect()
	const read = `SELECT id, flag, active, amount, notes, payload, bytes, storage_text, updated_at, length(flag) AS label_length FROM go_remote_results WHERE id > ? ORDER BY id`
	for _, statement := range []string{
		`CREATE TABLE go_remote_results (id INTEGER PRIMARY KEY, flag VARCHAR(30), active BOOLEAN, amount REAL, notes TEXT, payload TEXT, bytes BLOB, storage_text TEXT, updated_at TEXT)`,
		`INSERT INTO go_remote_results VALUES (1, 'go-native', 1, 1e999, 'go-notes', '{"go-verified":true}', X'0080ff', X'55', '2026-03-04T05:06:07.123456Z'), (2, NULL, 0, 0, NULL, NULL, NULL, NULL, NULL)`,
	} {
		if _, err := db.RunQuery(t.Context(), statement, nil, QueryOptions{}); err != nil {
			t.Fatalf("creating the isolated SQLite fixture failed: %v", err)
		}
	}
	reference := publishedDatabaseResult(t, fixture, input, "main", read)
	results, err := db.RunQuery(t.Context(), read, []any{0}, QueryOptions{MaxRows: 1})
	if err != nil || results.RowCount != 1 || !results.Truncated || len(results.Rows) != 1 || results.Rows[0]["flag"] != "go-published" {
		t.Fatal("Go did not read the published SQLite update with the expected row cap")
	}
	row := results.Rows[0]
	amount, isReal := row["amount"].(float64)
	storage, isBlob := row["storage_text"].([]byte)
	if row["active"] != true || !isReal || !math.IsInf(amount, 1) || !isBlob || !bytes.Equal(storage, []byte{0x55}) {
		t.Fatal("Go query values did not preserve the SQLite storage classes or Boolean type")
	}
	assertPublishedDatabaseResult(t, db, "main", results, reference)
}
