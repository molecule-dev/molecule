package app

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/workspace"
)

func TestPublishedWorkspaceWritersSharePostgreSQLSlugLock(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_WORKSPACE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript workspace and database bonds")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute workspace fixture directory")
	}
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated Go workspace database")
	}
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceWorkspace}})
	token, owner := fixture.signup("go-workspace-shared-writer")
	// Apply the defaults from the published setup SQL, which the TypeScript
	// service uses to create IDs and timestamps for new rows.
	for _, sql := range []string{
		`ALTER TABLE "workspaces" ALTER "id" SET DEFAULT gen_random_uuid(), ALTER "createdAt" SET DEFAULT now(), ALTER "updatedAt" SET DEFAULT now()`,
		`ALTER TABLE "workspace_members" ALTER "joinedAt" SET DEFAULT now()`,
	} {
		if _, err := pool.Exec(t.Context(), sql); err != nil {
			t.Fatal("could not set published workspace defaults on the fixture")
		}
	}
	const referenceWriter = `
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const [directory, owner] = process.argv.slice(1)
const load = (name, file = 'index.js') => import(pathToFileURL(join(directory,'node_modules','@molecule',name,'dist',file)))
const { setPool, setStore } = await load('api-database')
const { createPool, createStore } = await load('api-database-postgresql')
const { createWorkspace, listWorkspacesForUser } = await load('api-resource-workspace')
const { withWorkspaceSlug } = await load('api-resource-workspace', 'storage.js')
const pool = createPool({ connectionString: process.env.GO_REFERENCE_DATABASE_URL })
setPool(pool)
setStore(createStore(pool))
try {
  await withWorkspaceSlug(async () => {
    const release = once(process.stdin, 'end')
    process.stdin.resume()
    process.stdout.write('go-locked\n')
    await release
  })
  const workspace = await createWorkspace(owner, { name: 'Go Shared Workspace' })
  const firstPage = await listWorkspacesForUser(owner, { limit: 1, offset: -2 })
  assert.equal(firstPage.offset, -2)
  assert.equal(firstPage.data.length, 1)
  process.stdout.write(JSON.stringify({ id: workspace.id, slug: workspace.slug }))
} finally {
  await pool.end()
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", referenceWriter, reference, owner)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdin, err := command.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatal("could not start the isolated TypeScript workspace writer")
	}
	waited := false
	defer func() {
		if !waited {
			cancel()
			_ = command.Wait()
		}
	}()
	replies := bufio.NewReader(stdout)
	if status, err := replies.ReadString('\n'); err != nil || status != "go-locked\n" {
		t.Fatal("the published workspace did not acquire its advisory lock")
	}
	const path = "/api/workspaces"
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		request := httptest.NewRequestWithContext(ctx, http.MethodPost, path, strings.NewReader(`{"name":"Go Shared Workspace"}`))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Authorization", "Bearer "+token)
		recorder := httptest.NewRecorder()
		fixture.runtime.ServeHTTP(recorder, request)
		result <- recorder
	}()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		locks, err := pool.Query(ctx, `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
			AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)
		if err != nil {
			t.Fatal("could not observe Go waiting on the TypeScript workspace lock")
		}
		if locks.Values[0][0] == int64(1) {
			break
		}
		select {
		case <-result:
			t.Fatal("Go allocated a slug while the TypeScript workspace lock was still held")
		case <-ctx.Done():
			t.Fatal("Go did not wait on the shared workspace lock")
		case <-ticker.C:
		}
	}
	if err := stdin.Close(); err != nil {
		t.Fatal("could not release the TypeScript workspace writer")
	}
	var nativeWorkspace, referenceWorkspace workspace.Workspace
	select {
	case response := <-result:
		if response.Code != http.StatusCreated || json.Unmarshal(response.Body.Bytes(), &nativeWorkspace) != nil {
			t.Fatal("the Go workspace could not create a row after the shared lock was released")
		}
	case <-ctx.Done():
		t.Fatal("the Go workspace did not finish after its lock was released")
	}
	output, readErr := io.ReadAll(io.LimitReader(replies, 1024))
	err = command.Wait()
	waited = true
	if err != nil || readErr != nil || json.Unmarshal(output, &referenceWorkspace) != nil ||
		!isID(referenceWorkspace.ID) || referenceWorkspace.Slug == nativeWorkspace.Slug {
		t.Fatal("the two runtimes did not allocate distinct workspace slugs")
	}
	var page workspace.Page
	response := fixture.call(http.StatusOK, http.MethodGet, path, token, "")
	if json.Unmarshal(response.Body.Bytes(), &page) != nil || page.Total != 2 || len(page.Data) != 2 ||
		page.Data[0].OwnerID != owner || page.Data[1].OwnerID != owner {
		t.Fatal("the shared database lost an owner membership or workspace")
	}
}
