package conformance_test

import (
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestSQLiteLiveMigrationLedger(t *testing.T) {
	pool, err := sqlite.OpenConfig(t.Context(), sqlite.Config{Path: filepath.Join(t.TempDir(), "go-migrations.sqlite")})
	if err != nil {
		t.Fatal("could not open the SQLite migration database")
	}
	defer pool.Close()
	migrationLedgerContract(t, pool)
	files := fstest.MapFS{"sqlite/001.sql": {Data: []byte(`
		BEGIN;
		CREATE TABLE "go-trigger-log" ("value" TEXT);
		CREATE TRIGGER "go-audit-trigger" AFTER INSERT ON "go-migration-parents"
		BEGIN
			INSERT INTO "go-trigger-log" VALUES (CASE WHEN NEW."id" = 'go-trigger' THEN 'go-created; record' ELSE 'other' END);
		END;
		INSERT INTO "go-migration-parents" VALUES ('go-trigger');
		COMMIT;
	`)}}
	if err := pool.RunMigrations(t.Context(), files, "sqlite", database.MigrationOptions{Namespace: "go-trigger"}); err != nil {
		t.Fatalf("SQLite migration could not run its wrapped trigger: %v", err)
	}
	rows, err := pool.Query(t.Context(), `SELECT "value" FROM "go-trigger-log"`)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "go-created; record" {
		t.Fatal("SQLite trigger statements were not preserved")
	}
}

func TestPostgreSQLLiveMigrationLedger(t *testing.T) {
	pool, err := postgresql.OpenConfig(t.Context(), postgresql.Config{URL: dbtest.PostgreSQLURL(t)})
	if err != nil {
		t.Fatal("could not open the PostgreSQL migration database")
	}
	defer pool.Close()
	migrationLedgerContract(t, pool)
}

func TestPGliteLiveMigrationLedger(t *testing.T) {
	pool, err := dbtest.PGlite(t, nil)
	if err != nil {
		t.Fatal("could not open the isolated PGlite migration database")
	}
	defer pool.Close()
	migrationLedgerContract(t, pool)
}

func TestSQLitePostgreSQLDDLTranslationLive(t *testing.T) {
	ctx := t.Context()
	pool, err := sqlite.OpenConfig(ctx, sqlite.Config{Path: filepath.Join(t.TempDir(), "go-postgresql-ddl.sqlite")})
	if err != nil {
		t.Fatal("could not open a SQLite migration fixture")
	}
	defer pool.Close()
	const ddl = `
		CREATE TABLE "go-cross-runtime" (
			"id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			"created" TEXT DEFAULT now(),
			"updated" TEXT DEFAULT CURRENT_TIMESTAMP,
			"payload" JSONB DEFAULT '{"go":1}'::jsonb,
			"note" TEXT DEFAULT 'now() ::jsonb USING btree',
			"existing" TEXT DEFAULT 'go-existing',
			"stale" TEXT
		);
		CREATE INDEX "go-time-index" ON "go-cross-runtime" USING btree ("created");
		-- Semicolons; and quoted names stay out of command matching.
		ALTER TABLE "go-cross-runtime" ADD COLUMN IF NOT EXISTS "existing" INTEGER;
		ALTER TABLE "go-cross-runtime" ADD COLUMN IF NOT EXISTS "enabled" BOOLEAN DEFAULT true;
		ALTER TABLE "go-cross-runtime" DROP COLUMN IF EXISTS "missing";
		ALTER TABLE "go-cross-runtime" DROP COLUMN IF EXISTS "stale";
		INSERT INTO "go-cross-runtime" DEFAULT VALUES;
	`
	files := fstest.MapFS{"migrations/001.sql": {Data: []byte(ddl)}}
	if err := pool.RunMigrations(ctx, files, "migrations", database.MigrationOptions{}); err != nil {
		t.Fatal("PostgreSQL DDL failed on the live SQLite database")
	}
	rows, err := pool.Query(ctx, `SELECT "id", "created", "updated", "payload", "note", "existing", "enabled",
		CAST("payload" AS TEXT) FROM "go-cross-runtime"`)
	if err != nil || len(rows.Values) != 1 || len(rows.Values[0]) != 8 {
		t.Fatal("could not read the translated defaults")
	}
	row := rows.Values[0]
	identity, _ := row[0].(string)
	payload, _ := row[3].(map[string]any)
	if len(identity) != 32 || len(payload) != 1 || payload["go"] != float64(1) || row[4] != "now() ::jsonb USING btree" ||
		row[5] != "go-existing" || row[6] != true || row[7] != `{"go":1}` {
		t.Fatal("translated defaults changed the fixture data")
	}
	for _, value := range row[1:3] {
		timestamp, _ := value.(string)
		if _, err := time.Parse("2006-01-02T15:04:05.000Z", timestamp); err != nil {
			t.Fatal("translated dates did not keep UTC milliseconds")
		}
	}
	columns, err := pool.Query(ctx, `SELECT "name" FROM pragma_table_info($1)`, "go-cross-runtime")
	if err != nil || len(columns.Values) != 7 {
		t.Fatal("conditional alters did not preserve the expected SQLite schema")
	}
}

type migrationPool interface {
	database.Pool
	database.MigrationProvider
	SQLCapabilities() database.SQLCapabilities
}

func migrationLedgerContract(t *testing.T, pool migrationPool) {
	t.Helper()
	ctx := t.Context()
	registry := new(bond.Registry)
	if _, err := database.GetMigrator(registry); !errors.Is(err, database.ErrMigrator) {
		t.Fatal("missing migrator did not report a startup binding error")
	}
	if err := database.SetMigrator(registry, pool.RunMigrations); err != nil || !database.HasMigrator(registry) {
		t.Fatal("migrator registration failed")
	}
	for _, feature := range []database.SQLFeature{database.ForeignKeyAction, database.PartialIndex, database.UniquePartialIndex} {
		if pool.SQLCapabilities()[feature].Support != database.SQLNative {
			t.Fatal("database did not declare its observed migration capabilities")
		}
	}
	// The old TypeScript ledger has no namespace column. Keep its timestamp and
	// safely adopt existing rows without replaying their backfills.
	if _, err := pool.Exec(ctx, `CREATE TABLE "_molecule_migrations" ("file" TEXT PRIMARY KEY, "applied_at" TEXT NOT NULL);
		INSERT INTO "_molecule_migrations" VALUES ('002.sql', 'go-original-time')`); err != nil {
		t.Fatal("could not seed the legacy migration ledger")
	}
	files := fstest.MapFS{
		"schema/002.sql": {Data: []byte(`INSERT INTO "go-migration-parents" VALUES ('go-would-replay')`)},
		"schema/001.sql": {Data: []byte(`
			BEGIN;
			CREATE TABLE "go-migration-parents" ("id" TEXT PRIMARY KEY);
			CREATE TABLE "go-migration-children" ("id" TEXT PRIMARY KEY, "owner" TEXT NOT NULL REFERENCES "go-migration-parents"("id") ON DELETE CASCADE, "label" TEXT NOT NULL);
			CREATE INDEX "go-owner-partial" ON "go-migration-children"("owner") WHERE "label" <> 'go-ignored';
			CREATE UNIQUE INDEX "go-label-partial" ON "go-migration-children"("label") WHERE "label" <> 'go-ignored';
			INSERT INTO "go-migration-parents" VALUES ('go-parent');
			COMMIT;
		`)},
		"addons/001.sql": {Data: []byte(`INSERT INTO "go-migration-parents" VALUES ('go-addon')`)},
		"broken/001.sql": {Data: []byte(`INSERT INTO "go-migration-parents" VALUES ('go-recovery')`)},
		"broken/002.sql": {Data: []byte(`INSERT INTO "go-no-such-relation" VALUES ('go-invalid')`)},
	}
	initial := database.MigrationOptions{Namespace: "go-schema"}
	if err := database.RunMigrations(ctx, registry, files, "schema", initial); !errors.Is(err, database.ErrAmbiguousMigration) {
		t.Fatal("legacy migration with unknown ownership was replayed")
	}
	initial.LegacyDirectories = []string{"addons"}
	var callers sync.WaitGroup
	for range 4 {
		callers.Go(func() {
			if err := database.RunMigrations(ctx, registry, files, "schema", initial); err != nil {
				t.Errorf("concurrent namespace setup failed: %v", err)
			}
		})
	}
	callers.Wait()
	rows, err := pool.Query(ctx, `SELECT "file", "applied_at" FROM "_molecule_migrations" WHERE "file" = $1`, "go-schema/002.sql")
	if err != nil || len(rows.Values) != 1 || rows.Values[0][1] != "go-original-time" {
		t.Fatal("legacy namespace adoption changed or replayed its receipt")
	}
	if err := database.RunMigrations(ctx, registry, files, "addons", database.MigrationOptions{Namespace: "go-addons"}); err != nil {
		t.Fatal("an identical filename in a different namespace did not run")
	}
	failed := database.MigrationOptions{Namespace: "go-recovery"}
	if err := database.RunMigrations(ctx, registry, files, "broken", failed); !errors.Is(err, database.ErrMigration) || strings.Contains(err.Error(), "go-no-such-relation") {
		t.Fatal("migration failures did not retain the typed error or omitted SQL text")
	}
	rows, err = pool.Query(ctx, `SELECT "id" FROM "go-migration-parents" ORDER BY "id"`)
	if err != nil || len(rows.Values) != 2 || rows.Values[0][0] != "go-addon" || rows.Values[1][0] != "go-parent" {
		t.Fatal("failed migration left side effects, or past backfills replayed")
	}
	files["broken/002.sql"] = &fstest.MapFile{Data: []byte(`INSERT INTO "go-migration-children" VALUES ('go-one', 'go-parent', 'go-unique');
		INSERT INTO "go-migration-children" VALUES ('go-two', 'go-parent', 'go-ignored'), ('go-three', 'go-parent', 'go-ignored')`)}
	if err := database.RunMigrations(ctx, registry, files, "broken", failed); err != nil {
		t.Fatal("migration could not resume after fixing a rolled-back file")
	}
	if _, err := pool.Exec(ctx, `INSERT INTO "go-migration-children" VALUES ('go-duplicate', 'go-parent', 'go-unique')`); err == nil {
		t.Fatal("migrated partial unique index did not enforce the predicate")
	}
	if _, err := pool.Exec(ctx, `DELETE FROM "go-migration-parents" WHERE "id" = 'go-parent'`); err != nil {
		t.Fatal("could not delete isolated migration fixture")
	}
	rows, err = pool.Query(ctx, `SELECT "id" FROM "go-migration-children"`)
	if err != nil || len(rows.Values) != 0 {
		t.Fatal("migrated foreign-key action did not cascade")
	}
}
