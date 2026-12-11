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
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestPublishedBaseResourceSchema(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_BASE_RESOURCE_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript resource provider")
	}
	const cases = `[
      {"id":"8b97c884-376c-4f9c-843d-1aa9a9fe36f3", "createdAt":"2024-02-29T09:30:10.123456789123Z", "updatedAt":"2026-01-07T09:30:10Z", "label":"go-ignored"},
      {"id":"go-invalid", "createdAt":"2026-02-29T09:30:10Z", "updatedAt":"2026-01-07T9:30:10Z"},
      {"id":"00000000-0000-0000-0000-000000000000", "createdAt":"2026-01-07T09:30:10,5Z", "updatedAt":"2026-01-07T09:30:10+00:00"},
      {"id":"FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF", "createdAt":"2026-01-07T09:30:10Z", "updatedAt":"2026-01-07T09:30:10Z"},
      {"id":"ffffffff-ffff-ffff-ffff-ffffffffffff", "createdAt":"2026-01-07T09:30:10Z", "updatedAt":"2026-01-07T09:30:10Z"},
      {"id":"8B97C884-376C-4F9C-843D-1AA9A9FE36F3", "createdAt":"2026-01-07T09:30:10Z", "updatedAt":"2026-01-07T09:30:10Z"},
      {"id":123,"createdAt":null},
      {"id":{},"createdAt":[],"updatedAt":false}
    ]`
	const reference = `
import {basePropsSchema} from '@molecule/api-resource/schema'
console.log(JSON.stringify(JSON.parse(process.argv[1]).map(row => {
  const result = basePropsSchema.safeParse(row)
  return result.success ? {props: result.data} : {issues: result.error.issues.map(({path,code,message}) => ({field:path.join('.'),code,message}))}
})))`
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", reference, cases)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	var published []struct {
		Props  resource.BaseProps `json:"props"`
		Issues []validation.Issue `json:"issues"`
	}
	var rows []database.Record
	if err != nil || json.Unmarshal(output, &published) != nil || json.Unmarshal([]byte(cases), &rows) != nil || len(rows) != len(published) {
		t.Fatal("the published base resource schema did not return results")
	}
	for index, row := range rows {
		props, issues := resource.ValidateBaseProps(row)
		if props != published[index].Props || !reflect.DeepEqual(issues, published[index].Issues) {
			t.Fatalf("case %d returned %v %v, published schema returned %v", index, props, issues, published[index])
		}
	}
}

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

func TestPublishedResourceMutationsSharePostgreSQL(t *testing.T) {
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
		t.Fatal("could not open isolated PostgreSQL for the resource mutations")
	}
	t.Cleanup(func() { _ = pool.Close() })
	const table = "go_resource_mutation"
	if _, err := pool.Exec(t.Context(), `CREATE TABLE go_resource_mutation (id TEXT PRIMARY KEY, label TEXT NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL)`); err != nil {
		t.Fatal("could not create isolated resource mutation table")
	}
	validate := func(row database.Record) (database.Record, []validation.Issue) {
		var raw json.RawMessage
		if value, exists := row["label"]; exists {
			raw, _ = json.Marshal(value)
		}
		label, issues := validation.StringField(raw, "label", 0, -1)
		if label == nil {
			return nil, issues
		}
		return database.Record{"label": *label}, nil
	}
	clock := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	provider, err := resource.NewCRUD(pool.DataStore(), resource.CRUDConfig{
		Name: "Go Entry", Table: table, ValidateCreate: validate, ValidateUpdate: validate,
		Clock: func() time.Time { return clock },
	})
	if err != nil {
		t.Fatal("could not create the Go base resource")
	}
	const nativeID, publishedID = "go-native-resource", "go-published-resource"
	created := provider.Create(t.Context(), nativeID, database.Record{"label": "go-native", "id": "go-forged"})
	if created.StatusCode != http.StatusCreated {
		t.Fatal("the native resource could not create the shared row")
	}
	invalid := provider.Create(t.Context(), "go-invalid", database.Record{})
	diagnostic, ok := invalid.Body.(httpmiddleware.ErrorBody)
	if invalid.StatusCode != http.StatusBadRequest || !ok {
		t.Fatal("the native resource did not produce the expected validation response")
	}
	const reference = `
import assert from 'node:assert/strict'
import {z} from 'zod'
import {setPool, setStore} from '@molecule/api-database'
import {createPool, createStore} from '@molecule/api-database-postgresql'
import {create, read, update, del} from '@molecule/api-resource'

const [native, published, validationError, validationKey] = process.argv.slice(1)
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL})
setPool(pool)
setStore(createStore(pool))
const descriptor = {name:'Go Entry',tableName:'go_resource_mutation',schema:z.object({label:z.string()})}
const readEntry = read(descriptor)
const createEntry = create(descriptor)
try {
  const original = await readEntry({id:native})
  assert.equal(original.statusCode,200)
  assert.deepEqual(JSON.parse(JSON.stringify(original.body)),{props:{
    id:native,label:'go-native',createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z',
  }})
  assert.deepEqual(await createEntry({id:'go-invalid',props:{}}),{statusCode:400,body:{error:validationError,errorKey:validationKey}})
  const duplicate = await createEntry({id:native,props:{label:'go-conflict'}})
  assert.deepEqual(duplicate,{statusCode:400,body:{error:'Unable to create Go Entry.',errorKey:'resource.error.unableToCreate'}})
  const changed = await update(descriptor)({id:native,props:{label:'go-edited-by-typescript'}})
  assert.equal(changed.statusCode,200)
  assert.deepEqual(Object.keys(changed.body.props).sort(),['label','updatedAt'])
  assert.equal(changed.body.props.label,'go-edited-by-typescript')
  const foreign = await createEntry({id:published,props:{label:'go-published',id:'go-forged',unrecognized:true}})
  assert.equal(foreign.statusCode,201)
  assert.equal(foreign.body.props.id,published)
  assert.equal(foreign.body.props.unrecognized,undefined)
  assert.equal(foreign.body.props.createdAt,foreign.body.props.updatedAt)
  assert.deepEqual(await del(descriptor)({id:'go-missing'}),{statusCode:404,body:{error:'Not found.',errorKey:'resource.error.notFound'}})
} finally {
  await pool.end()
}`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", reference, nativeID, publishedID, diagnostic.Error, diagnostic.ErrorKey)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	if err := command.Run(); err != nil {
		t.Fatal("the published CRUD operations could not share the native resource database")
	}
	readNative := provider.Read(t.Context(), nativeID, nil)
	readPublished := provider.Read(t.Context(), publishedID, nil)
	for _, item := range []struct {
		response  resource.Response
		id, label string
	}{{readNative, nativeID, "go-edited-by-typescript"}, {readPublished, publishedID, "go-published"}} {
		envelope, ok := item.response.Body.(map[string]database.Record)
		if item.response.StatusCode != http.StatusOK || !ok || envelope["props"]["id"] != item.id || envelope["props"]["label"] != item.label {
			t.Fatal("Go did not read the resource written by the published provider")
		}
	}
	if removed := provider.Delete(t.Context(), publishedID); removed.StatusCode != http.StatusOK ||
		provider.Read(t.Context(), publishedID, nil).StatusCode != http.StatusNotFound {
		t.Fatal("Go could not remove the resource created by the published provider")
	}
}
