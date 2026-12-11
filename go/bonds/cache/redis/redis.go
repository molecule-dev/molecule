// Package redis implements Molecule cache storage on Redis.
package redis

import (
	"context"
	"errors"
	"time"

	native "github.com/redis/go-redis/v9"

	"github.com/molecule-dev/molecule/go/bonds/cache/internal/versioned"
	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

// Open constructs and probes a Redis cache. Use an application-specific
// namespace for isolation even when all apps share one Redis database.
func Open(ctx context.Context, cfg Config) (cache.Provider, error) {
	provider, err := New(cfg)
	if err != nil {
		return nil, err
	}
	if err := provider.Ping(ctx); err != nil {
		return nil, errors.Join(err, provider.Close())
	}
	return provider, nil
}

// New constructs an application-scoped cache that connects on its first operation.
func New(cfg Config) (cache.Provider, error) {
	client, err := NewClient(cfg)
	if err != nil {
		return nil, err
	}
	var provider cache.Provider
	if cfg.TypeScriptPrefix == "" {
		provider, err = versioned.New(backend{client}, cfg.Namespace, cfg.DefaultTTL)
	} else {
		provider, err = newTypeScriptStore(client, cfg.TypeScriptPrefix, cfg.DefaultTTL)
	}
	if err != nil {
		return nil, errors.Join(err, client.Close())
	}
	return provider, nil
}

// RegisterLifecycleIntegration registers the Redis probe and shutdown hook.
func RegisterLifecycleIntegration(lifecycle processlifecycle.CacheRegistrar, provider cache.Provider) (func(), error) {
	return versioned.RegisterLifecycle(lifecycle, provider, "Redis answers a cache read")
}

type backend struct{ client *native.Client }

func (b backend) Read(ctx context.Context, key string) ([]byte, bool, error) {
	data, err := b.client.Get(ctx, key).Bytes()
	if errors.Is(err, native.Nil) {
		return nil, false, nil
	}
	return data, err == nil, err
}

func (b backend) Write(ctx context.Context, key string, data []byte, ttl time.Duration) error {
	return b.client.Set(ctx, key, data, ttl).Err()
}

func (b backend) Add(ctx context.Context, key string, data []byte) (bool, error) {
	return b.client.SetNX(ctx, key, data, 0).Result()
}

func (b backend) Remove(ctx context.Context, key string) (bool, error) {
	deleted, err := b.client.Del(ctx, key).Result()
	return deleted != 0, err
}

func (b backend) Ping(ctx context.Context) error { return b.client.Ping(ctx).Err() }
func (b backend) Close() error                   { return b.client.Close() }
