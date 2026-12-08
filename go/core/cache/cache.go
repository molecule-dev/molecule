// Package cache defines the application cache bond.
package cache

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the cache provider bond category.
const Category = "cache"

var (
	ErrUnbonded = errors.New("cache provider is not configured")
	ErrFactory  = errors.New("cache: a value factory is required")
)

// Options configures an entry lifetime and invalidation tags. A zero TTL uses
// the bond's default, or requests no expiry when NoExpiration is set. Providers
// that require a finite lifetime reject NoExpiration. Negative TTLs and
// combining NoExpiration with a positive TTL are invalid.
type Options struct {
	TTL          time.Duration
	NoExpiration bool
	Tags         []string
}

// Entry is a cache key and its serialized value.
type Entry struct {
	Key   string
	Value []byte
}

// Store supplies the operations required of every cache provider.
// Get returns a separate found flag so an empty value is still a hit.
type Store interface {
	Get(context.Context, string) ([]byte, bool, error)
	Set(context.Context, string, []byte, Options) error
	Delete(context.Context, string) (bool, error)
	Has(context.Context, string) (bool, error)
}

// Loader provides native cache-aside behavior, such as grouped concurrent loads.
type Loader interface {
	GetOrSet(context.Context, string, func(context.Context) ([]byte, error), Options) ([]byte, error)
}

// Provider supplies the full bulk, tag, and readiness contract.
type Provider interface {
	Store
	Loader
	GetMany(context.Context, []string) (map[string][]byte, error)
	SetMany(context.Context, []Entry, Options) error
	DeleteMany(context.Context, []string) (int, error)
	InvalidateTag(context.Context, string) error
	Clear(context.Context) error
	Ping(context.Context) error
	Close() error
}

// SetProvider installs the app's default cache provider.
func SetProvider(registry *bond.Registry, provider Store) error {
	return bond.Replace(registry, Category, provider)
}

// GetProvider returns the default cache store or ErrUnbonded.
func GetProvider(registry *bond.Registry) (Store, error) {
	if registry != nil {
		if provider, ok := bond.Get[Store](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

// Get decodes a cache entry through the bonded provider.
func Get[T any](ctx context.Context, registry *bond.Registry, key string) (value T, found bool, err error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return value, false, err
	}
	return ReadJSON[T](ctx, provider, key)
}

// Set encodes a value before storing it through the bonded provider.
func Set[T any](ctx context.Context, registry *bond.Registry, key string, value T, options Options) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return WriteJSON(ctx, provider, key, value, options)
}

// Delete returns whether a cached key was present and removed.
func Delete(ctx context.Context, registry *bond.Registry, key string) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	return provider.Delete(ctx, key)
}

// Has checks for a cached key without decoding its value.
func Has(ctx context.Context, registry *bond.Registry, key string) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	return provider.Has(ctx, key)
}

// GetOrSet retrieves an entry or stores the factory result. It uses the
// provider's native cache-aside operation when available.
func GetOrSet[T any](ctx context.Context, registry *bond.Registry, key string, factory func(context.Context) (T, error), options Options) (value T, err error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return value, err
	}
	if factory == nil {
		return value, ErrFactory
	}
	if loader, ok := provider.(Loader); ok {
		data, err := loader.GetOrSet(ctx, key, func(ctx context.Context) ([]byte, error) {
			loaded, err := factory(ctx)
			if err != nil {
				return nil, err
			}
			return json.Marshal(loaded)
		}, options)
		if err != nil {
			return value, err
		}
		err = json.Unmarshal(data, &value)
		return value, err
	}
	value, found, err := ReadJSON[T](ctx, provider, key)
	if err != nil || found {
		return value, err
	}
	value, err = factory(ctx)
	if err != nil {
		return value, err
	}
	return value, WriteJSON(ctx, provider, key, value, options)
}

// ReadJSON decodes a typed value from a cache.
func ReadJSON[T any](ctx context.Context, provider Store, key string) (value T, found bool, err error) {
	data, found, err := provider.Get(ctx, key)
	if !found || err != nil {
		return value, found, err
	}
	err = json.Unmarshal(data, &value)
	return value, true, err
}

// WriteJSON serializes and stores a value.
func WriteJSON[T any](ctx context.Context, provider Store, key string, value T, options Options) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return provider.Set(ctx, key, data, options)
}
