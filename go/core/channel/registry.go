package channel

import (
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrProvider = errors.New("channel: configure an application messaging provider")
var ErrNamedProvider = errors.New("channel: the requested messaging provider is unavailable")

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Bind(registry, Category, provider)
}

// SetNamedProvider bonds a channel without changing an existing default.
// When there is no default, the first named provider fills that slot.
func SetNamedProvider(registry *bond.Registry, name string, provider Provider) error {
	return bond.ReplaceNamedWithDefault(registry, Category, name, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.GetSingleton[Provider](registry, Category)
}

func GetNamedProvider(registry *bond.Registry, name string) (Provider, bool) {
	return bond.GetNamed[Provider](registry, Category, name)
}

func GetAllProviders(registry *bond.Registry) (map[string]Provider, error) {
	return bond.Named[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry, name string) bool {
	if name == "" {
		_, exists := GetProvider(registry)
		return exists
	}
	_, exists := GetNamedProvider(registry, name)
	return exists
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrProvider, err)
	}
	return provider, nil
}

func RequireNamedProvider(registry *bond.Registry, name string) (Provider, error) {
	provider, err := bond.RequireNamed[Provider](registry, Category, name)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrNamedProvider, err)
	}
	return provider, nil
}
