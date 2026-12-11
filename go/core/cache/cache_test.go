package cache_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/cache/memory"
	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type basicStore struct{ cache.Store }

func TestCacheAccessorsAndOptionalNativeLoader(t *testing.T) {
	var registry, unrelated bond.Registry
	if _, _, err := cache.Get[int](t.Context(), &registry, "go-cache"); !errors.Is(err, cache.ErrUnbonded) {
		t.Fatalf("cache access without a bonded provider: %v", err)
	}
	for _, useNative := range []bool{true, false} {
		name := "basic store"
		if useNative {
			name = "native loader"
		}
		t.Run(name, func(t *testing.T) {
			now := time.Unix(1234, 0)
			backend, err := memory.New(memory.Config{CleanupInterval: -1, Clock: func() time.Time { return now }})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { backend.Close() })
			var provider cache.Store = backend
			if !useNative {
				provider = basicStore{backend}
			}
			if err := cache.SetProvider(&registry, provider); err != nil || !cache.HasProvider(&registry) || cache.HasProvider(&unrelated) {
				t.Fatalf("cache provider was not applied to its registry: %v", err)
			}
			failedFactory := errors.New("go-retry-factory")
			if _, err := cache.GetOrSet(t.Context(), &registry, "go-cache", func(context.Context) (int, error) {
				return 0, failedFactory
			}, cache.Options{}); !errors.Is(err, failedFactory) {
				t.Fatalf("cache lost the factory failure: %v", err)
			}
			calls := 0
			factory := func(context.Context) (int, error) { calls++; return 0, nil }
			options := cache.Options{TTL: time.Minute, Tags: []string{"go-cache-tag"}}
			for range 2 {
				if got, err := cache.GetOrSet(t.Context(), &registry, "go-cache", factory, options); err != nil || got != 0 {
					t.Fatalf("cache-aside lookup lost a valid JSON zero value: %v", err)
				}
			}
			if calls != 1 {
				t.Fatal("an existing JSON zero value was treated as a cache miss")
			}
			if hit, err := cache.Has(t.Context(), &registry, "go-cache"); err != nil || !hit {
				t.Fatalf("existing cache-aside key did not report a hit: %v", err)
			}
			if err := backend.InvalidateTag(t.Context(), "go-cache-tag"); err != nil {
				t.Fatal(err)
			}
			if _, found, err := cache.Get[int](t.Context(), &registry, "go-cache"); err != nil || found {
				t.Fatalf("cache-aside call lost its invalidation tags: %v", err)
			}
			if err := cache.Set(t.Context(), &registry, "go-null", (*int)(nil), options); err != nil {
				t.Fatal(err)
			}
			if got, found, err := cache.Get[*int](t.Context(), &registry, "go-null"); err != nil || !found || got != nil {
				t.Fatalf("cache did not distinguish JSON null from an absent entry: %v", err)
			}
			now = now.Add(2 * time.Minute)
			if found, err := cache.Has(t.Context(), &registry, "go-null"); err != nil || found {
				t.Fatalf("expired entry was reported as a cache hit: %v", err)
			}
			if removed, err := cache.Delete(t.Context(), &registry, "go-null"); err != nil || removed {
				t.Fatalf("deleting an entry already removed by expiry reported a hit: %v", err)
			}
		})
	}
}
