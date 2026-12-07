// Package custom provides application-scoped in-memory RBAC and ABAC.
package custom

import (
	"context"
	"maps"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/core/permissions"
)

type Config struct{ DisableWildcards bool }

type assignment struct{ role, scope string }

type Provider struct {
	mu          sync.RWMutex
	roles       map[string]permissions.Role
	roleNames   map[string]string
	assignments map[string][]assignment
	wildcards   bool
	sequence    uint64
}

var _ permissions.Provider = (*Provider)(nil)

func New(config Config) *Provider {
	return &Provider{roles: make(map[string]permissions.Role), roleNames: make(map[string]string),
		assignments: make(map[string][]assignment), wildcards: !config.DisableWildcards}
}

func (p *Provider) Can(ctx context.Context, subject, action, resource string, request permissions.Evaluation) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if subject == "" || action == "" || resource == "" {
		return false, nil
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	for _, entry := range p.assignments[subject] {
		if entry.scope != "" && entry.scope != request.Scope {
			continue
		}
		for _, grant := range p.roles[entry.role].Permissions {
			if p.matches(grant.Action, action) && p.matches(grant.Resource, resource) &&
				permissions.ConditionsMatch(grant.Conditions, request.Attributes) {
				return true, nil
			}
		}
	}
	return false, nil
}

func (p *Provider) matches(pattern, value string) bool {
	return pattern == value || p.wildcards && pattern == "*"
}

func (p *Provider) Assign(ctx context.Context, subject, role, scope string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if subject == "" || role == "" || strings.TrimSpace(scope) != scope {
		return permissions.ErrInvalidGrant
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, exists := p.roles[role]; !exists {
		return permissions.ErrRoleNotFound
	}
	entry := assignment{role, scope}
	if !slices.Contains(p.assignments[subject], entry) {
		p.assignments[subject] = append(p.assignments[subject], entry)
	}
	return nil
}

func (p *Provider) Revoke(ctx context.Context, subject, role, scope string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	entry := assignment{role, scope}
	filtered := slices.DeleteFunc(p.assignments[subject], func(current assignment) bool { return current == entry })
	if len(filtered) == 0 {
		delete(p.assignments, subject)
	} else {
		p.assignments[subject] = filtered
	}
	return nil
}

func (p *Provider) GetRoles(ctx context.Context, subject string) ([]permissions.Role, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	result := make([]permissions.Role, 0, len(p.assignments[subject]))
	for _, entry := range p.assignments[subject] {
		role := p.roles[entry.role]
		role.Scope = entry.scope
		role.Permissions = clone(role.Permissions)
		result = append(result, role)
	}
	return result, nil
}

func (p *Provider) CreateRole(ctx context.Context, spec permissions.CreateRole) (permissions.Role, error) {
	if err := ctx.Err(); err != nil {
		return permissions.Role{}, err
	}
	if spec.Name == "" || strings.TrimSpace(spec.Name) != spec.Name {
		return permissions.Role{}, permissions.ErrInvalidGrant
	}
	grants := make([]permissions.Permission, 0, len(spec.Permissions))
	ids := make(map[string]bool, len(spec.Permissions))
	for _, permission := range spec.Permissions {
		prepared, err := permissions.Prepare(permission)
		if err != nil {
			return permissions.Role{}, err
		}
		if ids[prepared.ID] {
			return permissions.Role{}, permissions.ErrPermissionExists
		}
		grants = append(grants, prepared)
		ids[prepared.ID] = true
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, exists := p.roles[spec.Name]; exists {
		return permissions.Role{}, permissions.ErrRoleExists
	}
	p.sequence++
	role := permissions.Role{ID: "role-" + strconv.FormatUint(p.sequence, 10), Name: spec.Name, Description: spec.Description, Permissions: grants}
	p.roles[role.Name], p.roleNames[role.ID] = role, role.Name
	role.Permissions = clone(grants)
	return role, nil
}

func (p *Provider) DeleteRole(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	name := p.roleNames[id]
	if name == "" {
		return nil
	}
	for subject, entries := range p.assignments {
		filtered := slices.DeleteFunc(entries, func(entry assignment) bool { return entry.role == name })
		if len(filtered) == 0 {
			delete(p.assignments, subject)
		} else {
			p.assignments[subject] = filtered
		}
	}
	delete(p.roleNames, id)
	delete(p.roles, name)
	return nil
}

func (p *Provider) GetPermissions(ctx context.Context, role string) ([]permissions.Permission, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return clone(p.roles[role].Permissions), nil
}

func (p *Provider) AddPermission(ctx context.Context, role string, grant permissions.Permission) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	prepared, err := permissions.Prepare(grant)
	if err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	current, exists := p.roles[role]
	if !exists {
		return permissions.ErrRoleNotFound
	}
	for _, existing := range current.Permissions {
		if existing.ID == prepared.ID {
			return permissions.ErrPermissionExists
		}
	}
	current.Permissions = append(current.Permissions, prepared)
	p.roles[role] = current
	return nil
}

func (p *Provider) RemovePermission(ctx context.Context, role, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	current, exists := p.roles[role]
	if exists {
		current.Permissions = slices.DeleteFunc(current.Permissions, func(grant permissions.Permission) bool { return grant.ID == id })
		p.roles[role] = current
	}
	return nil
}

func clone(grants []permissions.Permission) []permissions.Permission {
	result := make([]permissions.Permission, len(grants))
	for i, grant := range grants {
		grant.Conditions = maps.Clone(grant.Conditions)
		result[i] = grant
	}
	return result
}
