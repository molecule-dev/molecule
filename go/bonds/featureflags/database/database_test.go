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

func TestLegacyFeatureFlagTablesLive(t *testing.T) {
	for _, test := range []struct {
		name string
		open func(*testing.T) (database.Pool, error)
	}{
		{"sqlite", func(t *testing.T) (database.Pool, error) {
			return sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-legacy-flags.sqlite"))
		}},
		{"postgresql", func(t *testing.T) (database.Pool, error) {
			return postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := t.Context()
			pool, err := test.open(t)
			if err != nil {
				t.Fatal("could not open the isolated legacy feature flags database")
			}
			t.Cleanup(func() { _ = pool.Close() })
			if _, err := pool.Exec(ctx, `CREATE TABLE feature_flags (
				id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, enabled SMALLINT NOT NULL,
				description TEXT, rules TEXT, percentage INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
			)`); err != nil {
				t.Fatal("could not create the TypeScript provider schema")
			}
			if _, err := pool.Exec(ctx, `INSERT INTO feature_flags (id, name, enabled, rules, percentage, created_at, updated_at)
				VALUES ('go-legacy-row', 'go-existing', 1, '[{"attribute":"plan","operator":"eq","value":"team"}]', 100,
				'2025-02-01T00:00:00.000Z', '2025-02-01T00:00:00.000Z')`); err != nil {
				t.Fatal("could not seed the existing TypeScript provider row")
			}
			now := time.Date(2026, 12, 7, 5, 0, 0, 0, time.UTC)
			legacy, err := flagdb.Open(ctx, pool, flagdb.Config{Table: flagdb.LegacyTable, Clock: func() time.Time { return now }})
			if err != nil {
				t.Fatal("Go could not open the TypeScript schema")
			}
			existing, err := legacy.GetFlag(ctx, "go-existing")
			if err != nil || existing == nil || !existing.Enabled || len(existing.Rules) != 1 ||
				existing.Percentage == nil || *existing.Percentage != 100 || existing.CreatedAt.Year() != 2025 {
				t.Fatal("Go did not decode the existing flag and its legacy column types")
			}
			updated, err := legacy.SetFlag(ctx, featureflags.Definition{Name: existing.Name})
			if err != nil || updated.Enabled || updated.Rules != nil || updated.Percentage != nil ||
				!updated.CreatedAt.Equal(existing.CreatedAt) || !updated.UpdatedAt.Equal(now) {
				t.Fatal("Go did not preserve creation time when atomically clearing legacy settings")
			}
			percent := 92.0
			created, err := legacy.SetFlag(ctx, featureflags.Definition{Name: "go-new", Enabled: true, Percentage: &percent})
			if err != nil || !created.Enabled || created.Percentage == nil || *created.Percentage != percent {
				t.Fatal("Go did not write a flag into the existing integer-based schema")
			}
			if test.name == "postgresql" {
				fraction := 92.5
				if _, err := legacy.SetFlag(ctx, featureflags.Definition{Name: created.Name, Percentage: &fraction}); err == nil {
					t.Fatal("integer rollout silently lost precision")
				}
			}
			all, err := legacy.GetAllFlags(ctx)
			if err != nil || len(all) != 2 || all[0].Name != "go-existing" || all[1].Name != "go-new" || !all[1].Enabled {
				t.Fatal("legacy flags did not retain normalized values and sorted names")
			}
			separate, err := flagdb.Open(ctx, pool, flagdb.Config{})
			if err != nil {
				t.Fatal("current and legacy tables could not coexist")
			}
			if flag, err := separate.GetFlag(ctx, existing.Name); err != nil || flag != nil {
				t.Fatal("opening the new default table imported a legacy flag implicitly")
			}
		})
	}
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
