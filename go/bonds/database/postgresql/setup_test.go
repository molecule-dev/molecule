package postgresql_test

import (
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestPostgreSQLSetup(t *testing.T) {
	var failures []database.Failure
	p, err := postgresql.OpenConfig(t.Context(), postgresql.Config{
		URL:            dbtest.PostgreSQLURL(t),
		MaxConnections: 1,
		ObserveFailure: func(failure database.Failure) { failures = append(failures, failure) },
	})
	if err != nil {
		t.Fatal("could not open the isolated PostgreSQL database")
	}
	defer p.Close()
	files := fstest.MapFS{
		"feature/__setup__/01-bootstrap.sql": {Data: []byte(`
			CREATE TABLE go_setup (value text);
			INSERT INTO go_setup VALUES ('molecule-database molecule-database');
			SET application_name = 'go-setup-session';
		`)},
		"feature/__setup__/02-invalid.sql":     {Data: []byte(`SELECT 'go-redacted-diagnostic'::integer`)},
		"feature/__setup__/03-continue.sql":    {Data: []byte(`INSERT INTO go_setup VALUES ('continued')`)},
		"node_modules/dep/__setup__/never.sql": {Data: []byte(`SELECT 'other private value'::integer`)},
		"feature/migrations/ignored.sql":       {Data: []byte(`SELECT 'other private value'::integer`)},
	}
	ctx := t.Context()
	err = p.Setup(ctx, files, ".", postgresql.SetupValues{Database: "go-substitution"})
	var native *pgconn.PgError
	if err == nil || !strings.Contains(err.Error(), "02-invalid.sql") || strings.Contains(err.Error(), "go-redacted-diagnostic") ||
		strings.Contains(err.Error(), "never.sql") || strings.Contains(err.Error(), "ignored.sql") || !errors.As(err, &native) || native.Code != "22P02" {
		t.Fatal("setup did not preserve a sanitized, inspectable cause for the failing file")
	}
	expected := database.Failure{Bond: "database-postgresql", Operation: "setup", Code: "22P02"}
	if len(failures) != 1 || failures[0] != expected {
		t.Fatal("setup telemetry did not preserve the expected safe operation and code")
	}
	rows, err := p.Query(ctx, `SELECT value FROM go_setup ORDER BY value`)
	if err != nil || len(rows.Values) != 2 || rows.Values[0][0] != "continued" || rows.Values[1][0] != "go-substitution go-substitution" {
		t.Fatal("setup skipped a valid file or an occurrence of a replacement")
	}
	rows, err = p.Query(ctx, `SHOW application_name`)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] == "go-setup-session" {
		t.Fatal("setup session settings escaped into the application pool")
	}
}

func TestPostgreSQLEnvironmentConfiguration(t *testing.T) {
	t.Setenv("DATABASE_URL", "")
	if _, err := postgresql.ConfigFromEnvironment(); err == nil || !strings.Contains(err.Error(), "DATABASE_URL") {
		t.Fatal("missing database configuration needs an actionable error")
	}
	t.Setenv("DATABASE_URL", "postgresql://127.0.0.1/go-config")
	t.Setenv("DATABASE_POOL_MAX", "")
	if cfg, err := postgresql.ConfigFromEnvironment(); err != nil || cfg.MaxConnections != 10 {
		t.Fatal("the default PostgreSQL pool size must be 10")
	}
	t.Setenv("DATABASE_POOL_MAX", "0")
	if _, err := postgresql.ConfigFromEnvironment(); err == nil || !strings.Contains(err.Error(), "DATABASE_POOL_MAX") {
		t.Fatal("invalid database pool size needs an actionable error")
	}
}
