package bond

import "fmt"

type Operation string

const (
	Bonded   Operation = "bonded"
	Unbonded Operation = "unbonded"
	Cleared  Operation = "cleared"
)

// Event describes a successful registration or removal without provider data.
type Event struct {
	Operation Operation
	Category  string
	Name      string
}

type Config struct {
	// Strict makes Bind and BindNamed reject duplicate providers.
	Strict bool
	// Observe receives value-free events and can call back into the registry.
	// Calls may be concurrent.
	Observe func(Event)
}

func (r *Registry) Configure(config Config) {
	if r != nil {
		r.mu.Lock()
		r.config = config
		r.mu.Unlock()
	}
}

// Bind applies the registry's configuration to a singleton registration.
func Bind[T any](registry *Registry, category string, provider T) error {
	if nilProvider(provider) && registry != nil && validKey(category) {
		registry.Remove(category)
		return nil
	}
	return register(registry, category, "", provider, configured)
}

// BindNamed applies the registry's configuration to a named registration.
func BindNamed[T any](registry *Registry, category, name string, provider T) error {
	if !validKey(name) {
		return fmt.Errorf("bond: invalid provider name")
	}
	return register(registry, category, name, provider, configured)
}

func (r *Registry) finish(event Event, changed bool) {
	observe := r.config.Observe
	r.mu.Unlock()
	if changed && observe != nil {
		defer func() { _ = recover() }()
		observe(event)
	}
}
