package mockserver

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func portableFixtureServer(t *testing.T) *Server {
	t.Helper()
	server, err := New(Config{AppType: "go-portable-fixtures", Fixtures: []Fixture{
		{Method: "GET", Path: "/go-items/:id", Success: map[string]any{"title": "go-parameter"}, Empty: nil, Error: "go-parameter-error"},
		{Method: "GET", Path: "/api/go-items/count", Success: map[string]int{"count": 3}, Empty: map[string]int{"count": 0}},
		{Method: "POST", Path: "/go-items", Success: map[string]any{"title": "go-created"}, Empty: nil},
	}})
	if err != nil {
		t.Fatal(err)
	}
	return server
}

func TestSerializeFixturesKeepsRegistrationOrderAndJSONShape(t *testing.T) {
	server := portableFixtureServer(t)
	first, err := server.SerializeFixtures()
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		AppType   string               `json:"appType"`
		Endpoints [][2]json.RawMessage `json:"endpoints"`
	}
	if json.Unmarshal(first, &parsed) != nil || parsed.AppType != "go-portable-fixtures" || len(parsed.Endpoints) != 3 ||
		string(parsed.Endpoints[0][0]) != `"GET /api/go-items/:id"` || string(parsed.Endpoints[1][0]) != `"GET /api/go-items/count"` {
		t.Fatal("the portable fixtures lost canonical keys, registration order, or app type")
	}
	var item serializedFixture
	if json.Unmarshal(parsed.Endpoints[0][1], &item) != nil || item.Endpoint.Method != "GET" || item.Endpoint.Path != "/go-items/:id" ||
		string(item.Success) != `{"title":"go-parameter"}` || string(item.Empty) != "null" || string(item.Error) != `{"error":"go-parameter-error"}` {
		t.Fatal("the portable fixture lost its endpoint or response bodies")
	}
	first[0] = '!'
	second, err := server.SerializeFixtures()
	if err != nil || !json.Valid(second) || bytes.Equal(first, second) {
		t.Fatal("the caller was able to mutate the server's portable fixture state")
	}
}

func TestSerializedFixturesWithTypeScriptFetchLive(t *testing.T) {
	entry := os.Getenv("MOLECULE_TEST_MOCK_FIXTURE_FETCH_TS_ENTRY")
	if entry == "" {
		t.Skip("requires the compiled TypeScript fixture fetch entry point")
	}
	if !filepath.IsAbs(entry) {
		t.Fatal("use an absolute path to the compiled TypeScript fixture fetch")
	}
	const reference = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { createFixtureFetch } = await import(pathToFileURL(process.argv[1]));
const fixtureSet = JSON.parse(readFileSync(0, 'utf8'));
const simulated = createFixtureFetch({ fixtures: fixtureSet, origin: 'https://go-fixture.invalid' },
  async () => { throw new Error('unexpected network from fixture fetch'); });
const count = await simulated('/api/go-items/count');
assert.equal(count.status, 200);
assert.deepEqual(await count.json(), {count: 3});
const detail = await simulated('/api/go-items/go-id');
assert.equal(detail.status, 200);
assert.deepEqual(await detail.json(), {title: 'go-parameter'});
const created = await simulated('/api/go-items', { method: 'POST', headers: {'content-type':'application/json'}, body: '{}' });
assert.equal(created.status, 201);
assert.equal((await created.json()).title, 'go-created');
`
	snapshot, err := portableFixtureServer(t).SerializeFixtures()
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", reference, entry)
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(snapshot)
	if err := command.Run(); err != nil {
		t.Fatalf("the unchanged TypeScript fixture client rejected Go's snapshot: %v", err)
	}
}
