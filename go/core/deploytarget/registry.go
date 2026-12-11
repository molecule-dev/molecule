package deploytarget

import (
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrProvider = errors.New("deploy target: the requested publishing provider is unavailable")

func SetProvider(registry *bond.Registry, name string, provider Provider) error {
	return bond.BindNamed(registry, Category, name, provider)
}

func GetProvider(registry *bond.Registry, name string) (Provider, bool) {
	return bond.GetNamed[Provider](registry, Category, name)
}

func HasProvider(registry *bond.Registry, name string) bool {
	_, found := GetProvider(registry, name)
	return found
}

func RequireProvider(registry *bond.Registry, name string) (Provider, error) {
	provider, err := bond.RequireNamed[Provider](registry, Category, name)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrProvider, err)
	}
	return provider, nil
}

func ListProviders(registry *bond.Registry) (map[string]Provider, error) {
	return bond.Named[Provider](registry, Category)
}
