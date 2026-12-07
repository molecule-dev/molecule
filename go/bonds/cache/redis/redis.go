// Package redis implements Molecule cache storage on Redis.
package redis

import (
	"context"
	"errors"
	"time"

	native "github.com/redis/go-redis/v9"

	"github.com/molecule-dev/molecule/go/bonds/cache/internal/versioned"
	"github.com/molecule-dev/molecule/go/core/cache"
)

// Config configures a Redis URL and an explicit application namespace.
type Config struct {
	URL        string
	Namespace  string
	DefaultTTL time.Duration
}

// Open constructs and probes a Redis cache. Use an application-specific
// namespace for isolation even when all apps share one Redis database.
func Open(ctx context.Context, cfg Config) (cache.Provider, error) {
	options, err := native.ParseURL(cfg.URL)
	if err != nil {
		return nil, errors.New("cache redis: invalid Redis URL")
	}
	options.ContextTimeoutEnabled = true
	if options.DialTimeout == 0 {
		options.DialTimeout = 2 * time.Second
	}
	if options.ReadTimeout == 0 {
		options.ReadTimeout = 2 * time.Second
	}
	client := native.NewClient(options)
	provider, err := versioned.New(backend{client}, cfg.Namespace, cfg.DefaultTTL)
	if err == nil {
		err = provider.Ping(ctx)
	}
	if err != nil {
		return nil, errors.Join(err, client.Close())
	}
	return provider, nil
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
