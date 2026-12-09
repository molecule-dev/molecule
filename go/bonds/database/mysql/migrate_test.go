//go:build !js

package mysql

import (
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/molecule-dev/molecule/go/core/database"
)

func TestMySQLMigrationTranslation(t *testing.T) {
	statements, err := compileMySQLMigration(`
		CREATE TABLE IF NOT EXISTS "go-parent" (
			"id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			"label" TEXT DEFAULT 'go-UUID; JSONB, WHERE',
			"note" JSONB DEFAULT '{}'::jsonb,
			"child" UUID REFERENCES "go-parent"("id") ON DELETE SET NULL,
			"created" TIMESTAMPTZ DEFAULT current_timestamp
		);
		CREATE INDEX IF NOT EXISTS "go-idx" ON "go-parent" ("created") WHERE "label" IS NULL;
		ALTER TABLE "go-parent" ADD COLUMN IF NOT EXISTS "description" TEXT;
		ALTER TABLE "go-parent" DROP COLUMN IF EXISTS "old" VARCHAR;
	`)
	if err != nil || len(statements) != 4 {
		t.Fatalf("could not compile migration statements: %v", err)
	}
	for _, expected := range []string{
		`"id" CHAR(36) PRIMARY KEY DEFAULT (UUID())`,
		`"label" TEXT DEFAULT ('go-UUID; JSONB, WHERE')`,
		`"note" JSON DEFAULT ('{}')`,
		`FOREIGN KEY ("child") REFERENCES "go-parent"("id") ON DELETE SET NULL`,
		`"created" TIMESTAMP DEFAULT current_timestamp`,
	} {
		if !strings.Contains(statements[0].sql, expected) {
			t.Errorf("lost expected SQL fragment %q in %s", expected, statements[0].sql)
		}
	}
	if statements[1].skipError != 1061 || strings.Contains(statements[1].sql, "WHERE") ||
		statements[2].skipError != 1060 || strings.Contains(statements[2].sql, "IF NOT EXISTS") ||
		statements[3].skipError != 1091 || strings.Contains(statements[3].sql, "IF EXISTS") {
		t.Fatal("did not normalize the conditional index or column commands")
	}
	for _, sql := range []string{
		`CREATE UNIQUE INDEX "go-only-current" ON "go-parent" ("id") WHERE "label" IS NOT NULL;`,
		`CREATE TABLE "go-child" ("id" UUID REFERENCES "go-parent"("id") ON DELETE SET DEFAULT);`,
		`SET FOREIGN_KEY_CHECKS = 0; SELECT 1;`,
	} {
		if _, err := compileMySQLMigration(sql); !errors.Is(err, ErrUnsupportedDDL) {
			t.Fatalf("migration accepted an unsupported change: %v", err)
		}
	}
}

func TestMySQLLiveMigrationLedger(t *testing.T) {
	ctx, pool := openLiveTestDatabase(t, nil)
	files := fstest.MapFS{
		"setup/001.sql": {Data: []byte(`
			CREATE TABLE IF NOT EXISTS "go-parent" (
			 "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			 "record" JSONB DEFAULT '{"go-record":true}'::jsonb
			);
			CREATE TABLE IF NOT EXISTS "go-child" (
			 "id" UUID PRIMARY KEY,
			 "parent_id" UUID NOT NULL REFERENCES "go-parent"("id") ON DELETE CASCADE,
			 "created_at" TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
			);
			CREATE INDEX IF NOT EXISTS "go-child-index" ON "go-child" ("created_at") WHERE "parent_id" IS NOT NULL;
		`)},
		"setup/002.sql": {Data: []byte(`
			ALTER TABLE "go-parent" ADD COLUMN IF NOT EXISTS "extra" VARCHAR(12);
			ALTER TABLE "go-parent" ADD COLUMN IF NOT EXISTS "extra" VARCHAR(12);
			INSERT INTO "go-parent" ("extra") VALUES ('go-new');
		`)},
	}
	opts := database.MigrationOptions{Namespace: "go-setup"}
	outcomes := make(chan error, 2)
	for range 2 {
		go func() { outcomes <- pool.RunMigrations(ctx, files, "setup", opts) }()
	}
	for range 2 {
		if err := <-outcomes; err != nil {
			t.Fatalf("could not apply concurrent migration callers: %v", err)
		}
	}
	store := pool.DataStore()
	parents, err := store.FindMany(ctx, "go-parent", database.FindOptions{})
	if err != nil || len(parents) != 1 || parents[0]["extra"] != "go-new" {
		t.Fatalf("migration ledger did not apply or deduplicate migrations: %v, %v", parents, err)
	}
	id, ok := parents[0]["id"].(string)
	if !ok || len(id) != 36 {
		t.Fatal("migration did not preserve database-generated UUID")
	}
	if _, err := store.Create(ctx, "go-child", database.Record{"parent_id": id}); err != nil {
		t.Fatalf("could not insert a valid child row: %v", err)
	}
	if _, err := store.Create(ctx, "go-child", database.Record{"parent_id": "go-missing"}); err == nil {
		t.Fatal("migration weakened foreign-key enforcement")
	}
	if _, err = store.DeleteByID(ctx, "go-parent", id); err != nil {
		t.Fatal("could not remove the parent fixture")
	}
	if count, err := store.Count(ctx, "go-child", nil); err != nil || count != 0 {
		t.Fatal("migration lost the cascading delete")
	}

	files["refused/001.sql"] = &fstest.MapFile{Data: []byte(`
		CREATE TABLE "go-refused" ("id" UUID, "active" BOOLEAN);
		CREATE UNIQUE INDEX "go-active-only" ON "go-refused" ("id") WHERE "active";
	`)}
	if err := pool.RunMigrations(ctx, files, "refused", database.MigrationOptions{Namespace: "go-refused"}); !errors.Is(err, ErrUnsupportedDDL) {
		t.Fatalf("risk of weakening partial uniqueness was missed: %v", err)
	}
	tables, err := pool.Query(ctx, `SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = $1`, "go-refused")
	if err != nil || len(tables.Values) != 0 {
		t.Fatal("a refused migration applied some of its statements")
	}

	files["failed/001.sql"] = &fstest.MapFile{Data: []byte(`CREATE TABLE "go-interrupted" ("id" UUID); SELECT go_unknown_column;`)}
	opts = database.MigrationOptions{Namespace: "go-interrupted"}
	if err := pool.RunMigrations(ctx, files, "failed", opts); !errors.Is(err, database.ErrMigration) || errors.Is(err, ErrIncompleteMigration) {
		t.Fatalf("first incomplete migration did not fail accurately: %v", err)
	}
	if err := pool.RunMigrations(ctx, files, "failed", opts); !errors.Is(err, ErrIncompleteMigration) {
		t.Fatalf("an incomplete file was eligible for unsafe automatic replay: %v", err)
	}
}
