package databaseremote

import "testing"

func TestPublishedRemoteMySQLSharesQueryResults(t *testing.T) {
	fixture := publishedDatabaseFixture(t)
	address, schema := remoteMySQLFixture(t)
	const read = `SELECT id, flag, active, amount, notes, payload, bytes, updated_at FROM go_remote_results WHERE id > ? ORDER BY id`
	input := Connection{Type: MySQL, URL: address}
	db, err := Connect(t.Context(), input, Options{AllowPrivateNetworks: true})
	if err != nil {
		t.Fatal("could not open the isolated database from Go")
	}
	defer db.Disconnect()
	for _, statement := range []string{
		`CREATE TABLE go_remote_results (id INT PRIMARY KEY, flag VARCHAR(60), active TINYINT, amount DECIMAL(10,2), notes TEXT, payload JSON, bytes BLOB, updated_at DATETIME(6))`,
		`INSERT INTO go_remote_results VALUES (1, 'go-native', 1, 12.34, 'go-notes', '{"go-verified":true}', UNHEX('0080ff'), '2026-03-04 05:06:07.123456'), (2, NULL, 0, 0, NULL, NULL, NULL, NULL)`,
	} {
		if _, err := db.RunQuery(t.Context(), statement, nil, QueryOptions{}); err != nil {
			t.Fatalf("creating the isolated results fixture failed: %v", err)
		}
	}
	reference := publishedDatabaseResult(t, fixture, input, schema, read)
	results, err := db.RunQuery(t.Context(), read, []any{0}, QueryOptions{MaxRows: 1})
	if err != nil || results.RowCount != 1 || !results.Truncated || len(results.Rows) != 1 || results.Rows[0]["flag"] != "go-published" {
		t.Fatal("Go did not read the published update with the expected row cap")
	}
	assertPublishedDatabaseResult(t, db, schema, results, reference)
}
