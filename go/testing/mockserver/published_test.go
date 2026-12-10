package mockserver

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestPublishedMockServerHTTP(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_MOCK_SERVER_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned Molecule TypeScript mock server")
	}
	if !filepath.IsAbs(modules) {
		t.Fatal("the published mock server requires an absolute fixture directory")
	}
	server, err := Start(t.Context(), Config{
		AppType: "go-published",
		Fixtures: []Fixture{
			{Method: "GET", Path: "/go-items/:id", Success: map[string]string{"kind": "go-item"}},
			{Method: "GET", Path: "/go-items/count", Success: map[string]int{"count": 4}, Empty: map[string]int{"count": 0}, Error: "go-count-error"},
			{Method: "GET", Path: "/go-document{/:section}", Success: map[string]string{"kind": "go-doc"}},
			{Method: "POST", Path: "/go-items", Success: map[string]string{"id": "go-created"}},
			{Method: "DELETE", Path: "/go-items/:id"},
		},
		EndpointStates: map[string]State{
			"GET /go-items/count": {Name: Empty},
		},
	})
	if err != nil {
		t.Fatal("could not start the loopback mock server")
	}
	defer server.Close(t.Context())
	snapshot, err := server.SerializeFixtures()
	if err != nil {
		t.Fatal("could not serialize the shared mock fixture set")
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedMockHTTP, server.URL)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "NODE_ENV=production"}
	command.Stdin = bytes.NewReader(snapshot)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("published HTTP comparison failed: %v\n%s", err, output)
	}
}

const publishedMockHTTP = `
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { createMockServer } from '@molecule/api-mock-server/server'

const [native] = process.argv.slice(1)
const serialized = JSON.parse(readFileSync(0, 'utf8'))
const appType = serialized.appType
const published = await createMockServer({
  appType,
  customFixtures: { appType, endpoints: new Map(serialized.endpoints) },
  endpointStates: { 'GET /go-items/count': { state: 'empty' } },
  port: 0,
  logging: false,
})
const reference = 'http://' + published.host + ':' + published.port
const headers = [
  'Access-Control-Allow-Origin', 'Access-Control-Allow-Headers',
  'Access-Control-Allow-Methods', 'Access-Control-Max-Age',
  'X-Mock-Unmatched', 'X-Mock-Invalid-State', 'ETag',
]
async function read(base, method, path, options) {
  const response = await fetch(base + path, {method, headers: options, cache: 'force-cache'})
  const body = await response.text()
  return [response.status, body && JSON.parse(body), ...headers.map((key) => response.headers.get(key))]
}
try {
  for (const [method, path, options] of [
    ['GET', '/health'],
    ['GET', '/api/go-items/count'],
    ['GET', '/api/go-items/count?_state=error&_delay=0.5&_status=0xca'],
    ['GET', '/api/go-items/count?_state=go-typo'],
    ['GET', '/api/GO-ITEMS/go-id/'],
    ['GET', '/api/go-items/go-id?_state=empty&_state=error', {'X-Mock-State':'unauthorized'}],
    ['GET', '/api/go-document/overview'],
    ['GET', '/api/go-document'],
    ['POST', '/api/go-items'],
    ['POST', '/api/go-items?_status=205'],
    ['DELETE', '/api/go-items/go-id'],
    ['GET', '/api/go-missing?_state=error'],
    ['GET', '/api/go-missing?_state=empty&_status=418&_delay=60000'],
    ['PATCH', '/api/go-missing'],
    ['OPTIONS', '/api/go-items/count'],
  ]) {
    const [goResponse, tsResponse] = await Promise.all([
      read(native, method, path, options), read(reference, method, path, options),
    ])
    assert.deepEqual(goResponse, tsResponse, method + ' ' + path)
  }
  const tag = (await fetch(reference+'/api/go-items/count')).headers.get('ETag')
  assert.ok(tag)
  for (const [request, status] of [
    [{'If-None-Match': tag}, 304],
    [{'If-None-Match': '"go-missing", '+tag.replace(/^W\//, '')}, 304],
    [{'If-None-Match': tag, 'Cache-Control':'no-cache'}, 200],
    [{'If-None-Match': '*'}, 304],
  ]) {
    const path = '/api/go-items/count'
    const [goResponse, tsResponse] = await Promise.all([
      read(native, 'GET', path, request), read(reference, 'GET', path, request),
    ])
    assert.equal(tsResponse[0], status, 'reference conditional status')
    assert.deepEqual(goResponse, tsResponse, 'conditional response')
  }
  for (const [body, fields, status] of [
    ['{"broken":', {}, 400],
    ['false', {}, 400],
    [JSON.stringify({ value: 'x'.repeat(103000) }), {}, 413],
    [gzipSync(JSON.stringify({ value: 'x'.repeat(103000) })), {'Content-Encoding':'gzip'}, 413],
    ['{}', {'Content-Encoding':'go-unsupported'}, 415],
    ['{}', {'Content-Type':'application/json; charset=latin1'}, 415],
    [gzipSync('{}'), {'Content-Encoding':'gzip'}, 201],
    ['not json', {'Content-Type':'text/plain'}, 201],
  ]) {
    const request = {method:'POST', headers:{'Content-Type':'application/json', ...fields}, body}
    const parsed = await Promise.all([native, reference].map(async (base) => {
      const response = await fetch(base+'/api/go-items', request)
      return [response.status, response.headers.get('Content-Type'), response.headers.get('Access-Control-Allow-Origin'), await response.text()]
    }))
    assert.equal(parsed[1][0], status, 'reference JSON parser status')
    assert.deepEqual(parsed[0], parsed[1], 'JSON parser wire response')
  }
} finally {
  await published.close()
}
`
