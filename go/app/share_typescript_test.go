package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/share"
)

func TestPublishedShareServiceSharesPostgreSQL(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_SHARE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript Share and database packages")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript Share fixture")
	}
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated share database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	const kind, id = "go-shared-document", "go-reference-document"
	var ownerID string
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceShare},
		ShareOwners: map[string]resource.AccessPolicy{
			kind: func(_ context.Context, _ database.DataStore, request resource.AccessRequest) (bool, error) {
				return request.ViewerID == ownerID && request.ResourceID == id && request.Action == resource.Moderate, nil
			},
		}})
	owner, account := f.signup("go-shared-reference-owner")
	ownerID = account
	member, memberID := f.signup("go-shared-reference-member")
	service, ok := bond.Get[*share.Service](f.runtime.Registry(), share.Category)
	if !ok {
		t.Fatal("the app did not bond the resource-share service")
	}
	ref := share.Ref{Type: kind, ID: id}
	editor, err := service.AuthorizeEditor(t.Context(), ownerID, ref)
	if err != nil {
		t.Fatal("the database editor did not accept the fixture owner")
	}
	grant, err := editor.Grant(t.Context(), share.GrantInput{
		Principal: share.Principal{Type: share.User, ID: memberID}, Role: share.Viewer,
	})
	if err != nil || !isID(grant.ID) {
		t.Fatal("the Go service could not create its direct grant")
	}
	link, err := editor.CreateLink(t.Context(), share.Viewer, nil)
	if err != nil || len(link.Slug) != 32 {
		t.Fatal("the Go service could not create its scoped link")
	}
	const script = `
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [fixture,kind,id,owner,member,grantId] = process.argv.slice(1);
const load = name => import(pathToFileURL(join(fixture,'node_modules','@molecule',name,'dist','index.js')));
const {setPool,setStore} = await load('api-database');
const {createPool,createStore} = await load('api-database-postgresql');
const {create,createLink,del,getEffectiveRole,grantShare,resolveShareLink,createShareLink,revokeLink,revokeShareLink,setShareAdminAuthorizer,update} = await load('api-resource-share');
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const run = async (handler,userId,body,id) => {
  const capture = {code:200,locals:{session:{userId}},headers:{},
    status(code){ this.code=code; return this; },
    json(payload){ this.payload=payload; return this; },
    setHeader(key,value){ this.headers[key.toLowerCase()]=value; return this; },
    end(){ return this; }};
  await handler({body,params:{id}},capture);
  return capture;
};
try {
  assert.equal(await getEffectiveRole(kind,id,member),'viewer');
  const existing = await resolveShareLink(process.env.GO_REFERENCE_SHARE_SLUG);
  assert.equal(existing.role,'viewer');
  assert.equal(existing.createdBy,owner);
  const updatedGrant = await grantShare({resourceType:kind,resourceId:id,principalType:'user',principalId:member,role:'editor'});
  assert.equal(updatedGrant.id,grantId);
  assert.equal(updatedGrant.grantedBy,owner);
  const publicGrant = await grantShare({resourceType:kind,resourceId:id,principalType:'public',principalId:'*',role:'commenter',grantedBy:owner});
  assert.ok(publicGrant.id);
  assert.equal(await getEffectiveRole(kind,id,null),'commenter');
  await revokeShareLink(existing.id);
  assert.equal(await resolveShareLink(process.env.GO_REFERENCE_SHARE_SLUG),null);
  const next = await createShareLink({resourceType:kind,resourceId:id,role:'commenter',createdBy:owner});
  assert.match(next.slug,/^[a-f0-9]{32}$/);
  const target={resourceType:kind,resourceId:id};
  const body={...target,principalType:'team',principalId:'go-reference-team',role:'commenter',grantedBy:member};
  assert.equal((await run(create,'',body)).code,401);
  assert.equal((await run(create,owner,body)).code,403);
  setShareAdminAuthorizer((kindArg,idArg,actor) => kindArg===kind && idArg===id && actor===owner);
  const granted=await run(create,owner,body);
  assert.equal(granted.code,201);
  assert.equal(granted.headers['cache-control'],'no-store');
  assert.equal(granted.payload.grantedBy,owner);
  assert.equal((await run(create,owner,body)).payload.id,granted.payload.id);
  assert.equal((await run(update,member,{role:'owner'},granted.payload.id)).payload.errorKey,'share.error.forbidden');
  assert.equal((await run(update,owner,{expiresAt:'2030-01-01T00:00:00+01:00'},granted.payload.id)).payload.errorKey,'share.error.validationFailed');
  assert.equal((await run(update,owner,{expiresAt:'2030-01-01T00:00Z'},granted.payload.id)).payload.errorKey,'share.error.validationFailed');
  const patched=await run(update,owner,{role:'editor',expiresAt:'2030-01-01T00:00:00Z'},granted.payload.id);
  assert.equal(patched.code,200);
  assert.equal(patched.payload.role,'editor');
  assert.ok(patched.payload.expiresAt);
  assert.equal((await run(update,owner,{expiresAt:null},granted.payload.id)).payload.expiresAt,null);
  assert.equal((await run(del,owner,undefined,granted.payload.id)).code,204);
  assert.equal((await run(del,owner,undefined,granted.payload.id)).payload.errorKey,'share.error.notFound');
  const createdLink=await run(createLink,owner,{...target,role:'commenter'});
  assert.equal(createdLink.code,201);
  assert.equal(createdLink.payload.createdBy,owner);
  assert.equal((await run(revokeLink,member,undefined,createdLink.payload.id)).code,403);
  const revokedLink=await run(revokeLink,owner,undefined,createdLink.payload.id);
  assert.equal(revokedLink.code,200);
  assert.ok(revokedLink.payload.revokedAt);
  const revokedAgain=await run(revokeLink,owner,undefined,createdLink.payload.id);
  assert.equal(new Date(revokedAgain.payload.revokedAt).getTime(),new Date(revokedLink.payload.revokedAt).getTime());
  process.stdout.write(JSON.stringify({id:next.id,slug:next.slug}));
} finally {
  await pool.end();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, reference, kind, id, ownerID, memberID, grant.ID)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn, "GO_REFERENCE_SHARE_SLUG=" + link.Slug}
	out, err := command.Output()
	var failed *exec.ExitError
	if errors.As(err, &failed) {
		if locations := regexp.MustCompile(`\[eval1\]:([0-9]+):`).FindAllSubmatch(failed.Stderr, 5); len(locations) > 0 {
			lines := make([]string, 0, len(locations))
			for _, location := range locations {
				lines = append(lines, string(location[1]))
			}
			t.Fatalf("the published Share fixture failed at script lines %v", lines)
		}
	}
	var published share.Link
	if err != nil || json.Unmarshal(out, &published) != nil || !isID(published.ID) || len(published.Slug) != 32 {
		t.Fatal("the published Share service did not finish the scoped database fixture")
	}
	path := "/api/resource-shares/" + kind + "/" + id
	if body := f.call(200, "GET", path+"/role", member, "").Body.String(); body != `{"role":"editor"}` {
		t.Fatal("the Go API did not apply the updated published grant")
	}
	if role, err := service.EffectiveRole(t.Context(), ref, "", nil); err != nil || role != share.Commenter {
		t.Fatal("the Go service did not apply the published public grant")
	}
	f.call(403, "GET", path, member, "")
	var grants share.Page
	if json.Unmarshal(f.call(200, "GET", path, owner, "").Body.Bytes(), &grants) != nil || grants.Total != 2 {
		t.Fatal("the owner did not see both grants in the shared database")
	}
	const resolve = "/api/resource-share-links/resolve/"
	resolveLink := func(status int, slug string) *httptest.ResponseRecorder {
		t.Helper()
		response := httptest.NewRecorder()
		f.runtime.ServeHTTP(response, httptest.NewRequest("GET", resolve+slug, nil))
		if response.Code != status {
			t.Fatalf("share resolution returned %d, want %d", response.Code, status)
		}
		return response
	}
	resolveLink(404, link.Slug)
	var found share.Link
	response := resolveLink(200, published.Slug)
	if json.Unmarshal(response.Body.Bytes(), &found) != nil || found.ID != published.ID || found.Role != share.Commenter ||
		response.Header().Get("Cache-Control") != "no-store" || response.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatal("the Go API did not resolve the published link with its cache and referrer protections")
	}
	if _, err := editor.RevokeLink(t.Context(), published.ID); err != nil {
		t.Fatal("the Go editor could not revoke the link written by the published service")
	}
	resolveLink(404, published.Slug)
}
