// Package externalauth verifies user identity with an external issuer.
package externalauth

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "external-auth"

var ErrUnbonded = errors.New("external authentication provider is not configured")

type User struct {
	UserID string  `json:"userId"`
	Email  *string `json:"email,omitempty"`
}

type Provider interface {
	// VerifyUserToken returns nil when the token cannot establish an identity.
	VerifyUserToken(context.Context, string) (*User, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func VerifyUserToken(ctx context.Context, registry *bond.Registry, token string) (*User, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.VerifyUserToken(ctx, token)
}
