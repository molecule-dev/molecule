package custom

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/core/permissions"
)

func TestPublishedTypeScriptPermissionDecisions(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_PERMISSIONS_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript permissions provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	const program = `
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir] = process.argv.slice(1);
const {createProvider} = await import(pathToFileURL(join(dir,'node_modules','@molecule','api-permissions-custom','dist','index.js')));
const output = [];
for (const wildcards of [true,false]) {
  const provider = createProvider({wildcards});
  const subject = 'go-editor';
  const role = await provider.createRole({name:'go-role',description:'Go catalog editor',
    permissions:[{id:'go-original',action:'*',resource:'go-product',conditions:{rank:2,flag:null}}]});
  await provider.assign(subject,role.name,'go-scope-a');
  await provider.assign(subject,role.name,'go-scope-a');
  await provider.assign(subject,role.name,'go-scope-b');
  const check = (scope,attributes) => provider.can(subject,'read','go-product',{scope,...attributes});
  const attributes = {rank:2,flag:null};
  const decisions = [await check('go-scope-a',attributes),await check('go-unknown',attributes),
    await check('go-scope-a',{rank:'2',flag:null}),await check('go-scope-a',{rank:2})];
  await provider.addPermission(role.name,{id:'go-explicit',action:'read',resource:'go-product'});
  const grants = await provider.getPermissions(role.name);
  const assigned = await provider.getRoles(subject);
  await provider.revoke(subject,role.name,'go-scope-a');
  decisions.push(await check('go-scope-a',attributes),await check('go-scope-b',attributes));
  await provider.removePermission(role.name,'go-explicit');
  decisions.push(await check('go-scope-b',attributes));
  await provider.deleteRole(role.id);
  output.push({role,grants,assigned,decisions,remaining:await provider.getRoles(subject)});
}
process.stdout.write(JSON.stringify(output));
`
	ctx := t.Context()
	cmd := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	oracle, err := cmd.Output()
	if err != nil {
		t.Fatalf("published TypeScript permissions provider failed: %v", err)
	}
	type snapshot struct {
		Role      permissions.Role         `json:"role"`
		Grants    []permissions.Permission `json:"grants"`
		Assigned  []permissions.Role       `json:"assigned"`
		Decisions []bool                   `json:"decisions"`
		Remaining []permissions.Role       `json:"remaining"`
	}
	want := []snapshot{}
	if json.Unmarshal(oracle, &want) != nil || len(want) != 2 {
		t.Fatal("published TypeScript permissions returned inconsistent results")
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	for i, disableWildcards := range []bool{false, true} {
		provider := New(Config{DisableWildcards: disableWildcards})
		const subject, scopeA, scopeB = "go-editor", "go-scope-a", "go-scope-b"
		role, err := provider.CreateRole(ctx, permissions.CreateRole{
			Name: "go-role", Description: "Go catalog editor",
			Permissions: []permissions.Permission{{ID: "go-original", Action: "*", Resource: "go-product",
				Conditions: map[string]any{"rank": 2, "flag": nil}}},
		})
		check(err)
		check(provider.Assign(ctx, subject, role.Name, scopeA))
		check(provider.Assign(ctx, subject, role.Name, scopeA))
		check(provider.Assign(ctx, subject, role.Name, scopeB))
		decision := func(scope string, attributes map[string]any) bool {
			t.Helper()
			allowed, err := provider.Can(ctx, subject, "read", "go-product", permissions.Evaluation{Scope: scope, Attributes: attributes})
			check(err)
			return allowed
		}
		attributes := map[string]any{"rank": 2, "flag": nil}
		decisions := []bool{decision(scopeA, attributes), decision("go-unknown", attributes),
			decision(scopeA, map[string]any{"rank": "2", "flag": nil}), decision(scopeA, map[string]any{"rank": 2})}
		check(provider.AddPermission(ctx, role.Name, permissions.Permission{ID: "go-explicit", Action: "read", Resource: "go-product"}))
		grants, err := provider.GetPermissions(ctx, role.Name)
		check(err)
		assigned, err := provider.GetRoles(ctx, subject)
		check(err)
		check(provider.Revoke(ctx, subject, role.Name, scopeA))
		decisions = append(decisions, decision(scopeA, attributes), decision(scopeB, attributes))
		check(provider.RemovePermission(ctx, role.Name, "go-explicit"))
		decisions = append(decisions, decision(scopeB, attributes))
		check(provider.DeleteRole(ctx, role.ID))
		remaining, err := provider.GetRoles(ctx, subject)
		check(err)
		if got := (snapshot{role, grants, assigned, decisions, remaining}); !reflect.DeepEqual(got, want[i]) {
			t.Fatalf("Go and the published TypeScript provider differed for DisableWildcards=%t", disableWildcards)
		}
	}
}
