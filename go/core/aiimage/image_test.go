package aiimage

import (
	"context"
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type fakeImages string

func (p fakeImages) Name() string { return string(p) }
func (fakeImages) Generate(context.Context, Generate) (Result, error) {
	return Result{}, nil
}

func TestImageProvidersResolvePerRegistry(t *testing.T) {
	first, second := new(bond.Registry), new(bond.Registry)
	if HasProvider(nil) || HasProvider(first) {
		t.Fatal("empty registries advertised a provider")
	}
	if _, err := RequireProvider(first); !errors.Is(err, ErrNoProvider) {
		t.Fatal("missing provider did not produce the configuration error")
	}
	if err := SetProvider(first, nil); err == nil {
		t.Fatal("nil provider was registered")
	}
	if err := SetProvider(first, fakeImages("go-image-1")); err != nil {
		t.Fatal(err)
	}
	if err := SetProvider(first, fakeImages("go-image-2")); err != nil {
		t.Fatal(err)
	}
	active, err := RequireProvider(first)
	if err != nil || active.Name() != "go-image-2" || !HasProvider(first) || HasProvider(second) {
		t.Fatal("explicit replacement leaked across registries or did not take effect")
	}
	if err := bond.RegisterNamed[Provider](second, Category, "go-named", fakeImages("go-named")); err != nil {
		t.Fatal(err)
	}
	if resolved, ok := GetProvider(second); !ok || resolved.Name() != "go-named" {
		t.Fatal("single generic named bond is not available through the typed API")
	}
}
