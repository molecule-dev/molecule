package permissions

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrUnbonded = errors.New("permissions provider is not configured")

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err == nil {
		return provider, nil
	}
	translator, _ := bond.GetSingleton[i18n.Provider](registry, i18n.Category)
	message := i18n.Translate(translator, "permissions.error.noProvider", nil, i18n.Options{
		Fallback: "Permissions provider not configured. Bond one first using bond('permissions', provider).",
	})
	return nil, providerError{message: message, cause: err}
}

func HasProvider(registry *bond.Registry) bool {
	_, found := bond.GetSingleton[Provider](registry, Category)
	return found
}

func Can(ctx context.Context, registry *bond.Registry, subject, action, resource string, evaluation Evaluation) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	return provider.Can(ctx, subject, action, resource, evaluation)
}

func Assign(ctx context.Context, registry *bond.Registry, subject, role, scope string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Assign(ctx, subject, role, scope)
}

func Revoke(ctx context.Context, registry *bond.Registry, subject, role, scope string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Revoke(ctx, subject, role, scope)
}

func GetRoles(ctx context.Context, registry *bond.Registry, subject string) ([]Role, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetRoles(ctx, subject)
}

func Create(ctx context.Context, registry *bond.Registry, input CreateRole) (Role, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Role{}, err
	}
	return provider.CreateRole(ctx, input)
}

func DeleteRole(ctx context.Context, registry *bond.Registry, id string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.DeleteRole(ctx, id)
}

func GetPermissions(ctx context.Context, registry *bond.Registry, role string) ([]Permission, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetPermissions(ctx, role)
}

func AddPermission(ctx context.Context, registry *bond.Registry, role string, permission Permission) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.AddPermission(ctx, role, permission)
}

func RemovePermission(ctx context.Context, registry *bond.Registry, role, permissionID string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.RemovePermission(ctx, role, permissionID)
}

type providerError struct {
	message string
	cause   error
}

func (e providerError) Error() string        { return e.message }
func (e providerError) Unwrap() error        { return e.cause }
func (e providerError) Is(target error) bool { return target == ErrUnbonded }
