//go:build !js

package mysql

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	native "github.com/go-sql-driver/mysql"

	lifecyclehttp "github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

func TestMySQLConfigurationDoesNotExposeCredentials(t *testing.T) {
	const credential = "go-private-config-fixture"
	config := Config{URL: "mysql://go-test:" + credential + "@127.0.0.1/go-fixture"}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), credential) || strings.Contains(fmt.Sprintf("%v %+v %#v", config, config, config), credential) {
		t.Fatal("formatting a MySQL configuration exposed its credentials")
	}
}

func TestMySQLEnvironmentConfiguration(t *testing.T) {
	for _, key := range []string{"MYSQL_URL", "MYSQL_DATABASE", "MYSQL_HOST", "MYSQL_PORT", "MYSQL_USER", "MYSQL_PASSWORD"} {
		t.Setenv(key, "")
	}
	if _, err := ConfigFromEnvironment(); err == nil || !strings.Contains(err.Error(), "MYSQL_URL") {
		t.Fatal("missing configuration did not report the required setting")
	}
	t.Setenv("MYSQL_URL", "mysql://go-explicit@127.0.0.1/go-explicit")
	t.Setenv("MYSQL_PORT", "go-invalid")
	settings, err := ConfigFromEnvironment()
	if err != nil || !strings.Contains(settings.URL, "/go-explicit") {
		t.Fatal("explicit URL did not take precedence over discrete settings")
	}
	for key, value := range map[string]string{
		"MYSQL_URL": "", "MYSQL_DATABASE": "go-discrete", "MYSQL_HOST": "::1",
		"MYSQL_USER": "go-local@fixture", "MYSQL_PASSWORD": "go-secret:/?%",
	} {
		t.Setenv(key, value)
	}
	if _, err := ConfigFromEnvironment(); err == nil || !strings.Contains(err.Error(), "MYSQL_PORT") {
		t.Fatal("invalid discrete port did not fail before connecting")
	}
	t.Setenv("MYSQL_PORT", "3307")
	settings, err = ConfigFromEnvironment()
	if err != nil {
		t.Fatal("discrete database settings did not resolve")
	}
	native, err := config(settings.URL)
	if err != nil || native.Addr != "[::1]:3307" || native.User != "go-local@fixture" ||
		native.Passwd != "go-secret:/?%" || native.DBName != "go-discrete" || native.TLSConfig != "" {
		t.Fatal("discrete settings did not preserve IPv6 or URL-reserved characters")
	}
}

func TestMySQLApplicationLifecycleLive(t *testing.T) {
	address := os.Getenv("MOLECULE_TEST_MYSQL_URL")
	if address == "" {
		t.Skip("set MOLECULE_TEST_MYSQL_URL for a live MySQL contract test")
	}
	dsn, err := url.Parse(address)
	if err != nil {
		t.Fatal("invalid MySQL test URL")
	}
	dsn.Path, dsn.RawPath = "", ""
	ctx := t.Context()
	pool, err := OpenConfig(ctx, Config{URL: dsn.String()})
	if err != nil {
		t.Fatal("could not create the app-owned MySQL readiness pool")
	}
	t.Cleanup(func() { _ = pool.Close() })
	bindings := processlifecycle.NewBindings(nil)
	detach, err := pool.RegisterLifecycle(bindings)
	if err != nil {
		t.Fatal("could not register MySQL readiness and shutdown")
	}
	t.Cleanup(detach)
	provider, err := lifecyclehttp.New(lifecyclehttp.Config{ConsecutiveProbes: 1})
	if err != nil || bindings.SetProvider(provider) != nil {
		t.Fatal("could not attach the MySQL checks to the application")
	}
	provider.MarkReady()
	if _, err = provider.RunWarmup(ctx); err != nil {
		t.Fatal("the lifecycle warmup did not complete")
	}
	ready := provider.IsReady(ctx)
	if !ready.Ready || len(ready.Checks) != 1 || ready.Checks[0].Name != "database" || !ready.Checks[0].OK || !ready.Checks[0].Critical {
		t.Fatal("application readiness did not query the live MySQL pool")
	}
	shutdown, err := provider.RunShutdownHooks(ctx, "go-test-shutdown")
	if err != nil || len(shutdown.Hooks) != 1 || shutdown.Hooks[0].Name != "database-pool" || !shutdown.Hooks[0].OK || pool.Ping(ctx) == nil {
		t.Fatal("application shutdown did not close the app-owned MySQL pool")
	}
}

func openLiveTestDatabase(t *testing.T, observe database.Observer) (context.Context, *Pool) {
	t.Helper()
	raw := os.Getenv("MOLECULE_TEST_MYSQL_URL")
	if raw == "" {
		t.Skip("set MOLECULE_TEST_MYSQL_URL for a live MySQL contract test")
	}
	address, err := url.Parse(raw)
	if err != nil {
		t.Fatal("invalid MySQL test URL")
	}
	address.Path, address.RawPath = "", ""
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	t.Cleanup(cancel)
	admin, err := Open(ctx, address.String())
	if err != nil {
		t.Fatal("could not connect to MySQL test server")
	}
	t.Cleanup(func() { _ = admin.Close() })
	name := "go-molecule-" + strings.ToLower(rand.Text())
	quoted := "`" + name + "`"
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+quoted); err != nil {
		t.Fatal("could not create isolated MySQL test database")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := admin.Exec(cleanup, "DROP DATABASE "+quoted); err != nil {
			t.Error("could not remove isolated MySQL test database")
		}
	})

	address.Path = "/" + name
	p, err := OpenConfig(ctx, Config{URL: address.String(), ObserveFailure: observe})
	if err != nil {
		t.Fatal("could not open isolated MySQL test database")
	}
	t.Cleanup(func() { _ = p.Close() })
	return ctx, p
}

func TestMySQLConformance(t *testing.T) {
	var failures []database.Failure
	ctx, p := openLiveTestDatabase(t, func(f database.Failure) { failures = append(failures, f) })
	values, err := p.Query(ctx, `SELECT CAST($2 AS SIGNED) AS a, '$1' AS literal, CAST($1 AS SIGNED) AS b, CAST($2 AS SIGNED) AS c /* $9 */`, 5, 6)
	if err != nil || len(values.Values) != 1 || values.Values[0][0] != int64(6) || values.Values[0][2] != int64(5) {
		t.Fatalf("reordered binding was not preserved: %T %v", err, values)
	}
	values, err = p.Query(ctx, `SELECT /*!40101 CAST($1 AS SIGNED) + */ 3 AS parsed`, 5)
	if err != nil || len(values.Values) != 1 || values.Values[0][0] != int64(8) {
		t.Fatalf("executable comment binding failed: %T %v", err, values)
	}
	conn, err := p.Connect(ctx)
	if err != nil {
		t.Fatal("could not acquire connection")
	}
	defer conn.Close()
	if _, err = conn.Exec(ctx, `SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES'`); err != nil {
		t.Fatalf("could not set SQL mode: %T", err)
	}
	values, err = conn.Query(ctx, `SELECT 'text\' AS literal, CAST($1 AS SIGNED) AS "x$7"`, 9)
	if err != nil || len(values.Values) != 1 || values.Values[0][1] != int64(9) {
		t.Fatalf("session escape mode was not used: %T %v", err, values)
	}
	if _, err = conn.Exec(ctx, `SET SESSION autocommit = 0`); err != nil {
		t.Fatal("could not change scoped autocommit")
	}
	if err = conn.Close(); err != nil {
		t.Fatal("could not release dedicated connection")
	}
	if _, err = p.Exec(ctx, "/* ordinary comment */ SET SESSION autocommit = 0"); !errors.Is(err, database.ErrTransactionSQL) {
		t.Fatal("unscoped autocommit change accepted")
	}
	if _, err = p.Exec(ctx, "/*!40101 START TRANSACTION */"); !errors.Is(err, database.ErrTransactionSQL) {
		t.Fatal("raw transaction inside executable comment accepted")
	}
	row, err := p.Query(ctx, "SELECT @@SESSION.autocommit")
	if err != nil || len(row.Values) != 1 || row.Values[0][0] != int64(1) {
		t.Fatalf("autocommit leaked into the pool: %T %v", err, row)
	}
	if _, err = p.Exec(ctx, `CREATE TABLE things (id BIGINT PRIMARY KEY, label VARCHAR(100) NOT NULL)`); err != nil {
		t.Fatal("could not create MySQL fixture")
	}
	rolled := errors.New("go-rollback")
	if err = p.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := tx.Exec(ctx, `INSERT INTO things VALUES ($1,$2)`, 1, "go-rolled"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `/* normal comment */ CREATE TABLE side_effect (id BIGINT)`); !errors.Is(err, database.ErrTransactionSQL) {
			return errors.New("implicit commit statement accepted in transaction")
		}
		if _, err := p.Begin(ctx); !errors.Is(err, database.ErrNestedTransaction) {
			return errors.New("nested transaction accepted")
		}
		return rolled
	}); !errors.Is(err, rolled) {
		t.Fatal(err)
	}
	tx, err := p.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Close()
	if _, err = tx.Exec(ctx, `INSERT INTO things VALUES ($1,$2)`, 2, "go-abandoned"); err != nil {
		t.Fatal(err)
	}
	if err = tx.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `INSERT INTO things VALUES ($1,$2)`, 3, "go-escaped"); !errors.Is(err, database.ErrTransactionFinished) {
		t.Fatal("released transaction took a statement")
	}
	if count, err := p.Exec(ctx, `INSERT INTO things VALUES ($1,$2)`, 5, "go-retained"); err != nil || count != 1 {
		t.Fatal("pool did not recover after abandoned transaction")
	}
	if _, err = p.Exec(ctx, `INSERT INTO things VALUES ($1,$2)`, 5, "go-private-test-value"); err == nil {
		t.Fatal("duplicate id was accepted")
	}
	var sqlError *native.MySQLError
	var unique *database.UniqueViolation
	if !errors.As(err, &sqlError) || sqlError.Number != 1062 || !errors.As(err, &unique) {
		t.Fatalf("driver code was lost: %T", err)
	}
	rows, err := p.Query(ctx, `SELECT id FROM things`)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != int64(5) {
		t.Fatal("rolled-back transactions left persistent records")
	}
	found := false
	for _, failure := range failures {
		found = found || failure.Operation == "exec" && failure.Code == "1062" && failure.Bond == "database-mysql"
	}
	if !found {
		t.Fatal("missing sanitized failure telemetry")
	}
}
