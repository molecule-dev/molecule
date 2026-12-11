package password_test

import (
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type fixedProvider struct{}

func (fixedProvider) Hash(string) (string, error) { return "go-fixed-hash", nil }
func (fixedProvider) Compare(_, hash string) (bool, error) {
	return hash == "go-fixed-hash", nil
}

func TestPasswordProviderRegistryAndDelegation(t *testing.T) {
	t.Parallel()
	var first, second bond.Registry
	for _, registry := range []*bond.Registry{nil, &first, &second} {
		if password.HasProvider(registry) {
			t.Fatal("empty registry reported a provider")
		}
		if _, err := password.GetProvider(registry); !errors.Is(err, password.ErrUnbonded) {
			t.Fatalf("missing provider: %v", err)
		}
		if _, err := password.Hash(registry, "go-example-password"); !errors.Is(err, password.ErrUnbonded) {
			t.Fatalf("hash with no provider: %v", err)
		}
		if _, err := password.Compare(registry, "go-example-password", ""); !errors.Is(err, password.ErrUnbonded) {
			t.Fatalf("compare with no provider: %v", err)
		}
	}
	if err := password.SetProvider(&first, fixedProvider{}); err != nil {
		t.Fatal(err)
	}
	if !password.HasProvider(&first) || password.HasProvider(&second) {
		t.Fatal("provider leaked across independent registries")
	}
	encoded, err := password.Hash(&first, "go-example-password")
	if err != nil || encoded != "go-fixed-hash" {
		t.Fatalf("fixed-work provider did not hash: %v", err)
	}
	if _, err = password.HashWithCost(&first, "go-example-password", 4); !errors.Is(err, password.ErrCostUnsupported) {
		t.Fatalf("explicit work factor was not rejected: %v", err)
	}
	var invalid *fixedProvider
	if err := password.SetProvider(&first, invalid); err == nil {
		t.Fatal("typed nil provider was accepted")
	}
	provider, err := bcrypt.New(5)
	if err != nil {
		t.Fatal(err)
	}
	if err := password.SetProvider(&first, provider); err != nil {
		t.Fatal(err)
	}
	if got, err := password.GetProvider(&first); err != nil || got != provider {
		t.Fatalf("provider was not replaced: %v", err)
	}
	encoded, err = password.HashWithCost(&first, "go-example-password", 4)
	if err != nil || len(encoded) != 60 || encoded[:7] != "$2b$04$" {
		t.Fatalf("explicit bcrypt work factor not forwarded: %v", err)
	}
	if match, err := password.Compare(&first, "go-example-password", encoded); err != nil || !match {
		t.Fatalf("comparison was not forwarded: %v", err)
	}
}

func TestDefaultBcryptCost(t *testing.T) {
	t.Parallel()
	for input, want := range map[string]int{
		"": 12, "0": 12, "not-a-number": 12, "12.5": 12, " 14 ": 14,
		"4": 10, "-6": 10, "32": 16, "1e20": 16, "NaN": 12, "Inf": 12,
	} {
		if got := password.DefaultBcryptCost(input); got != want {
			t.Errorf("cost for %q was %d, want %d", input, got, want)
		}
	}
}
