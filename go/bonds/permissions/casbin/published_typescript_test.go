package casbin

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/core/permissions"
)

func TestPublishedTypeScriptCasbinDecisions(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_PERMISSIONS_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript Casbin provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	const program = `
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir] = process.argv.slice(1);
const {createProvider} = await import(pathToFileURL(join(dir,'node_modules','@molecule','api-permissions-casbin','dist','index.js')));
const provider = createProvider();
const subject = 'go-casbin-editor';
const resource = 'go-casbin-product';
const read = {id:'go-original',action:'read',resource};
const write = {id:'go-explicit',action:'write',resource};
const role = await provider.createRole({name:'go-casbin-role',description:'Go catalog editor',permissions:[read]});
const allowed = action => provider.can(subject,action,resource);
const decisions = [await allowed('read')];
const rejection = async operation => { try { await operation(); return false; } catch { return true; } };
const rejected = [await rejection(() => provider.assign(subject,role.name,'go-scope')),
  await rejection(() => provider.addPermission(role.name,{...write,conditions:{rank:2}}))];
await provider.assign(subject,role.name);
await provider.assign(subject,role.name);
decisions.push(await allowed('read'),await allowed('write'));
await provider.addPermission(role.name,write);
decisions.push(await allowed('write'));
const grants = await provider.getPermissions(role.name);
const assigned = await provider.getRoles(subject);
await provider.removePermission(role.name,write.id);
decisions.push(await allowed('write'));
await provider.revoke(subject,role.name);
decisions.push(await allowed('read'));
await provider.assign(subject,role.name);
await provider.deleteRole(role.id);
decisions.push(await allowed('read'));
process.stdout.write(JSON.stringify({role,grants,assigned,decisions,rejected,remaining:await provider.getRoles(subject)}));
`
	ctx := t.Context()
	cmd := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	oracle, err := cmd.Output()
	if err != nil {
		t.Fatalf("published TypeScript Casbin provider failed: %v", err)
	}
	type snapshot struct {
		Role      permissions.Role         `json:"role"`
		Grants    []permissions.Permission `json:"grants"`
		Assigned  []permissions.Role       `json:"assigned"`
		Decisions []bool                   `json:"decisions"`
		Rejected  []bool                   `json:"rejected"`
		Remaining []permissions.Role       `json:"remaining"`
	}
	var expected snapshot
	if json.Unmarshal(oracle, &expected) != nil || len(expected.Decisions) != 7 || len(expected.Rejected) != 2 {
		t.Fatal("published TypeScript Casbin provider returned incomplete decisions")
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	provider, err := Open(Config{})
	check(err)
	const subject, resource = "go-casbin-editor", "go-casbin-product"
	read := permissions.Permission{ID: "go-original", Action: "read", Resource: resource}
	write := permissions.Permission{ID: "go-explicit", Action: "write", Resource: resource}
	role, err := provider.CreateRole(ctx, permissions.CreateRole{Name: "go-casbin-role", Description: "Go catalog editor",
		Permissions: []permissions.Permission{read}})
	check(err)
	allowed := func(action string) bool {
		t.Helper()
		result, err := provider.Can(ctx, subject, action, resource, permissions.Evaluation{})
		check(err)
		return result
	}
	decisions := []bool{allowed("read")}
	conditional := write
	conditional.Conditions = map[string]any{"rank": 2}
	rejected := []bool{
		errors.Is(provider.Assign(ctx, subject, role.Name, "go-scope"), permissions.ErrScopeUnsupported),
		errors.Is(provider.AddPermission(ctx, role.Name, conditional), permissions.ErrConditionsUnsupported),
	}
	check(provider.Assign(ctx, subject, role.Name, ""))
	check(provider.Assign(ctx, subject, role.Name, ""))
	decisions = append(decisions, allowed("read"), allowed("write"))
	check(provider.AddPermission(ctx, role.Name, write))
	decisions = append(decisions, allowed("write"))
	grants, err := provider.GetPermissions(ctx, role.Name)
	check(err)
	assigned, err := provider.GetRoles(ctx, subject)
	check(err)
	check(provider.RemovePermission(ctx, role.Name, write.ID))
	decisions = append(decisions, allowed("write"))
	check(provider.Revoke(ctx, subject, role.Name, ""))
	decisions = append(decisions, allowed("read"))
	check(provider.Assign(ctx, subject, role.Name, ""))
	check(provider.DeleteRole(ctx, role.ID))
	decisions = append(decisions, allowed("read"))
	remaining, err := provider.GetRoles(ctx, subject)
	check(err)
	if actual := (snapshot{role, grants, assigned, decisions, rejected, remaining}); !reflect.DeepEqual(actual, expected) {
		t.Fatal("Go and the published TypeScript Casbin provider differed on the role lifecycle")
	}
}
