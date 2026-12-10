package resource_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestPublishedResourceQuerySharesPostgreSQL(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_BASE_RESOURCE_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript resource provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the TypeScript resource provider")
	}
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.OpenConfig(t.Context(), postgresql.Config{URL: dsn})
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL for the resource query")
	}
	t.Cleanup(func() { _ = pool.Close() })
	const table = "go_resource_query"
	if _, err := pool.Exec(t.Context(), `CREATE TABLE go_resource_query (id TEXT PRIMARY KEY, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL)`); err != nil {
		t.Fatal("could not create isolated resource query table")
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO go_resource_query VALUES
('go-first','2026-01-01T00:00:00Z','2026-01-03T00:00:00Z'),
('go-second','2026-01-02T00:00:00Z','2026-01-02T00:00:00Z')`); err != nil {
		t.Fatal("could not seed the shared resource query table")
	}
	validate := func(row database.Record) (database.Record, []validation.Issue) { return row, nil }
	provider, err := resource.NewCRUD(pool.DataStore(), resource.CRUDConfig{
		Name: "Go Query", Table: table, ValidateCreate: validate, ValidateUpdate: validate,
	})
	if err != nil {
		t.Fatal("could not create the Go base resource")
	}
	handler := resource.CreateRequestHandler(func(request *http.Request) (*resource.Response, error) {
		response := provider.Query(request.Context(), request.URL.Query())
		return &response, nil
	}, resource.HandlerOptions{})(nil)
	paths := []string{
		"/go-query", "/go-query?limit=0x1", "/go-query?limit=1e0&orderDirection=asc",
		"/go-query?orderBy=createdAt&after[createdAt]=2026-01-01T00:00:00Z",
		"/go-query?before[updatedAt]=2026-01-02T00:00:00Z", "/go-query?limit=1.5",
		"/go-query?limit=Infinity", "/go-query?limit=-Infinity", "/go-query?limit=10001",
		"/go-query?limit=", "/go-query?limit=1&limit=2",
		"/go-query?limit=broken&orderBy=label&orderDirection=DESC&before=invalid&after[createdAt]=a&after[createdAt]=b",
	}
	const reference = `
import {once} from 'node:events'
import express from 'express'
import {setPool, setStore} from '@molecule/api-database'
import {createPool, createStore} from '@molecule/api-database-postgresql'
import {createRequestHandler, query} from '@molecule/api-resource'

const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL})
setPool(pool)
setStore(createStore(pool))
const app = express()
app.set('query parser','extended')
app.get('/go-query',createRequestHandler(query({tableName:'go_resource_query'})))
const server = app.listen(0,'127.0.0.1')
try {
  await once(server,'listening')
  const results = []
  for (const path of process.argv.slice(1)) {
    const response = await fetch('http://127.0.0.1:'+server.address().port+path)
    results.push({status:response.status, body:await response.json()})
  }
  console.log(JSON.stringify(results))
} finally {
  server.closeAllConnections()
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
  await pool.end()
}`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", append([]string{"--input-type=module", "--eval", reference}, paths...)...)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	if err != nil {
		t.Fatal("the published resource query could not serve the scoped PostgreSQL fixture")
	}
	var published []struct {
		Status int
		Body   any
	}
	if err := json.Unmarshal(output, &published); err != nil || len(published) != len(paths) {
		t.Fatal("the published resource query returned an invalid result set")
	}
	for index, path := range paths {
		t.Run(path, func(t *testing.T) {
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
			var payload any
			if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
				t.Fatal("the Go resource query returned an invalid JSON body")
			}
			want := published[index]
			if response.Code != want.Status || !reflect.DeepEqual(payload, want.Body) {
				t.Fatalf("query returned %d %v, published provider returned %d %v", response.Code, payload, want.Status, want.Body)
			}
		})
	}
}
