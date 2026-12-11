package pglite

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
)

func TestPGliteSocketPolicy(t *testing.T) {
	configured, err := connectionURL("postgres://go-user@127.0.0.1:9000/go-pglite?pool_max_conns=90&sslmode=require&application_name=go-fixture")
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(configured)
	if err != nil || u.Query().Get("pool_max_conns") != "1" || u.Query().Get("default_query_exec_mode") != "describe_exec" ||
		u.Query().Get("sslmode") != "disable" || u.Query().Get("application_name") != "go-fixture" {
		t.Fatalf("PGlite one-session policy: %v", err)
	}
	for _, raw := range []string{
		"postgres://go-user@go-public.example.test:5432/go-pglite",
		"postgres://go-user@127.0.0.1:5432/go-pglite?host=go-public.example.test",
		"postgres://go-user@127.0.0.1:5432/go-pglite?hostaddr=203.0.113.10",
		"postgres://go-user@127.0.0.1:5432/go-pglite?service=go-saved-service",
		"postgres://go-user@127.0.0.1/go-pglite",
	} {
		if _, err := connectionURL(raw); !errors.Is(err, ErrConfig) {
			t.Fatalf("unsafe or implicit socket endpoint was accepted: %v", err)
		}
	}
	const marker = "go-private-auth-fixture"
	secret := Config{URL: "postgres://go-user:" + marker + "@127.0.0.1:9000/go-pglite"}
	encoded, err := json.Marshal(secret)
	if err != nil || strings.Contains(string(encoded), marker) || strings.Contains(fmt.Sprintf("%v %+v %#v", secret, secret, secret), marker) {
		t.Fatal("formatting PGlite settings exposed the socket credentials")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 3 || definitions[0].Key != DataDirectoryKey || definitions[0].Default == nil || *definitions[0].Default != defaultDataDir {
		t.Fatal("PGlite omitted its local data directory declaration")
	}
	for _, item := range definitions {
		if item.Required == nil || *item.Required {
			t.Fatal("PGlite requires an operator secret for its local defaults")
		}
	}
	for _, feature := range []database.SQLFeature{database.ForeignKeyAction, database.PartialIndex, database.UniquePartialIndex} {
		if declared := (&Pool{}).SQLCapabilities()[feature]; declared.Support != database.SQLNative || !strings.Contains(declared.Note, "PGlite") {
			t.Errorf("PGlite did not declare native support for %s", feature)
		}
	}
}

const nodeFixture = `
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
const db = await PGlite.create(process.argv[1])
const server = new PGLiteSocketServer({db, host:'127.0.0.1', port:0})
await server.start()
console.log(server.getServerConn())
process.once('SIGINT', async () => {
  await server.stop()
  await db.close()
  process.exit(0)
})
`

func openFixture(t *testing.T, modules, folder string) (*Pool, func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", nodeFixture, folder)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "NO_COLOR=1"}
	command.Stderr = io.Discard
	command.Cancel = func() error { return command.Process.Signal(os.Interrupt) }
	command.WaitDelay = 3 * time.Second
	output, err := command.StdoutPipe()
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	ready := make(chan string, 1)
	done := make(chan struct{})
	go func() {
		scanner := bufio.NewScanner(output)
		address := ""
		if scanner.Scan() {
			address = strings.TrimSpace(scanner.Text())
		}
		ready <- address
		_, _ = io.Copy(io.Discard, output)
		_ = command.Wait()
		close(done)
	}()
	cleanup := func() {
		cancel()
		<-done
	}
	select {
	case address := <-ready:
		host, port, err := net.SplitHostPort(address)
		if err != nil || host != "127.0.0.1" || port == "" {
			cleanup()
			t.Fatal("PGlite fixture did not expose its scoped local socket")
		}
		pool, err := OpenConfig(t.Context(), Config{URL: "postgres://postgres@" + address + "/postgres"})
		if err != nil {
			cleanup()
			t.Fatalf("PGlite socket handshake: %v", err)
		}
		closeFixture := func() {
			_ = pool.Close()
			cleanup()
		}
		return pool, closeFixture
	case <-time.After(15 * time.Second):
		cleanup()
		t.Fatal("PGlite fixture did not become ready")
		return nil, nil
	}
}

func TestLivePGliteSocketCRUDAndDurability(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned PGlite socket fixture modules")
	}
	folder := filepath.Join(t.TempDir(), "go-pglite")
	ctx := t.Context()
	pool, cleanup := openFixture(t, modules, folder)
	closed := false
	defer func() {
		if !closed {
			cleanup()
		}
	}()
	if _, err := pool.Exec(ctx, `CREATE TABLE "go-pglite-records" (id TEXT PRIMARY KEY, label TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	store := pool.DataStore()
	created, err := store.Create(ctx, "go-pglite-records", database.Record{"id": "go-row", "label": "go-original"})
	if err != nil || created.Data["label"] != "go-original" {
		t.Fatalf("PGlite socket insert: %+v %v", created, err)
	}
	forced := errors.New("go-rollback")
	err = pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := store.UpdateByID(ctx, "go-pglite-records", "go-row", database.Record{"label": "go-rollback"}); err != nil {
			return err
		}
		return forced
	})
	if !errors.Is(err, forced) {
		t.Fatalf("PGlite callback rollback: %v", err)
	}
	rows, err := pool.Query(ctx, "SELECT $2::TEXT AS second, $1::TEXT AS first", "go-first", "go-second")
	if err != nil || !reflect.DeepEqual(rows.Values, [][]any{{"go-second", "go-first"}}) {
		t.Fatalf("PGlite typed wire parameters: %+v %v", rows, err)
	}
	cleanup()
	closed = true
	reopened, closeAgain := openFixture(t, modules, folder)
	defer closeAgain()
	row, err := reopened.DataStore().FindByID(ctx, "go-pglite-records", "go-row")
	if err != nil || row["label"] != "go-original" {
		t.Fatalf("restarting the PGlite engine lost the row or retained a rolled-back write: %+v %v", row, err)
	}
}

func TestPGliteChooseDataDirAndCapabilities(t *testing.T) {
	t.Setenv(DataDirectoryKey, "")
	if got := ChooseDataDir(EmbeddedConfig{}); got != DefaultDataDir {
		t.Fatalf("default dataDir = %q, want %q", got, DefaultDataDir)
	}
	t.Setenv(DataDirectoryKey, MemoryDirectory)
	if got := ChooseDataDir(EmbeddedConfig{}); got != MemoryDirectory {
		t.Fatalf("env dataDir = %q, want %q", got, MemoryDirectory)
	}
	if got := ChooseDataDir(EmbeddedConfig{DataDir: "./custom-pglite"}); got != "./custom-pglite" {
		t.Fatalf("explicit dataDir = %q, want ./custom-pglite", got)
	}
	caps := SQLCapabilities()
	if !reflect.DeepEqual(caps, (&Pool{}).SQLCapabilities()) {
		t.Fatal("package SQLCapabilities diverged from Pool.SQLCapabilities")
	}
	for _, feature := range []database.SQLFeature{database.ForeignKeyAction, database.PartialIndex, database.UniquePartialIndex} {
		if caps[feature].Support != database.SQLNative || caps[feature].Note == "" {
			t.Errorf("expected native support and note for %s", feature)
		}
	}
}

func TestPGliteConfigAndURLValidation(t *testing.T) {
	t.Setenv(SocketURLKey, "")
	if _, err := OpenConfig(t.Context(), Config{}); !errors.Is(err, ErrConfig) {
		t.Fatalf("empty socket URL = %v, want ErrConfig", err)
	}
	if _, err := OpenConfig(t.Context(), Config{URL: "postgres://postgres@127.0.0.1:5432/postgres", AcquireTimeout: -time.Second}); !errors.Is(err, ErrConfig) {
		t.Fatalf("negative acquire timeout = %v, want ErrConfig", err)
	}
	for _, valid := range []string{
		"postgres://postgres@localhost:5432/postgres",
		"postgresql://postgres@LOCALHOST:5432/postgres",
		"postgres://postgres@[::1]:5432/postgres?connect_timeout=5&statement_timeout=1000",
	} {
		out, err := connectionURL(valid)
		if err != nil {
			t.Fatalf("valid loopback URL %q rejected: %v", valid, err)
		}
		parsed, err := url.Parse(out)
		if err != nil || parsed.Query().Get("pool_max_conns") != "1" || parsed.Query().Get("sslmode") != "disable" {
			t.Fatalf("normalized socket URL lost single-connection policy: %s", out)
		}
	}
	for _, invalid := range []string{
		"http://postgres@127.0.0.1:5432/postgres",
		"postgres://127.0.0.1:5432/postgres",
		"postgres://postgres@127.0.0.1:5432/postgres#frag",
		"postgres://postgres@127.0.0.1:5432/postgres?unknown_opt=1",
	} {
		if _, err := connectionURL(invalid); !errors.Is(err, ErrConfig) {
			t.Fatalf("invalid socket URL %q accepted: %v", invalid, err)
		}
	}
	var observed database.Failure
	wrap := failureObserver(func(f database.Failure) { observed = f })
	wrap(database.Failure{Bond: "database-postgresql", Operation: "query", Code: "23505"})
	if observed.Bond != "database-pglite" || observed.Operation != "query" || observed.Code != "23505" {
		t.Fatalf("failureObserver did not rewrite bond: %+v", observed)
	}
	if failureObserver(nil) != nil {
		t.Fatal("failureObserver(nil) should return nil")
	}
}
