// Package dbtest provisions isolated database instances for live tests.
package dbtest

import (
	"context"
	"crypto/rand"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// PostgreSQLURL creates a disposable go-prefixed database for the current test.
// It uses the configured connection only as a credential and host source.
func PostgreSQLURL(t *testing.T) string {
	t.Helper()
	raw := os.Getenv("MOLECULE_TEST_POSTGRESQL_URL")
	if raw == "" {
		t.Skip("set MOLECULE_TEST_POSTGRESQL_URL for a live PostgreSQL test")
	}
	target, err := url.Parse(raw)
	if err != nil || target.Host == "" ||
		(target.Scheme != "postgresql" && target.Scheme != "postgres") {
		t.Fatal("invalid PostgreSQL test URL")
	}
	target.Path, target.RawPath = "/postgres", ""
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	admin, err := pgx.Connect(ctx, target.String())
	if err != nil {
		t.Fatal("could not connect to PostgreSQL maintenance database")
	}
	name := "go-molecule-" + strings.ToLower(rand.Text())
	quoted := pgx.Identifier{name}.Sanitize()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if _, err := admin.Exec(ctx, "DROP DATABASE IF EXISTS "+quoted+" WITH (FORCE)"); err != nil {
			t.Error("could not drop isolated PostgreSQL test database")
		}
		if err := admin.Close(ctx); err != nil {
			t.Error("could not close PostgreSQL maintenance connection")
		}
	})
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+quoted); err != nil {
		t.Fatal("could not create isolated PostgreSQL test database")
	}
	target.Path = "/" + name
	return target.String()
}
