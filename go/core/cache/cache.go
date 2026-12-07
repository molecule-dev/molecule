// Package cache defines the application cache bond.
package cache

import (
	"context"
	"encoding/json"
	"time"
)

// Category is the cache provider bond category.
const Category = "cache"

// Options configures an entry lifetime and its invalidation tags. A zero TTL
// uses the bond's default. A negative TTL is invalid.
type Options struct {
	TTL  time.Duration
	Tags []string
}

// Entry is a cache key and its serialized value.
type Entry struct {
	Key   string
	Value []byte
}

// Provider supplies cache storage, bulk operations, and scoped invalidation.
// Get returns a separate found flag so an empty value is still a hit.
type Provider interface {
	Get(context.Context, string) ([]byte, bool, error)
	Set(context.Context, string, []byte, Options) error
	Delete(context.Context, string) (bool, error)
	Has(context.Context, string) (bool, error)
	GetMany(context.Context, []string) (map[string][]byte, error)
	SetMany(context.Context, []Entry, Options) error
	DeleteMany(context.Context, []string) (int, error)
	InvalidateTag(context.Context, string) error
	Clear(context.Context) error
	GetOrSet(context.Context, string, func(context.Context) ([]byte, error), Options) ([]byte, error)
	Ping(context.Context) error
	Close() error
}

// ReadJSON decodes a typed value from a cache.
func ReadJSON[T any](ctx context.Context, provider Provider, key string) (value T, found bool, err error) {
	data, found, err := provider.Get(ctx, key)
	if !found || err != nil {
		return value, found, err
	}
	err = json.Unmarshal(data, &value)
	return value, true, err
}

// WriteJSON serializes and stores a value.
func WriteJSON[T any](ctx context.Context, provider Provider, key string, value T, options Options) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return provider.Set(ctx, key, data, options)
}
