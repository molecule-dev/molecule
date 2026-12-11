package processlifecycle

import (
	"errors"
	"slices"
	"sync"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Bindings holds application-scoped registrations made before a provider is selected.
type Bindings struct {
	mu       sync.Mutex
	registry *bond.Registry
	items    []*registration
}

type registration struct {
	apply   func(Provider) (func(), error)
	release func()
}

func NewBindings(registry *bond.Registry) *Bindings {
	if registry == nil {
		registry = new(bond.Registry)
	}
	return &Bindings{registry: registry}
}

func (b *Bindings) Provider() (Provider, error) { return GetProvider(b.registry) }

// SetProvider installs every queued registration and activates the provider
// only after registration succeeds. Callers manage the prior provider's process lifetime.
func (b *Bindings) SetProvider(provider Provider) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	var check bond.Registry
	if err := SetProvider(&check, provider); err != nil {
		return err
	}
	active := make([]func(), 0, len(b.items))
	for _, item := range b.items {
		release, err := item.apply(provider)
		if err != nil {
			releaseAll(active)
			return err
		}
		active = append(active, release)
	}
	if err := SetProvider(b.registry, provider); err != nil {
		releaseAll(active)
		return err
	}
	for i, item := range b.items {
		if item.release != nil {
			item.release()
		}
		item.release = active[i]
	}
	return nil
}

func releaseAll(releases []func()) {
	for _, release := range releases {
		if release != nil {
			release()
		}
	}
}

func (b *Bindings) register(apply func(Provider) (func(), error)) (func(), error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	item := &registration{apply: apply}
	if provider, err := b.Provider(); err == nil {
		release, err := apply(provider)
		if err != nil {
			return nil, err
		}
		item.release = release
	} else if !errors.Is(err, ErrUnbonded) {
		return nil, err
	}
	b.items = append(b.items, item)
	return sync.OnceFunc(func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		if item.release != nil {
			item.release()
		}
		b.items = slices.DeleteFunc(b.items, func(existing *registration) bool { return existing == item })
	}), nil
}

func (b *Bindings) RegisterReadinessCheck(check Check) (func(), error) {
	return b.register(func(p Provider) (func(), error) { return p.RegisterReadinessCheck(check) })
}

func (b *Bindings) RegisterLivenessCheck(check Check) (func(), error) {
	return b.register(func(p Provider) (func(), error) { return p.RegisterLivenessCheck(check) })
}

func (b *Bindings) RegisterWarmupStep(step WarmupStep) (func(), error) {
	return b.register(func(p Provider) (func(), error) { return p.RegisterWarmupStep(step) })
}

func (b *Bindings) RegisterDrainHook(hook DrainHook) (func(), error) {
	return b.register(func(p Provider) (func(), error) { return p.RegisterDrainHook(hook) })
}

func (b *Bindings) RegisterShutdownHook(hook ShutdownHook) (func(), error) {
	return b.register(func(p Provider) (func(), error) { return p.RegisterShutdownHook(hook) })
}
