package sqlite_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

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

func TestSQLiteWALStartupHonorsDeadlineAndRecovers(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "go-wal-startup.sqlite")
	locker, err := sqlite.OpenConfig(t.Context(), sqlite.Config{Path: filename, DisableWAL: true})
	if err != nil {
		t.Fatal("could not open the isolated DELETE-journal fixture")
	}
	defer locker.Close()
	if _, err := locker.Exec(t.Context(), "CREATE TABLE startup (id INTEGER PRIMARY KEY)"); err != nil {
		t.Fatal("could not initialize the write-lock fixture")
	}
	locked, release := make(chan struct{}), make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- locker.WithinTransaction(t.Context(), func(ctx context.Context, tx database.Transaction) error {
			if _, err := tx.Exec(ctx, "INSERT INTO startup (id) VALUES (1)"); err != nil {
				return err
			}
			close(locked)
			<-release
			return nil
		})
	}()
	select {
	case err := <-done:
		t.Fatalf("could not reserve the SQLite write lock: %v", err)
	case <-locked:
	}
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	blocked, blockedErr := sqlite.OpenConfig(ctx, sqlite.Config{Path: filename})
	cancel()
	close(release)
	if err := <-done; err != nil {
		t.Fatal("the locker could not commit after the WAL attempt")
	}
	if blocked != nil {
		_ = blocked.Close()
	}
	if !errors.Is(blockedErr, context.DeadlineExceeded) {
		t.Fatalf("the blocked WAL attempt did not preserve its deadline: %v", blockedErr)
	}
	pool, err := sqlite.OpenConfig(t.Context(), sqlite.Config{Path: filename})
	if err != nil {
		t.Fatalf("WAL startup did not recover after releasing the lock: %v", err)
	}
	defer pool.Close()
	rows, err := pool.Query(t.Context(), "PRAGMA journal_mode")
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "wal" {
		t.Fatal("the recovered SQLite pool did not use WAL")
	}
}
