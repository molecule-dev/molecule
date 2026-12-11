package conformance_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

type datastorePool interface {
	transactionalPool
	database.Stores
}

func TestSQLiteDataStore(t *testing.T) {
	pool, err := sqlite.OpenConfig(t.Context(), sqlite.Config{Path: filepath.Join(t.TempDir(), "go-store.sqlite")})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	dataStore(t, pool)
}

func TestPostgreSQLDataStore(t *testing.T) {
	pool, err := postgresql.OpenConfig(t.Context(), postgresql.Config{URL: dbtest.PostgreSQLURL(t)})
	if err != nil {
		t.Fatal("could not connect to isolated PostgreSQL store")
	}
	defer pool.Close()
	dataStore(t, pool)
}

func TestPGliteDataStore(t *testing.T) {
	pool, err := dbtest.PGlite(t, nil)
	if err != nil {
		t.Fatal("could not open the isolated PGlite store")
	}
	defer pool.Close()
	dataStore(t, pool)
}

func dataStore(t *testing.T, pool datastorePool) {
	t.Helper()
	ctx := t.Context()
	_, err := pool.Exec(ctx, `CREATE TABLE things (id INTEGER PRIMARY KEY, label TEXT NOT NULL, note TEXT)`)
	if err != nil {
		t.Fatal(err)
	}
	store := pool.DataStore()
	create := func(ctx context.Context, id int, label string, note any) error {
		added, err := store.Create(ctx, "things", database.Record{"id": id, "label": label, "note": note})
		if err == nil && (added.Affected != 1 || added.Data["label"] != label) {
			return errors.New("store did not return created data")
		}
		return err
	}
	if err = create(ctx, 1, "First-LITERAL%_match", nil); err != nil {
		t.Fatal(err)
	}
	if err = create(ctx, 2, "second-LITERALabmatch", "visible"); err != nil {
		t.Fatal(err)
	}
	if err = create(ctx, 3, "third-other", nil); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		filter database.Condition
		want   int64
	}{
		{database.Condition{Field: "label", Operator: database.ContainsFold, Value: "literal%_MATCH"}, 1},
		{database.Condition{Field: "label", Operator: database.Like, Value: "%LITERAL__MATCH"}, 2},
		{database.Condition{Field: "label", Operator: database.Like, Value: `%literal\%\_match`}, 1},
		{database.Condition{Field: "note", Operator: database.IsNull}, 2},
		{database.Condition{Field: "note", Operator: database.IsNotNull}, 1},
		{database.Condition{Field: "id", Operator: database.In, Value: []int{1, 3}}, 2},
		{database.Condition{Field: "id", Operator: database.NotIn, Value: []int{1, 3}}, 1},
		{database.Condition{Field: "id", Operator: database.Greater, Value: 1}, 2},
	}
	for _, test := range tests {
		rows, err := store.Count(ctx, "things", []database.Condition{test.filter})
		if err != nil || rows != test.want {
			t.Fatalf("count for %s: %d, want %d (%v)", test.filter.Operator, rows, test.want, err)
		}
	}
	paged, err := store.FindMany(ctx, "things", database.FindOptions{
		Select: []string{"label"}, Order: []database.Order{{Field: "id", Descending: true}}, Offset: 1,
	})
	if err != nil || len(paged) != 2 || len(paged[0]) != 1 || paged[0]["label"] != "second-LITERALabmatch" {
		t.Fatalf("unexpected ordered page: %v %v", paged, err)
	}
	converted, err := store.FindMany(ctx, "things", database.FindOptions{
		Select: []string{"id"}, AsText: []string{"id"}, Where: []database.Condition{{Field: "id", Operator: database.Equal, Value: 1}},
	})
	if err != nil || len(converted) != 1 || converted[0]["id"] != "1" {
		t.Fatal("data store did not preserve the typed text projection")
	}
	for _, malformed := range []database.FindOptions{
		{Select: []string{`id; SELECT 1`}},
		{Select: []string{"id"}, AsText: []string{`id; SELECT 1`}},
		{Where: []database.Condition{{Field: "id", Operator: "IN () OR 1 = 1", Value: 1}}},
		{Where: []database.Condition{{Field: "id", Operator: database.NotIn, Value: []int{}}}},
		{Order: []database.Order{{Field: `id; SELECT 1`}}},
		{Offset: -1},
	} {
		if _, err = store.FindMany(ctx, "things", malformed); err == nil {
			t.Fatal("invalid query accepted")
		}
	}
	if _, err = store.UpdateMany(ctx, "things", nil, database.Record{"note": "changed"}); err == nil {
		t.Fatal("unfiltered batch update accepted")
	}
	if _, err = store.DeleteMany(ctx, "things", nil); err == nil {
		t.Fatal("unfiltered batch delete accepted")
	}
	changed, err := store.UpdateByID(ctx, "things", 1, database.Record{"note": "updated"})
	if err != nil || changed.Affected != 1 || changed.Data["note"] != "updated" {
		t.Fatal("update did not return the updated row")
	}
	if unchanged, err := store.UpdateByID(ctx, "things", 1, database.Record{}); err != nil || unchanged.Affected != 1 || unchanged.Data["note"] != "updated" {
		t.Fatal("an empty update did not return the unchanged row")
	}
	if missing, err := store.UpdateByID(ctx, "things", 99, nil); err != nil || missing.Affected != 0 || missing.Data != nil {
		t.Fatal("an empty update reported a nonexistent row")
	}

	rollback := errors.New("go-store rollback")
	if err = pool.WithinTransaction(ctx, func(ctx context.Context, _ database.Transaction) error {
		if err := create(ctx, 4, "go-store-rollback", nil); err != nil {
			return err
		}
		if added, err := store.FindByID(ctx, "things", 4); err != nil || added == nil {
			return errors.New("store query did not join the active transaction")
		}
		return rollback
	}); !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	row, err := store.FindByID(ctx, "things", 4)
	if err != nil || row != nil {
		t.Fatal("store write escaped its rolled-back transaction")
	}
	deleted, err := store.DeleteByID(ctx, "things", 1)
	if err != nil || deleted.Affected != 1 {
		t.Fatal("single-row delete did not report affected count")
	}
}
