package conformance_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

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
