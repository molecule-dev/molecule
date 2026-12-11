package conformance_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	fileadapter "github.com/casbin/casbin/v2/persist/file-adapter"

	"github.com/molecule-dev/molecule/go/bonds/permissions/casbin"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/permissions"
)

func TestCustomScopeAndAttributeConditions(t *testing.T) {
	p := custom.New(custom.Config{})
	ctx := t.Context()
	const actor, scope, target = "go-editor", "go-org:1", "project"
	condition := map[string]any{"owner": actor, "amount": 3, "department": nil}
	role, err := p.CreateRole(ctx, permissions.CreateRole{Name: "go-scoped-editor",
		Permissions: []permissions.Permission{{Action: "*", Resource: target, Conditions: condition}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Assign(ctx, actor, role.Name, scope); err != nil {
		t.Fatal(err)
	}
	if err := p.Assign(ctx, actor, role.Name, scope); err != nil {
		t.Fatal("duplicate assignment did not stay idempotent")
	}
	condition["owner"] = "go-outsider"
	role.Permissions[0].Conditions["amount"] = 10
	check := func(evaluation permissions.Evaluation, want bool) {
		t.Helper()
		if got, err := p.Can(ctx, actor, "read", target, evaluation); err != nil || got != want {
			t.Fatalf("authorization got %t, want %t (%v)", got, want, err)
		}
	}
	check(permissions.Evaluation{Scope: scope, Attributes: map[string]any{"owner": actor, "amount": float64(3), "department": nil}}, true)
	check(permissions.Evaluation{Scope: "go-org:2", Attributes: map[string]any{"owner": actor, "amount": 3, "department": nil}}, false)
	check(permissions.Evaluation{Attributes: map[string]any{"owner": actor, "amount": 3, "department": nil}}, false)
	check(permissions.Evaluation{Scope: scope, Attributes: map[string]any{"owner": actor, "amount": 3}}, false)
	check(permissions.Evaluation{Scope: scope, Attributes: map[string]any{"owner": actor, "amount": "3", "department": nil}}, false)
	roles, err := p.GetRoles(ctx, actor)
	if err != nil || len(roles) != 1 || roles[0].Scope != scope || roles[0].Permissions[0].Conditions["owner"] != actor {
		t.Fatal("role assignments were mutated or incorrectly scoped")
	}
	if err := p.AddPermission(ctx, role.Name, permissions.Permission{Action: "view", Resource: target, Conditions: map[string]any{"large": uint64(1 << 60)}}); !errors.Is(err, permissions.ErrInvalidGrant) {
		t.Fatal("unsafe numeric comparisons were accepted for authorization")
	}
	if err := p.RemovePermission(ctx, role.Name, roles[0].Permissions[0].ID); err != nil {
		t.Fatal(err)
	}
	check(permissions.Evaluation{Scope: scope, Attributes: map[string]any{"owner": actor, "amount": 3, "department": nil}}, false)
	if err := p.DeleteRole(ctx, role.ID); err != nil {
		t.Fatal(err)
	}
	if got, err := p.GetRoles(ctx, actor); err != nil || len(got) != 0 {
		t.Fatal("deleted role remained assigned")
	}
}

func TestCustomPermissionLifecycleRevokesOnlyNamedScope(t *testing.T) {
	ctx := t.Context()
	p := custom.New(custom.Config{DisableWildcards: true})
	const subject = "go-reader"
	role, err := p.CreateRole(ctx, permissions.CreateRole{Name: "go-reader-role",
		Permissions: []permissions.Permission{{ID: "go-wildcard", Action: "*", Resource: "*"}}})
	if err != nil || role.ID != "role-1" {
		t.Fatalf("initial role = %+v, error = %v", role, err)
	}
	for _, scope := range []string{"go-scope:a", "go-scope:b"} {
		if err := p.Assign(ctx, subject, role.Name, scope); err != nil {
			t.Fatal(err)
		}
	}
	check := func(scope string, want bool) {
		t.Helper()
		if got, err := p.Can(ctx, subject, "read", "go-project", permissions.Evaluation{Scope: scope}); err != nil || got != want {
			t.Fatalf("authorization for %s = %t, want %t (%v)", scope, got, want, err)
		}
	}
	check("go-scope:a", false)
	check("go-scope:b", false)
	if err := p.AddPermission(ctx, role.Name, permissions.Permission{ID: "go-specific", Action: "read", Resource: "go-project"}); err != nil {
		t.Fatal(err)
	}
	grants, err := p.GetPermissions(ctx, role.Name)
	if err != nil || len(grants) != 2 || grants[0].ID != "go-wildcard" || grants[1].ID != "go-specific" {
		t.Fatalf("permission order or IDs changed: %+v, %v", grants, err)
	}
	check("go-scope:a", true)
	check("go-scope:b", true)
	if err := p.Revoke(ctx, subject, role.Name, "go-scope:a"); err != nil {
		t.Fatal(err)
	}
	check("go-scope:a", false)
	check("go-scope:b", true)
	if err := p.RemovePermission(ctx, role.Name, "go-specific"); err != nil {
		t.Fatal(err)
	}
	check("go-scope:b", false)
	if err := p.Assign(ctx, "go-unassigned", "go-missing-role", ""); !errors.Is(err, permissions.ErrRoleNotFound) {
		t.Fatal("a missing role was assigned")
	}
	if _, err := p.CreateRole(ctx, permissions.CreateRole{Name: "go-missing-role", Permissions: []permissions.Permission{{Action: "read", Resource: "go-project"}}}); err != nil {
		t.Fatal(err)
	}
	if got, err := p.Can(ctx, "go-unassigned", "read", "go-project", permissions.Evaluation{}); got || err != nil {
		t.Fatal("creating a later role activated a previously rejected grant")
	}
}

func TestCustomPermissionConditionsUseAuthoritativeScope(t *testing.T) {
	const subject, scope, other = "go-editor", "go-org:1", "go-org:2"
	provider := custom.New(custom.Config{})
	role, err := provider.CreateRole(t.Context(), permissions.CreateRole{Name: "go-editor-policy",
		Permissions: []permissions.Permission{
			{Action: "read", Resource: "project", Conditions: map[string]any{"scope": scope, "owner": subject}},
			{Action: "delete", Resource: "project", Conditions: map[string]any{"scope": other, "owner": subject}},
		}})
	if err != nil {
		t.Fatal(err)
	}
	if err := provider.Assign(t.Context(), subject, role.Name, scope); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		action     string
		evaluation permissions.Evaluation
		allowed    bool
	}{
		{"read", permissions.Evaluation{Scope: scope, Attributes: map[string]any{"owner": subject}}, true},
		{"read", permissions.Evaluation{Scope: scope, Attributes: map[string]any{"owner": subject, "scope": other}}, true},
		{"delete", permissions.Evaluation{Scope: scope, Attributes: map[string]any{"owner": subject, "scope": other}}, false},
		{"read", permissions.Evaluation{Scope: other, Attributes: map[string]any{"owner": subject, "scope": scope}}, false},
		{"read", permissions.Evaluation{Attributes: map[string]any{"owner": subject, "scope": scope}}, false},
	} {
		allowed, err := provider.Can(t.Context(), subject, test.action, "project", test.evaluation)
		if err != nil || allowed != test.allowed {
			t.Errorf("action %q in scope %q: allowed %t, want %t, error %v", test.action, test.evaluation.Scope, allowed, test.allowed, err)
		}
	}
}

func TestPermissionEnginesRejectUnsafeGrants(t *testing.T) {
	p, err := casbin.Open(casbin.Config{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	role, err := p.CreateRole(ctx, permissions.CreateRole{Name: "go-admin",
		Permissions: []permissions.Permission{{Action: "write", Resource: "project"}}})
	if err != nil {
		t.Fatal(err)
	}
	if allowed, err := p.Can(ctx, role.Name, "write", "project", permissions.Evaluation{}); err != nil || allowed {
		t.Fatal("a subject matching the role name bypassed role assignment")
	}
	if err := p.Assign(ctx, "go-user", role.Name, "go-org"); !errors.Is(err, permissions.ErrScopeUnsupported) {
		t.Fatal("Casbin accepted an unenforceable scope")
	}
	if err := p.Assign(ctx, "go-user", role.Name, ""); err != nil {
		t.Fatal(err)
	}
	if got, err := p.Can(ctx, "go-user", "write", "project", permissions.Evaluation{}); err != nil || !got {
		t.Fatal("assigned Casbin permissions were not enforced")
	}
	const invalid = "go-invalid-role"
	if _, err := p.CreateRole(ctx, permissions.CreateRole{Name: invalid, Permissions: []permissions.Permission{
		{Action: "read", Resource: "project"},
		{Action: "write", Resource: "project", Conditions: map[string]any{"owner": true}},
	}}); !errors.Is(err, permissions.ErrConditionsUnsupported) {
		t.Fatal("Casbin accepted conditions that it cannot enforce")
	}
	if grants, err := p.GetPermissions(ctx, invalid); err != nil || len(grants) != 0 {
		t.Fatal("invalid role creation left behind a partial policy")
	}
	if err := p.DeleteRole(ctx, role.ID); err != nil {
		t.Fatal(err)
	}
	if got, err := p.Can(ctx, "go-user", "write", "project", permissions.Evaluation{}); err != nil || got {
		t.Fatal("deleting the Casbin role left a grant")
	}
}

func TestCasbinPolicyFileSurvivesPersistenceFailure(t *testing.T) {
	const definition = `
[request_definition]
r = sub, obj, act
[policy_definition]
p = act, sub, obj
[role_definition]
g = _, _
[policy_effect]
e = some(where (p.eft == allow))
[matchers]
m = g(r.sub, p.sub) && r.obj == p.obj && r.act == p.act
`
	path := filepath.Join(t.TempDir(), "go-policy.csv")
	config := casbin.Config{PolicyPath: path, ModelText: definition}
	p, err := casbin.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	const resource = "go-project, private"
	role, err := p.CreateRole(ctx, permissions.CreateRole{Name: "go-policy-role",
		Permissions: []permissions.Permission{{Action: "read", Resource: resource}}})
	if err != nil {
		t.Fatal(err)
	}
	const actor = "go-policy-user"
	if err := p.Assign(ctx, actor, role.Name, ""); err != nil {
		t.Fatal(err)
	}
	p, err = casbin.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	check := func(p permissions.Provider, ctx context.Context, want bool) {
		t.Helper()
		if got, err := p.Can(ctx, actor, "read", resource, permissions.Evaluation{}); err != nil || got != want {
			t.Errorf("file-backed policy returned %t, want %t (%v)", got, want, err)
		}
	}
	var workers sync.WaitGroup
	for range 12 {
		workers.Go(func() { check(p, ctx, true) })
	}
	workers.Wait()
	if err := p.AddPermission(ctx, role.Name, permissions.Permission{Action: "read", Resource: "go-record\n"}); !errors.Is(err, permissions.ErrInvalidGrant) {
		t.Fatal("a policy field was allowed to span records")
	}
	if err := os.Rename(path, path+".before"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := p.Revoke(ctx, actor, role.Name, ""); err == nil {
		t.Fatal("policy persistence failure was hidden")
	}
	check(p, ctx, true)
	old, err := casbin.Open(casbin.Config{PolicyPath: path + ".before", ModelText: definition})
	if err != nil {
		t.Fatal(err)
	}
	check(old, ctx, true)
}

func TestCasbinAdapterPersistsRoleAndPermissionLifecycle(t *testing.T) {
	const definition = `
[request_definition]
r = sub, act, obj
[policy_definition]
p = sub, act, obj, eft
[role_definition]
g = _, _
[policy_effect]
e = some(where (p.eft == allow)) && !some(where (p.eft == deny))
[matchers]
m = r.sub != p.sub && g(r.sub, p.sub) && r.act == p.act && r.obj == p.obj
`
	path := filepath.Join(t.TempDir(), "go-adapter-policy.csv")
	if err := os.WriteFile(path, []byte("p, go-existing, deny, go-record, deny\ng, go-existing-user, go-existing\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	config := casbin.Config{ModelPath: filepath.Join(t.TempDir(), "go-unused-model.conf"), ModelText: definition, Adapter: fileadapter.NewAdapter(path)}
	p, err := casbin.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if allowed, err := p.Can(ctx, "go-existing-user", "deny", "go-record", permissions.Evaluation{}); allowed || err != nil {
		t.Fatalf("deny policy returned %t, %v", allowed, err)
	}
	if err := p.Assign(ctx, "go-second-denied-user", "go-existing", ""); err != nil {
		t.Fatal("a persisted role with only a deny policy could not be assigned")
	}
	if allowed, err := p.Can(ctx, "go-second-denied-user", "deny", "go-record", permissions.Evaluation{}); allowed || err != nil {
		t.Fatalf("assigning a deny-only role returned %t, %v", allowed, err)
	}
	role, err := p.CreateRole(ctx, permissions.CreateRole{Name: "go-adapter-role"})
	if err != nil || role.Permissions == nil || len(role.Permissions) != 0 {
		t.Fatalf("empty role = %+v, %v", role, err)
	}
	if err := p.Assign(ctx, "go-adapter-user", role.Name, ""); err != nil {
		t.Fatal(err)
	}
	if err := p.AddPermission(ctx, role.Name, permissions.Permission{ID: "go-preserved-id", Action: "read", Resource: "go-record"}); err != nil {
		t.Fatal(err)
	}
	before, err := p.GetRoles(ctx, "go-adapter-user")
	if err != nil || len(before) != 1 || len(before[0].Permissions) != 1 || before[0].Permissions[0].ID != "go-preserved-id" {
		t.Fatalf("created policy metadata = %+v, %v", before, err)
	}
	reloaded, err := casbin.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	grants, err := reloaded.GetPermissions(ctx, role.Name)
	if err != nil || len(grants) != 1 || grants[0].ID == "" || grants[0].Action != "read" {
		t.Fatalf("imported policy = %+v, %v", grants, err)
	}
	if err := reloaded.RemovePermission(ctx, role.Name, grants[0].ID); err != nil {
		t.Fatal(err)
	}
	final, err := casbin.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	if allowed, err := final.Can(ctx, "go-adapter-user", "read", "go-record", permissions.Evaluation{}); allowed || err != nil {
		t.Fatalf("removed policy returned %t, %v", allowed, err)
	}
}

func TestCasbinReloadsAssignedEmptyRoles(t *testing.T) {
	ctx := t.Context()
	config := casbin.Config{PolicyPath: filepath.Join(t.TempDir(), "go-assignments.csv")}
	provider, err := casbin.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	const name, member = "go-empty-role", "go-role-member"
	if _, err := provider.CreateRole(ctx, permissions.CreateRole{Name: name}); err != nil {
		t.Fatal(err)
	}
	if err := provider.Assign(ctx, member, name, ""); err != nil {
		t.Fatal(err)
	}
	reloaded, err := casbin.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	roles, err := reloaded.GetRoles(ctx, member)
	if err != nil || len(roles) != 1 || roles[0].Name != name || len(roles[0].Permissions) != 0 {
		t.Fatalf("reloaded empty role metadata: %v", err)
	}
	if _, err := reloaded.CreateRole(ctx, permissions.CreateRole{Name: name}); !errors.Is(err, permissions.ErrRoleExists) {
		t.Fatal("a persisted assignment did not prevent duplicate role creation")
	}
	grant := permissions.Permission{ID: "go-new-grant", Action: "read", Resource: "go-record"}
	if err := reloaded.AddPermission(ctx, name, grant); err != nil {
		t.Fatal(err)
	}
	if allowed, err := reloaded.Can(ctx, member, grant.Action, grant.Resource, permissions.Evaluation{}); !allowed || err != nil {
		t.Fatalf("a grant added to the reloaded role returned %t, %v", allowed, err)
	}
	if err := reloaded.Revoke(ctx, member, name, ""); err != nil {
		t.Fatal(err)
	}
	if allowed, err := reloaded.Can(ctx, member, grant.Action, grant.Resource, permissions.Evaluation{}); allowed || err != nil {
		t.Fatalf("revoking the reloaded assignment returned %t, %v", allowed, err)
	}
}
