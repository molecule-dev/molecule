package analytics

import (
	"context"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type registryProxy struct{ registry *bond.Registry }

// NewBondProxy resolves the current analytics provider on each call. It is safe
// to use for optional instrumentation before a provider is configured.
func NewBondProxy(registry *bond.Registry) Provider { return registryProxy{registry} }

func (p registryProxy) active() Provider {
	provider, _ := GetProvider(p.registry)
	if _, proxy := provider.(registryProxy); proxy {
		return nil
	}
	return provider
}

func (p registryProxy) Identify(ctx context.Context, user User) error {
	if provider := p.active(); provider != nil {
		return provider.Identify(ctx, user)
	}
	return nil
}

func (p registryProxy) Track(ctx context.Context, event Event) error {
	if provider := p.active(); provider != nil {
		return provider.Track(ctx, event)
	}
	return nil
}

func (p registryProxy) Page(ctx context.Context, page PageView) error {
	if provider := p.active(); provider != nil {
		return provider.Page(ctx, page)
	}
	return nil
}
