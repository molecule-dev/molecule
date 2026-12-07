// Package bond provides application-scoped provider registration.
package bond

import (
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strings"
	"sync"
)

// Registry holds singleton and named providers. Its zero value is usable.
// A Registry must not be copied after first use.
type Registry struct {
	mu         sync.RWMutex
	singleton  map[string]any
	named      map[string]map[string]any
	namedOrder map[string][]string
}

// Register bonds a default provider in the category. Replace explicitly to
// change an existing default.
func Register[T any](registry *Registry, category string, provider T) error {
	return register(registry, category, "", provider, false)
}

// RegisterNamed bonds a provider under a unique name within the category.
func RegisterNamed[T any](registry *Registry, category, name string, provider T) error {
	if !validKey(name) {
		return fmt.Errorf("bond: invalid provider name")
	}
	return register(registry, category, name, provider, false)
}

// Replace sets the default provider for a category and can replace a prior bond.
func Replace[T any](registry *Registry, category string, provider T) error {
	return register(registry, category, "", provider, true)
}

// ReplaceNamed installs or replaces a particular named provider.
func ReplaceNamed[T any](registry *Registry, category, name string, provider T) error {
	if !validKey(name) {
		return fmt.Errorf("bond: invalid provider name")
	}
	return register(registry, category, name, provider, true)
}

func register(r *Registry, category, name string, provider any, replace bool) error {
	if r == nil || !validKey(category) {
		return fmt.Errorf("bond: registry and category are required")
	}
	if nilProvider(provider) {
		return fmt.Errorf("bond: provider for %q is nil", category)
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	if name == "" {
		if r.singleton == nil {
			r.singleton = make(map[string]any)
		}
		return set(r.singleton, category, provider, replace)
	}
	if r.named == nil {
		r.named = make(map[string]map[string]any)
		r.namedOrder = make(map[string][]string)
	}
	if r.named[category] == nil {
		r.named[category] = make(map[string]any)
	}
	if _, present := r.named[category][name]; !present {
		r.namedOrder[category] = append(r.namedOrder[category], name)
	}
	return set(r.named[category], name, provider, replace)
}

func validKey(key string) bool { return key != "" && key == strings.TrimSpace(key) }

func nilProvider(provider any) bool {
	value := reflect.ValueOf(provider)
	switch value.Kind() {
	case reflect.Invalid:
		return true
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		return value.IsNil()
	default:
		return false
	}
}

func set(providers map[string]any, key string, provider any, replace bool) error {
	if _, present := providers[key]; present && !replace {
		return fmt.Errorf("bond: %q is already registered", key)
	}
	providers[key] = provider
	return nil
}

// Get resolves the default provider. When no explicit default was registered,
// the sole named provider acts as the default. Multiple names are ambiguous.
func Get[T any](r *Registry, category string) (T, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	provider, present := r.singleton[category]
	if !present && len(r.named[category]) == 1 {
		for _, provider = range r.named[category] {
			break
		}
	}
	typed, ok := provider.(T)
	return typed, ok
}

// GetNamed resolves only the requested category and provider name.
func GetNamed[T any](r *Registry, category, name string) (T, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	value, ok := r.named[category][name].(T)
	return value, ok
}

// Require resolves the default bond or returns a startup configuration error.
func Require[T any](r *Registry, category string) (T, error) {
	provider, ok := Get[T](r, category)
	if !ok {
		return provider, fmt.Errorf("bond: no unambiguous default %q provider implementing %v", category, reflect.TypeFor[T]())
	}
	return provider, nil
}

// RequireNamed resolves a named bond or returns a configuration error.
func RequireNamed[T any](r *Registry, category, name string) (T, error) {
	provider, ok := GetNamed[T](r, category, name)
	if !ok {
		return provider, fmt.Errorf("bond: no %q provider named %q implementing %v", category, name, reflect.TypeFor[T]())
	}
	return provider, nil
}

// Named returns a snapshot of named providers where all implement T.
func Named[T any](r *Registry, category string) (map[string]T, error) {
	r.mu.RLock()
	snapshot := maps.Clone(r.named[category])
	r.mu.RUnlock()

	result := make(map[string]T, len(snapshot))
	for name, value := range snapshot {
		provider, ok := value.(T)
		if !ok {
			return nil, fmt.Errorf("bond: %q provider named %q does not implement %v", category, name, reflect.TypeFor[T]())
		}
		result[name] = provider
	}
	return result, nil
}

// NamedProvider is a named bond in registration order.
type NamedProvider[T any] struct {
	Name     string
	Provider T
}

// NamedList returns a typed snapshot in registration order. Replacing an
// existing bond retains its position.
func NamedList[T any](r *Registry, category string) ([]NamedProvider[T], error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	result := make([]NamedProvider[T], 0, len(r.namedOrder[category]))
	for _, name := range r.namedOrder[category] {
		provider, ok := r.named[category][name].(T)
		if !ok {
			return nil, fmt.Errorf("bond: %q provider named %q does not implement %v", category, name, reflect.TypeFor[T]())
		}
		result = append(result, NamedProvider[T]{name, provider})
	}
	return result, nil
}

// Remove unbonds the explicit default for the category.
func (r *Registry) Remove(category string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, present := r.singleton[category]
	delete(r.singleton, category)
	return present
}

// RemoveNamed unbonds one named provider and reports whether it was registered.
func (r *Registry) RemoveNamed(category, name string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	providers := r.named[category]
	_, present := providers[name]
	delete(providers, name)
	if present {
		r.namedOrder[category] = slices.DeleteFunc(r.namedOrder[category], func(entry string) bool { return entry == name })
	}
	if len(providers) == 0 {
		delete(r.named, category)
		delete(r.namedOrder, category)
	}
	return present
}

// Clear removes all bonds in the category.
func (r *Registry) Clear(category string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.singleton, category)
	delete(r.named, category)
	delete(r.namedOrder, category)
}
