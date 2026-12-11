// Package password defines password hashing and verification.
package password

import (
	"errors"
	"math"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the password provider bond category.
const Category = "password"

var (
	// ErrUnbonded indicates that a registry has no default password provider.
	ErrUnbonded = errors.New("password provider is not configured")
	// ErrCostUnsupported indicates that the provider has a fixed work factor.
	ErrCostUnsupported = errors.New("password provider does not support an explicit hashing cost")
)

// Provider creates salted password hashes and verifies them.
type Provider interface {
	Hash(password string) (string, error)
	Compare(password, hash string) (bool, error)
}

// CostProvider is a password provider that accepts a per-call work factor.
type CostProvider interface {
	Provider
	HashWithCost(password string, cost int) (string, error)
}

// CredentialPolicy describes the input bound and a comparison fixture for absent credentials.
// A dummy hash is public and must have the normal algorithm and work factor.
type CredentialPolicy interface {
	Provider
	// MaxPasswordBytes accepts an empty hash when creating new credentials.
	MaxPasswordBytes(hash string) int
	DummyHash() string
}

// SetProvider installs or replaces a registry's default password provider.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// GetProvider resolves the default password provider.
func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

// HasProvider reports whether the registry has a default password provider.
func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

// Hash uses the default provider's configured work factor.
func Hash(registry *bond.Registry, plain string) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.Hash(plain)
}

// HashWithCost hashes using an explicit work factor supported by the provider.
func HashWithCost(registry *bond.Registry, plain string, cost int) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	if configurable, ok := provider.(CostProvider); ok {
		return configurable.HashWithCost(plain, cost)
	}
	return "", ErrCostUnsupported
}

// Compare asks the default provider whether plain matches a stored hash.
func Compare(registry *bond.Registry, plain, encoded string) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	return provider.Compare(plain, encoded)
}

// DefaultBcryptCost interprets SALT_ROUNDS. An unset, invalid or zero value
// selects 12. Other integer values are clamped to the range 10 through 16.
func DefaultBcryptCost(value string) int {
	rounds, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	if err != nil || math.IsNaN(rounds) || math.IsInf(rounds, 0) || rounds == 0 || math.Trunc(rounds) != rounds {
		return 12
	}
	return int(min(max(rounds, 10), 16))
}
