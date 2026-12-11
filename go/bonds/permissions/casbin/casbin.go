// Package casbin implements role-based authorization with native Casbin models.
package casbin

import (
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"

	native "github.com/casbin/casbin/v2"
	"github.com/casbin/casbin/v2/model"
	"github.com/casbin/casbin/v2/persist"
	fileadapter "github.com/casbin/casbin/v2/persist/file-adapter"

	"github.com/molecule-dev/molecule/go/core/permissions"
)

const defaultModel = `
[request_definition]
r = sub, act, obj
[policy_definition]
p = sub, act, obj
[role_definition]
g = _, _
[policy_effect]
e = some(where (p.eft == allow))
[matchers]
m = r.sub != p.sub && g(r.sub, p.sub) && r.act == p.act && r.obj == p.obj
`

var errPolicy = errors.New("casbin permissions: policy operation failed")

type Config struct {
	ModelPath, ModelText, PolicyPath string
	// Adapter.SavePolicy must persist the update atomically.
	Adapter persist.Adapter
}

type Provider struct {
	mu      sync.RWMutex
	engine  *native.Enforcer
	config  Config
	request []string
	policy  []string
	roles   map[string]permissions.Role
	roleIDs map[string]string
	nextID  uint64
}

var _ permissions.Provider = (*Provider)(nil)

func Open(config Config) (*Provider, error) {
	if config.PolicyPath != "" && config.Adapter != nil {
		return nil, errors.New("casbin permissions: choose a policy file or adapter")
	}
	var (
		definition model.Model
		err        error
	)
	switch {
	case config.ModelText != "":
		definition, err = model.NewModelFromString(config.ModelText)
	case config.ModelPath != "":
		definition, err = model.NewModelFromFile(config.ModelPath)
	default:
		definition, err = model.NewModelFromString(defaultModel)
	}
	if err != nil {
		return nil, errors.New("casbin permissions: model could not be loaded")
	}
	request, policy, err := fields(definition)
	if err != nil {
		return nil, err
	}
	adapter := config.Adapter
	if config.PolicyPath != "" {
		_, err := os.Stat(config.PolicyPath)
		if err == nil {
			adapter = fileadapter.NewAdapter(config.PolicyPath)
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, errPolicy
		}
	}
	engine, err := openEngine(definition, adapter)
	if err != nil {
		return nil, errPolicy
	}
	return &Provider{engine: engine, config: config, request: request, policy: policy,
		roles: make(map[string]permissions.Role), roleIDs: make(map[string]string)}, nil
}

func fields(definition model.Model) ([]string, []string, error) {
	r, p, g := definition["r"]["r"], definition["p"]["p"], definition["g"]["g"]
	if r == nil || p == nil || g == nil || len(r.Tokens) != 3 || len(p.Tokens) < 3 || len(p.Tokens) > 4 ||
		strings.ReplaceAll(g.Value, " ", "") != "_,_" {
		return nil, nil, errors.New("casbin permissions: model must define unscoped subject, action and object policies")
	}
	read := func(tokens []string, prefix string) ([]string, bool) {
		fields := make([]string, 0, len(tokens))
		found := make(map[string]bool)
		for _, raw := range tokens {
			name := strings.TrimPrefix(raw, prefix)
			if found[name] || name != "sub" && name != "act" && name != "obj" && !(prefix == "p_" && name == "eft") {
				return nil, false
			}
			fields = append(fields, name)
			found[name] = true
		}
		return fields, found["sub"] && found["act"] && found["obj"]
	}
	request, validRequest := read(r.Tokens, "r_")
	policy, validPolicy := read(p.Tokens, "p_")
	if !validRequest || !validPolicy {
		return nil, nil, errors.New("casbin permissions: unsupported model fields")
	}
	return request, policy, nil
}

func openEngine(definition model.Model, adapter persist.Adapter) (*native.Enforcer, error) {
	var (
		engine *native.Enforcer
		err    error
	)
	if adapter == nil {
		engine, err = native.NewEnforcer(definition)
	} else {
		engine, err = native.NewEnforcer(definition, adapter)
	}
	if err != nil {
		return nil, err
	}
	engine.EnableAutoSave(false)
	if err := engine.BuildRoleLinks(); err != nil {
		return nil, err
	}
	return engine, nil
}

func (p *Provider) Can(ctx context.Context, subject, action, resource string, _ permissions.Evaluation) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if subject == "" || action == "" || resource == "" {
		return false, nil
	}
	values := valuesFor(p.request, subject, action, resource)
	request := make([]any, len(values))
	for i, value := range values {
		request[i] = value
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	allowed, err := p.engine.Enforce(request...)
	if err != nil {
		return false, errPolicy
	}
	return allowed, nil
}

func (p *Provider) Assign(ctx context.Context, subject, role, scope string) error {
	if scope != "" {
		return permissions.ErrScopeUnsupported
	}
	if !validField(subject) || !validField(role) || subject == role {
		return permissions.ErrInvalidGrant
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if exists, err := p.exists(role); err != nil || !exists {
		if err == nil {
			err = permissions.ErrRoleNotFound
		}
		return err
	}
	return p.mutate(ctx, func(engine *native.Enforcer) (bool, error) { return engine.AddRoleForUser(subject, role) })
}

func (p *Provider) Revoke(ctx context.Context, subject, role, scope string) error {
	if scope != "" {
		return permissions.ErrScopeUnsupported
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.mutate(ctx, func(engine *native.Enforcer) (bool, error) { return engine.DeleteRoleForUser(subject, role) })
}

func (p *Provider) GetRoles(ctx context.Context, subject string) ([]permissions.Role, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	names, err := p.engine.GetRolesForUser(subject)
	if err != nil {
		return nil, errPolicy
	}
	result := make([]permissions.Role, 0, len(names))
	for _, name := range names {
		role := p.roles[name]
		if role.ID == "" {
			role.ID, role.Name = name, name
		}
		role.Permissions, err = p.grants(name)
		if err != nil {
			return nil, err
		}
		result = append(result, role)
	}
	return result, nil
}

func (p *Provider) CreateRole(ctx context.Context, spec permissions.CreateRole) (permissions.Role, error) {
	if err := ctx.Err(); err != nil {
		return permissions.Role{}, err
	}
	if !validField(spec.Name) {
		return permissions.Role{}, permissions.ErrInvalidGrant
	}
	grants := make([]permissions.Permission, 0, len(spec.Permissions))
	rules := make([][]string, 0, len(spec.Permissions))
	seen := make(map[[2]string]bool, len(spec.Permissions))
	ids := make(map[string]bool, len(spec.Permissions))
	for _, grant := range spec.Permissions {
		permission, err := prepare(grant)
		if err != nil {
			return permissions.Role{}, err
		}
		key := [2]string{permission.Action, permission.Resource}
		if seen[key] || ids[permission.ID] {
			return permissions.Role{}, permissions.ErrPermissionExists
		}
		seen[key], ids[permission.ID] = true, true
		grants = append(grants, permission)
		rules = append(rules, valuesFor(p.policy, spec.Name, permission.Action, permission.Resource))
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return permissions.Role{}, err
	}
	if exists, err := p.exists(spec.Name); err != nil || exists {
		if err == nil {
			err = permissions.ErrRoleExists
		}
		return permissions.Role{}, err
	}
	if len(rules) != 0 {
		if err := p.mutate(ctx, func(engine *native.Enforcer) (bool, error) { return engine.AddPolicies(rules) }); err != nil {
			return permissions.Role{}, err
		}
	}
	p.nextID++
	role := permissions.Role{ID: "role-" + strconv.FormatUint(p.nextID, 10), Name: spec.Name, Description: spec.Description,
		Permissions: grants}
	p.roles[role.Name], p.roleIDs[role.ID] = role, role.Name
	role.Permissions = append([]permissions.Permission{}, grants...)
	return role, nil
}

func (p *Provider) DeleteRole(ctx context.Context, id string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	name := p.roleIDs[id]
	if name == "" {
		name = id
		if p.roles[name].ID != "" {
			return nil
		}
	}
	if name == "" {
		return nil
	}
	if err := p.mutate(ctx, func(engine *native.Enforcer) (bool, error) { return engine.DeleteRole(name) }); err != nil {
		return err
	}
	delete(p.roleIDs, p.roles[name].ID)
	delete(p.roles, name)
	return nil
}

func (p *Provider) GetPermissions(ctx context.Context, role string) ([]permissions.Permission, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.grants(role)
}

func (p *Provider) AddPermission(ctx context.Context, role string, grant permissions.Permission) error {
	permission, err := prepare(grant)
	if err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	existing, err := p.grants(role)
	if err != nil {
		return err
	}
	current, hasRole := p.roles[role]
	if !hasRole && len(existing) == 0 {
		known, err := p.exists(role)
		if err != nil {
			return err
		}
		if !known {
			return permissions.ErrRoleNotFound
		}
	}
	for _, candidate := range existing {
		if candidate.ID == permission.ID || candidate.Action == permission.Action && candidate.Resource == permission.Resource {
			return permissions.ErrPermissionExists
		}
	}
	if err := p.mutate(ctx, func(engine *native.Enforcer) (bool, error) {
		return engine.AddPolicy(valuesFor(p.policy, role, permission.Action, permission.Resource))
	}); err != nil {
		return err
	}
	current.Permissions = append(current.Permissions, permission)
	p.roles[role] = current
	return nil
}

func (p *Provider) RemovePermission(ctx context.Context, role, id string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	grants, err := p.grants(role)
	if err != nil {
		return err
	}
	for _, candidate := range grants {
		if candidate.ID != id {
			continue
		}
		if err := p.mutate(ctx, func(engine *native.Enforcer) (bool, error) {
			return engine.RemovePolicy(valuesFor(p.policy, role, candidate.Action, candidate.Resource))
		}); err != nil {
			return err
		}
		if current, ok := p.roles[role]; ok {
			for i, grant := range current.Permissions {
				if grant.ID == id {
					current.Permissions = append(current.Permissions[:i], current.Permissions[i+1:]...)
					break
				}
			}
			p.roles[role] = current
		}
		break
	}
	return nil
}

func prepare(permission permissions.Permission) (permissions.Permission, error) {
	if len(permission.Conditions) != 0 {
		return permissions.Permission{}, permissions.ErrConditionsUnsupported
	}
	if !validField(permission.Action) || !validField(permission.Resource) {
		return permissions.Permission{}, permissions.ErrInvalidGrant
	}
	return permissions.Prepare(permission)
}

func validField(value string) bool {
	return value != "" && len(value) <= 4096 && strings.TrimSpace(value) == value && !strings.ContainsAny(value, "\x00\r\n")
}

func (p *Provider) exists(role string) (bool, error) {
	if p.roles[role].ID != "" {
		return true, nil
	}
	if role == "" {
		return false, nil
	}
	rules, err := p.rules(role)
	if err != nil || len(rules) != 0 {
		return len(rules) != 0, err
	}
	members, err := p.engine.GetFilteredGroupingPolicy(1, role)
	if err != nil {
		return false, errPolicy
	}
	return len(members) != 0, nil
}

func (p *Provider) rules(role string) ([][]string, error) {
	index, err := p.engine.GetFieldIndex("p", "sub")
	if err != nil {
		return nil, errPolicy
	}
	rules, err := p.engine.GetFilteredPolicy(index, role)
	if err != nil {
		return nil, errPolicy
	}
	return rules, nil
}

func (p *Provider) grants(role string) ([]permissions.Permission, error) {
	if role == "" {
		return []permissions.Permission{}, nil
	}
	rules, err := p.rules(role)
	if err != nil {
		return nil, err
	}
	grants := make([]permissions.Permission, 0, len(rules))
	for _, rule := range rules {
		if len(rule) != len(p.policy) {
			return nil, errPolicy
		}
		var permission permissions.Permission
		allowed := true
		for i, field := range p.policy {
			switch field {
			case "act":
				permission.Action = rule[i]
			case "obj":
				permission.Resource = rule[i]
			case "eft":
				allowed = rule[i] == "allow"
			}
		}
		if !allowed {
			continue
		}
		for _, native := range p.roles[role].Permissions {
			if native.Action == permission.Action && native.Resource == permission.Resource {
				permission.ID = native.ID
				break
			}
		}
		if permission.ID == "" {
			raw := sha256.Sum256([]byte(strings.Join(rule, "\x00")))
			permission.ID = "perm-" + hex.EncodeToString(raw[:16])
		}
		grants = append(grants, permission)
	}
	return grants, nil
}

func valuesFor(fields []string, subject, action, resource string) []string {
	values := map[string]string{"sub": subject, "act": action, "obj": resource, "eft": "allow"}
	rule := make([]string, len(fields))
	for i, field := range fields {
		rule[i] = values[field]
	}
	return rule
}

// Apply each change to a fresh engine. Readers keep the last valid policy if
// the mutation or persistence fails.
func (p *Provider) mutate(ctx context.Context, change func(*native.Enforcer) (bool, error)) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	next, err := openEngine(p.engine.GetModel().Copy(), nil)
	if err != nil {
		return errPolicy
	}
	changed, err := change(next)
	if err != nil {
		return errPolicy
	}
	if !changed {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	switch {
	case p.config.Adapter != nil:
		err = p.config.Adapter.SavePolicy(next.GetModel())
	case p.config.PolicyPath != "":
		err = saveFile(p.config.PolicyPath, next.GetModel())
	}
	if err != nil {
		return errPolicy
	}
	p.engine = next
	return nil
}

func saveFile(path string, definition model.Model) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".go-casbin-*")
	if err != nil {
		return err
	}
	temp := file.Name()
	defer os.Remove(temp)
	defer file.Close()
	writer := csv.NewWriter(file)
	for _, section := range []string{"p", "g"} {
		for _, name := range slices.Sorted(maps.Keys(definition[section])) {
			for _, rule := range definition[section][name].Policy {
				for _, field := range rule {
					if !validField(field) {
						return permissions.ErrInvalidGrant
					}
				}
				if err := writer.Write(append([]string{name}, rule...)); err != nil {
					return err
				}
			}
		}
	}
	writer.Flush()
	if err := writer.Error(); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(temp, path)
}
