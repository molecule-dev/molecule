package uploads

import (
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrProvider = errors.New("uploads: configure an application storage provider")

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrProvider, err)
	}
	return provider, nil
}

func HasProvider(registry *bond.Registry) bool {
	_, found := bond.GetSingleton[Provider](registry, Category)
	return found
}
