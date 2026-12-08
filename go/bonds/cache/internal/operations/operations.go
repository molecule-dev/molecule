// Package operations shares portable bulk and coalescing cache operations.
package operations

import (
	"context"
	"slices"

	"golang.org/x/sync/singleflight"

	"github.com/molecule-dev/molecule/go/core/cache"
)

// Store is the subset needed for portable cache operations.
type Store interface {
	Get(context.Context, string) ([]byte, bool, error)
	Set(context.Context, string, []byte, cache.Options) error
	Delete(context.Context, string) (bool, error)
}

// Operations provides common behavior over an injected cache store.
type Operations struct {
	Store Store
	loads singleflight.Group
}

// Has reports whether a value is present.
func (o *Operations) Has(ctx context.Context, key string) (bool, error) {
	_, found, err := o.Store.Get(ctx, key)
	return found, err
}

// GetMany returns all present entries.
func (o *Operations) GetMany(ctx context.Context, keys []string) (map[string][]byte, error) {
	result := make(map[string][]byte, len(keys))
	for _, key := range keys {
		value, found, err := o.Store.Get(ctx, key)
		if err != nil {
			return nil, err
		}
		if found {
			result[key] = value
		}
	}
	return result, nil
}

// SetMany stores entries in order and returns the first failure.
func (o *Operations) SetMany(ctx context.Context, entries []cache.Entry, options cache.Options) error {
	for _, entry := range entries {
		if err := o.Store.Set(ctx, entry.Key, entry.Value, options); err != nil {
			return err
		}
	}
	return nil
}

// DeleteMany removes entries and counts the keys found.
func (o *Operations) DeleteMany(ctx context.Context, keys []string) (int, error) {
	count := 0
	for _, key := range keys {
		deleted, err := o.Store.Delete(ctx, key)
		if err != nil {
			return count, err
		}
		if deleted {
			count++
		}
	}
	return count, nil
}

// GetOrSet loads a value only once per key and provider instance.
func (o *Operations) GetOrSet(ctx context.Context, key string, load func(context.Context) ([]byte, error), options cache.Options) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if load == nil {
		return nil, cache.ErrFactory
	}
	result := o.loads.DoChan(key, func() (any, error) {
		value, found, err := o.Store.Get(ctx, key)
		if err != nil || found {
			return value, err
		}
		value, err = load(ctx)
		if err != nil {
			return nil, err
		}
		return value, o.Store.Set(ctx, key, value, options)
	})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case value := <-result:
		if value.Err != nil {
			return nil, value.Err
		}
		return slices.Clone(value.Val.([]byte)), nil
	}
}
