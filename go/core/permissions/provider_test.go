package permissions_test

import (
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/i18n/simple"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestPermissionProviderLifecycle(t *testing.T) {
	ctx := t.Context()
	registry := new(bond.Registry)
	translator := simple.New("en")
	translator.Add("en", map[string]string{"permissions.error.noProvider": "Configure a permissions provider."})
	if err := bond.Register[i18n.Provider](registry, i18n.Category, translator); err != nil {
		t.Fatal(err)
	}
	provider := custom.New(custom.Config{})
	if err := bond.RegisterNamed(registry, permissions.Category, "go-alternate", provider); err != nil || permissions.HasProvider(registry) {
		t.Fatal("a named authorization provider was implicitly selected")
	}
	const subject, resource, scope = "user:go-subject", "go-project", "org:go-scope"
	if allowed, err := permissions.Can(ctx, registry, subject, "read", resource, permissions.Evaluation{}); allowed || !errors.Is(err, permissions.ErrUnbonded) ||
		err.Error() != "Configure a permissions provider." || errors.Unwrap(err) == nil {
		t.Fatal("missing provider did not fail closed with localized context")
	}
	if err := permissions.SetProvider(registry, provider); err != nil || !permissions.HasProvider(registry) {
		t.Fatal("could not install the application authorization provider")
	}
	role, err := permissions.Create(ctx, registry, permissions.CreateRole{Name: "go-editor", Description: "Go editor fixture",
		Permissions: []permissions.Permission{{ID: "go-read-grant", Action: "read", Resource: resource, Conditions: map[string]any{"enabled": true}}}})
	if err != nil || role.Name != "go-editor" || role.Description != "Go editor fixture" || role.ID == "" {
		t.Fatal("default provider did not create and return the configured role")
	}
	if err := permissions.Assign(ctx, registry, subject, role.Name, scope); err != nil {
		t.Fatal(err)
	}
	if listed, err := permissions.GetRoles(ctx, registry, subject); err != nil || len(listed) != 1 || listed[0].ID != role.ID || listed[0].Scope != scope {
		t.Fatal("role lookup lost scope or stable role identity")
	}
	for _, fixture := range []struct {
		evaluation permissions.Evaluation
		want       bool
	}{
		{permissions.Evaluation{Scope: scope, Attributes: map[string]any{"enabled": true}}, true},
		{permissions.Evaluation{Scope: "org:go-other", Attributes: map[string]any{"enabled": true}}, false},
		{permissions.Evaluation{Scope: scope}, false},
		{permissions.Evaluation{Scope: scope, Attributes: map[string]any{"enabled": false}}, false},
	} {
		if allowed, err := permissions.Can(ctx, registry, subject, "read", resource, fixture.evaluation); err != nil || allowed != fixture.want {
			t.Fatal("permission lookup ignored a scope or required attribute")
		}
	}
	write := permissions.Permission{ID: "go-write-grant", Action: "write", Resource: resource}
	if err := permissions.AddPermission(ctx, registry, role.Name, write); err != nil {
		t.Fatal(err)
	}
	if grants, err := permissions.GetPermissions(ctx, registry, role.Name); err != nil || len(grants) != 2 {
		t.Fatal("new permission was not added to the role")
	}
	if err := permissions.RemovePermission(ctx, registry, role.Name, write.ID); err != nil {
		t.Fatal(err)
	}
	if allowed, err := permissions.Can(ctx, registry, subject, "write", resource, permissions.Evaluation{Scope: scope}); err != nil || allowed {
		t.Fatal("removed permission still allowed the action")
	}
	if err := permissions.Revoke(ctx, registry, subject, role.Name, scope); err != nil {
		t.Fatal(err)
	}
	if roles, err := permissions.GetRoles(ctx, registry, subject); err != nil || len(roles) != 0 {
		t.Fatal("revoked role remained assigned")
	}
	if err := permissions.DeleteRole(ctx, registry, role.ID); err != nil {
		t.Fatal(err)
	}
	if grants, err := permissions.GetPermissions(ctx, registry, role.Name); err != nil || len(grants) != 0 {
		t.Fatal("deleted role still returned permissions")
	}
	if err := permissions.Assign(ctx, registry, subject, role.Name, scope); !errors.Is(err, permissions.ErrRoleNotFound) {
		t.Fatal("deleted role could still be assigned or lost its stable error")
	}
}
