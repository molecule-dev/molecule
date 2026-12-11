package conformance_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestSQLiteRegistryDatabaseContract(t *testing.T) {
	dir := t.TempDir()
	registryDatabaseContract(t, func(name string) database.Pool {
		pool, err := sqlite.Open(t.Context(), filepath.Join(dir, "go-"+name+".sqlite"))
		if err != nil {
			t.Fatal("could not open isolated SQLite database")
		}
		return pool
	})
}

func TestPostgreSQLRegistryDatabaseContract(t *testing.T) {
	registryDatabaseContract(t, func(_ string) database.Pool {
		pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
		if err != nil {
			t.Fatal("could not open isolated PostgreSQL database")
		}
		return pool
	})
}

func registryDatabaseContract(t *testing.T, open func(string) database.Pool) {
	t.Helper()
	ctx := t.Context()
	const table = "go-registry-records"
	install := func(name string) *bond.Registry {
		r := new(bond.Registry)
		if _, err := database.Query(ctx, r, "SELECT 1"); !errors.Is(err, database.ErrPool) {
			t.Fatal("missing pool did not report a startup configuration error")
		}
		pool := open(name)
		t.Cleanup(func() { _ = pool.Close() })
		if database.SetPool(r, pool) != nil || database.SetStore(r, pool.(database.Stores).DataStore()) != nil ||
			!database.HasPool(r) || !database.HasStore(r) {
			t.Fatal("database singleton registration failed")
		}
		if _, err := database.Exec(ctx, r, `CREATE TABLE "go-registry-records" ("id" TEXT PRIMARY KEY, "label" TEXT)`); err != nil {
			t.Fatal("could not initialize isolated turn fixture")
		}
		return r
	}
	first, second := install("registry-primary"), install("registry-secondary")
	connection, err := database.Connect(ctx, first)
	if err != nil || connection.Close() != nil {
		t.Fatal("core could not acquire and release a connection")
	}
	rollback := errors.New("go-fixture rollback")
	var expired context.Context
	err = database.WithTransaction(ctx, first, func(outer context.Context) error {
		expired = outer
		tx, active := database.ActiveTransaction(outer, first)
		if !active {
			t.Fatal("callback did not expose its active transaction")
		}
		if _, err := database.Connect(outer, first); !errors.Is(err, database.ErrTransactionContext) {
			t.Fatal("a fresh connection escaped the transaction")
		}
		return database.WithTransaction(outer, second, func(inner context.Context) error {
			if current, active := database.ActiveTransaction(inner, first); !active || tx != current {
				t.Fatal("a nested application shadowed the parent's transaction")
			}
			if _, err := database.Exec(inner, second, `INSERT INTO "go-registry-records" ("id", "label") VALUES ($1, $2)`, "go-second", "committed"); err != nil {
				return err
			}
			return database.WithTransaction(inner, first, func(nested context.Context) error {
				store, err := database.GetStore(nested, first)
				if err != nil {
					return err
				}
				if _, err := store.Create(nested, table, database.Record{"id": "go-first", "label": "temporary"}); err != nil {
					return err
				}
				rows, err := database.Query(nested, first, `SELECT "label" FROM "go-registry-records" WHERE "id" = $1`, "go-first")
				if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "temporary" {
					t.Fatal("raw SQL and the CRUD store did not share the same transaction")
				}
				return nil
			})
		})
	})
	if err != nil {
		t.Fatalf("committing independent database scopes failed: %v", err)
	}
	if _, err := database.Query(expired, first, `SELECT 1`); !errors.Is(err, database.ErrTransactionFinished) {
		t.Fatal("an expired transaction callback context used a fresh connection")
	}
	err = database.WithTransaction(ctx, first, func(callback context.Context) error {
		if _, err := database.Exec(callback, first, `DELETE FROM "go-registry-records" WHERE "id" = $1`, "go-first"); err != nil {
			return err
		}
		return rollback
	})
	if !errors.Is(err, rollback) {
		t.Fatal("transaction did not propagate the original error")
	}
	for registry, id := range map[*bond.Registry]string{first: "go-first", second: "go-second"} {
		store, err := database.GetStore(ctx, registry)
		if err != nil {
			t.Fatal(err)
		}
		row, err := store.FindByID(ctx, table, id)
		if err != nil || row["id"] != id {
			t.Fatal("rollback or transaction isolation lost a committed record")
		}
	}
}
