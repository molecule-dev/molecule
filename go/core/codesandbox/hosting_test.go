package codesandbox

import (
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type fixtureProvider struct{ Provider }

type fixtureHost struct {
	fixtureProvider
	capabilities HostingCapabilities
}

func (fixtureProvider) Name() string { return "go-sandbox-fixture" }

func (provider fixtureHost) HostingCapabilities() HostingCapabilities { return provider.capabilities }

func TestRequireHostingProvider(t *testing.T) {
	var registry bond.Registry
	if _, err := RequireHostingProvider(&registry, "go-default"); !errors.Is(err, ErrNoProvider) {
		t.Fatal("unbound hosting category did not return a configuration error")
	}
	for name, provider := range map[string]Provider{
		"go-undeclared": fixtureProvider{},
		"go-private":    fixtureHost{capabilities: HostingCapabilities{LongLived: true}},
		"go-temporary":  fixtureHost{capabilities: HostingCapabilities{Routable: true}},
		"go-public":     fixtureHost{capabilities: HostingCapabilities{LongLived: true, Routable: true}},
	} {
		if err := SetProvider(&registry, name, provider); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"go-undeclared", "go-private", "go-temporary"} {
		if _, err := RequireHostingProvider(&registry, name); !errors.Is(err, ErrUnsupported) {
			t.Fatal("provider without both infrastructure guarantees was accepted")
		}
	}
	if provider, err := RequireHostingProvider(&registry, "go-public"); err != nil || provider == nil {
		t.Fatal("the provider's explicit public hosting guarantees were lost")
	}
}
