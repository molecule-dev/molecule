// Package permissions defines role- and attribute-based authorization.
package permissions

import (
	"context"
	"errors"
	"math"

	"github.com/molecule-dev/molecule/go/internal/attribute"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const Category = "permissions"

// UserAllowed checks a Molecule user subject and denies access when the
// provider is absent, unavailable, or rejects the requested permission.
func UserAllowed(ctx context.Context, provider Provider, userID, action, resource string) (allowed bool) {
	if provider == nil || userID == "" {
		return false
	}
	defer func() {
		if recover() != nil {
			allowed = false
		}
	}()
	allowed, err := provider.Can(ctx, "user:"+userID, action, resource, Evaluation{})
	return err == nil && allowed
}

var ErrRoleNotFound = errors.New("permissions: role not found")
var ErrRoleExists = errors.New("permissions: role already exists")
var ErrPermissionExists = errors.New("permissions: permission already exists")
var ErrInvalidGrant = errors.New("permissions: invalid grant")
var ErrConditionsUnsupported = errors.New("permissions: provider cannot enforce grant conditions")
var ErrScopeUnsupported = errors.New("permissions: provider cannot enforce scoped assignments")

type Permission struct {
	ID         string         `json:"id"`
	Action     string         `json:"action"`
	Resource   string         `json:"resource"`
	Conditions map[string]any `json:"conditions,omitempty"`
}

type Role struct {
	ID          string       `json:"id"`
	Name        string       `json:"name"`
	Description string       `json:"description,omitempty"`
	Permissions []Permission `json:"permissions"`
	Scope       string       `json:"scope,omitempty"`
}

type CreateRole struct {
	Name, Description string
	Permissions       []Permission
}

// Evaluation carries server-derived scope and attributes for a single decision.
type Evaluation struct {
	Scope      string
	Attributes map[string]any
}

type Provider interface {
	Can(context.Context, string, string, string, Evaluation) (bool, error)
	Assign(context.Context, string, string, string) error
	Revoke(context.Context, string, string, string) error
	GetRoles(context.Context, string) ([]Role, error)
	CreateRole(context.Context, CreateRole) (Role, error)
	DeleteRole(context.Context, string) error
	GetPermissions(context.Context, string) ([]Permission, error)
	AddPermission(context.Context, string, Permission) error
	RemovePermission(context.Context, string, string) error
}

// Prepare copies the supported scalar conditions and allocates an ID if needed.
func Prepare(permission Permission) (Permission, error) {
	if permission.Action == "" || permission.Resource == "" {
		return Permission{}, ErrInvalidGrant
	}
	if permission.ID == "" {
		permission.ID = "perm-" + uuid.New()
	}
	if len(permission.Conditions) == 0 {
		permission.Conditions = nil
		return permission, nil
	}
	conditions := make(map[string]any, len(permission.Conditions))
	for key, value := range permission.Conditions {
		if key == "" {
			return Permission{}, ErrInvalidGrant
		}
		switch value := value.(type) {
		case nil, string, bool:
			conditions[key] = value
		default:
			n, ok := attribute.Number(value)
			if !ok || math.IsNaN(n) || math.IsInf(n, 0) || math.Abs(n) > 1<<53-1 {
				return Permission{}, ErrInvalidGrant
			}
			conditions[key] = n
		}
	}
	permission.Conditions = conditions
	return permission, nil
}

// ConditionsMatch requires every declared attribute to be explicitly present.
func ConditionsMatch(conditions, attributes map[string]any) bool {
	return Evaluation{Attributes: attributes}.MatchesConditions(conditions)
}

// MatchesConditions compares conditions with an evaluation's server-derived
// attributes. A named Scope takes precedence over a duplicate attribute.
func (evaluation Evaluation) MatchesConditions(conditions map[string]any) bool {
	for key, value := range conditions {
		actual, present := evaluation.Attributes[key]
		if key == "scope" && evaluation.Scope != "" {
			actual, present = evaluation.Scope, true
		}
		if !present || !attribute.Equal(value, actual) {
			return false
		}
	}
	return true
}
