package pglite

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/molecule-dev/molecule/go/core/database"
)

func TestEmbeddedPGliteOwnsPrivateDiskAndMemoryEngines(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" || runtime.GOOS == "windows" {
		t.Skip("requires the pinned PGlite packages and a Unix socket")
	}
	ctx := t.Context()
	const table = "go_pglite_embedded"
	t.Run("disk", func(t *testing.T) {
		directory := filepath.Join(t.TempDir(), "go-pglite-data")
		cfg := EmbeddedConfig{DataDir: directory, ModulesDir: modules}
		failed := EmbeddedConfig{DataDir: directory, ModulesDir: t.TempDir()}
		if unexpected, err := OpenEmbedded(ctx, failed); !errors.Is(err, ErrEngine) {
			if unexpected != nil {
				_ = unexpected.Close()
			}
			t.Fatal("the managed engine accepted a deployment without the PGlite modules")
		}
		startup, cancel := context.WithCancel(ctx)
		pool, err := OpenEmbedded(startup, cfg)
		cancel()
		if err != nil {
			t.Fatalf("could not start the private PGlite engine: %v", err)
		}
		t.Cleanup(func() { _ = pool.Close() })
		alias := filepath.Join(t.TempDir(), "go-pglite-alias")
		if err := os.Symlink(directory, alias); err != nil {
			t.Fatal(err)
		}
		if other, err := OpenEmbedded(ctx, EmbeddedConfig{DataDir: alias, ModulesDir: modules}); !errors.Is(err, ErrDirectoryInUse) {
			if other != nil {
				_ = other.Close()
			}
			t.Fatal("a second engine could open the same physical database")
		}
		if _, err := pool.Exec(ctx, "CREATE TABLE "+table+" (id TEXT PRIMARY KEY, label TEXT NOT NULL)"); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.DataStore().Create(ctx, table, database.Record{"id": "go-embedded", "label": "go-persistent"}); err != nil {
			t.Fatal(err)
		}
		if err := pool.Close(); err != nil || pool.Close() != nil {
			t.Fatalf("could not stop the managed engine cleanly: %v", err)
		}
		reopened, err := OpenEmbedded(ctx, cfg)
		if err != nil {
			t.Fatalf("could not restart the engine after releasing its directory lease: %v", err)
		}
		defer reopened.Close()
		row, err := reopened.DataStore().FindByID(ctx, table, "go-embedded")
		if err != nil || row["label"] != "go-persistent" {
			t.Fatal("restarting the managed engine lost the persisted record")
		}
	})
	t.Run("memory", func(t *testing.T) {
		t.Setenv(DataDirectoryKey, MemoryDirectory)
		t.Setenv(ModulesDirectoryKey, modules)
		config := EmbeddedConfig{}
		first, err := OpenEmbedded(ctx, config)
		if err != nil {
			t.Fatalf("could not start the in-memory engine: %v", err)
		}
		defer first.Close()
		second, err := OpenEmbedded(ctx, config)
		if err != nil {
			t.Fatalf("could not start an independent in-memory engine: %v", err)
		}
		defer second.Close()
		if _, err := first.Exec(ctx, "CREATE TABLE "+table+" (id TEXT PRIMARY KEY)"); err != nil {
			t.Fatal(err)
		}
		rows, err := second.Query(ctx, "SELECT to_regclass($1) IS NULL", table)
		if err != nil || len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0] != true {
			t.Fatal("separate in-memory engines shared schema state")
		}
	})
}
