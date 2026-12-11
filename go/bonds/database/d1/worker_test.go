package d1

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// workerBinding connects the test to real Workers D1 bindings, including
// their atomic batch method. The public Cloudflare REST binding cannot batch.
type workerBinding struct{ *RESTBinding }

func (worker workerBinding) ExecuteBatch(ctx context.Context, statements []Statement) ([]Result, error) {
	var response struct {
		Success bool
		Result  []struct {
			Success bool
			Results []json.RawMessage
			Meta    struct{ Changes int64 }
		}
	}
	reply, err := worker.wire.Do(ctx, httpclient.Request{
		Method: http.MethodPost, URL: strings.TrimSuffix(worker.path, "/query") + "/batch", Body: statements,
	})
	if err != nil || json.Unmarshal(reply.Body, &response) != nil || !response.Success {
		return nil, ErrRemote
	}
	results := make([]Result, 0, len(response.Result))
	for _, batch := range response.Result {
		rows, err := decodeRows(batch.Results)
		if err != nil || !batch.Success {
			return nil, ErrRemote
		}
		results = append(results, Result{Rows: rows, Changes: batch.Meta.Changes})
	}
	return results, nil
}

func TestD1CloudflareRuntimeLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_CLOUDFLARE_D1") != "1" {
		t.Skip("requires Node and the pinned Miniflare dependency")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "testdata/d1-worker.mjs")
	if modules := os.Getenv("MOLECULE_TEST_D1_NODE_DIR"); modules != "" {
		cmd.Env = append(cmd.Environ(), "NODE_PATH="+modules)
	}
	cmd.Stderr = io.Discard
	input, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal("could not create D1 worker input")
	}
	output, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		_ = input.Close()
		t.Fatal("could not start the local D1 worker")
	}
	defer func() {
		_ = input.Close()
		if err := cmd.Wait(); err != nil {
			t.Error("local D1 worker exited unsuccessfully")
		}
	}()
	var endpoint string
	if err := json.NewDecoder(output).Decode(&endpoint); err != nil || !strings.HasPrefix(endpoint, "http://127.0.0.1:") {
		t.Fatal("local D1 worker did not expose a loopback endpoint")
	}
	binding, err := NewREST(RESTConfig{BaseURL: endpoint, AccountID: "00001111222233330000111122223333",
		DatabaseID: "12345678-1234-1234-1234-123456789012", APIToken: uuid.New()})
	if err != nil {
		t.Fatal("could not attach the Go pool to the local D1 worker")
	}
	pool, err := New(Config{Binding: workerBinding{binding}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `CREATE TABLE "go-fixture" (id TEXT PRIMARY KEY, value TEXT NOT NULL)`); err != nil {
		t.Fatal("D1 did not create the isolated fixture table")
	}
	const insert = `INSERT INTO "go-fixture" (id, value) VALUES ($2, $1) RETURNING id, value`
	rows, err := pool.Query(ctx, insert, "go-value", "go-initial")
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "go-initial" || rows.Values[0][1] != "go-value" {
		t.Fatal("D1 lost values for reordered parameters or RETURNING")
	}
	if _, err := pool.Batch(ctx, []Statement{
		{SQL: insert, Params: []any{"go-rollback", "go-rolled-back"}},
		{SQL: insert, Params: []any{"go-conflict", "go-initial"}},
	}); !errors.Is(err, ErrRemote) {
		t.Fatal("Cloudflare D1 did not reject the conflicting batch")
	}
	if document, err := pool.DataStore().FindByID(ctx, "go-fixture", "go-rolled-back"); err != nil || document != nil {
		t.Fatal("Cloudflare D1 did not roll back the earlier mutation in the batch")
	}
	batch, err := pool.Batch(ctx, []Statement{
		{SQL: insert, Params: []any{"go-committed", "go-second"}},
		{SQL: `SELECT value FROM "go-fixture" WHERE id = $1`, Params: []any{"go-second"}},
	})
	if err != nil || len(batch) != 2 || len(batch[1].Rows.Values) != 1 || batch[1].Rows.Values[0][0] != "go-committed" {
		t.Fatal("Cloudflare D1 did not preserve read-after-write inside a successful batch")
	}
}
