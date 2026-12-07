package database_test

import (
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	flagdb "github.com/molecule-dev/molecule/go/bonds/featureflags/database"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/featureflags"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestSQLiteFeatureFlagBond(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-feature-flags.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	contract(t, pool)
}

func TestPostgreSQLFeatureFlagBond(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	contract(t, pool)
}

func contract(t *testing.T, pool database.Pool) {
	t.Helper()
	ctx := t.Context()
	if _, err := flagdb.Open(ctx, pool, flagdb.Config{Table: "foo;invalid"}); err == nil {
		t.Fatal("unsafe table identifier was accepted")
	}
	if _, err := pool.Exec(ctx, `CREATE TABLE feature_flags (id TEXT PRIMARY KEY, key TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err := flagdb.Open(ctx, pool, flagdb.Config{Table: "feature_flags"}); err == nil {
		t.Fatal("conflicting feature flag schema was accepted")
	}
	now := time.Date(2026, 12, 7, 11, 0, 0, 0, time.UTC)
	provider, err := flagdb.Open(ctx, pool, flagdb.Config{Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	if flag, err := provider.GetFlag(ctx, "missing"); err != nil || flag != nil {
		t.Fatal("missing flag was returned as a value")
	}
	percentage := 69.0
	description := "Go fixture"
	want := featureflags.Definition{Name: "checkout", Enabled: true, Description: &description, Percentage: &percentage, Rules: []featureflags.Rule{
		{Attribute: "plan", Operator: featureflags.In, Value: []string{"team", "enterprise"}},
		{Attribute: "age", Operator: featureflags.Greater, Value: 18},
		{Attribute: "blocked", Operator: featureflags.NotEqual, Value: true},
	}}
	created, err := provider.SetFlag(ctx, want)
	if err != nil || !created.CreatedAt.Equal(now) || !created.UpdatedAt.Equal(now) ||
		created.Description == nil || *created.Description != description || created.Percentage == nil || *created.Percentage != percentage {
		t.Fatalf("created flag did not round-trip: %v", err)
	}
	for _, sample := range []struct {
		user string
		want bool
	}{{"go-😀", true}, {"go-sara", false}} {
		got, err := provider.IsEnabled(ctx, created.Name, &featureflags.Context{UserID: sample.user, Attributes: map[string]any{
			"plan": "team", "age": 20,
		}})
		if err != nil || got != sample.want {
			t.Fatalf("targeting did not match the TypeScript bucket, got %v: %v", got, err)
		}
	}
	if enabled, err := provider.IsEnabled(ctx, "checkout", nil); err != nil || !enabled {
		t.Fatal("context-free evaluation ignored the global switch")
	}
	rollout, err := provider.EvaluateForUser(ctx, "go-😀", []string{"checkout", "missing"})
	if err != nil || len(rollout) != 1 || rollout["checkout"] {
		t.Fatal("bulk evaluation accepted missing targeting attributes")
	}
	now = now.Add(time.Hour)
	var writes sync.WaitGroup
	for range 10 {
		writes.Go(func() {
			got, err := provider.SetFlag(ctx, featureflags.Definition{Name: "checkout"})
			if err != nil || !got.CreatedAt.Equal(created.CreatedAt) || !got.UpdatedAt.Equal(now) || got.Enabled ||
				got.Description != nil || got.Rules != nil || got.Percentage != nil {
				t.Errorf("atomic update did not preserve creation time or clear values: %v", err)
			}
		})
	}
	writes.Wait()
	all, err := provider.GetAllFlags(ctx)
	if err != nil || len(all) != 1 || all[0].Name != "checkout" {
		t.Fatal("concurrent upserts produced an unexpected flag list")
	}
	if err := provider.DeleteFlag(ctx, "checkout"); err != nil {
		t.Fatal(err)
	}
	if err := provider.DeleteFlag(ctx, "checkout"); !errors.Is(err, featureflags.ErrNotFound) {
		t.Fatal("missing flag deletion did not return ErrNotFound")
	}
}
