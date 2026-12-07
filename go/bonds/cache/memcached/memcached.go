// Package memcached implements Molecule cache storage on Memcached.
package memcached

import (
	"context"
	"errors"
	"math"
	"net"
	"strings"
	"time"

	"github.com/bradfitz/gomemcache/memcache"

	"github.com/molecule-dev/molecule/go/bonds/cache/internal/versioned"
	"github.com/molecule-dev/molecule/go/core/cache"
)

// Config configures an explicitly namespaced Memcached connection.
type Config struct {
	Servers    []string
	Namespace  string
	DefaultTTL time.Duration
	Timeout    time.Duration
}

// Open constructs and probes a Memcached cache.
func Open(ctx context.Context, cfg Config) (cache.Provider, error) {
	if len(cfg.Servers) == 0 {
		return nil, errors.New("cache memcached: a server is required")
	}
	addresses := make([]string, len(cfg.Servers))
	for i, address := range cfg.Servers {
		address = strings.TrimSpace(address)
		if _, _, err := net.SplitHostPort(address); err != nil {
			return nil, errors.New("cache memcached: server must be host:port")
		}
		addresses[i] = address
	}
	client := memcache.New(addresses...)
	client.Timeout = cfg.Timeout
	if client.Timeout <= 0 {
		client.Timeout = 2 * time.Second
	}
	provider, err := versioned.New(backend{client}, cfg.Namespace, cfg.DefaultTTL)
	if err == nil {
		err = provider.Ping(ctx)
	}
	if err != nil {
		return nil, errors.Join(err, client.Close())
	}
	return provider, nil
}

type backend struct{ client *memcache.Client }

func (b backend) Read(ctx context.Context, key string) ([]byte, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	value, err := b.client.Get(key)
	if errors.Is(err, memcache.ErrCacheMiss) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return value.Value, true, nil
}

func (b backend) Write(ctx context.Context, key string, data []byte, ttl time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	seconds := int64(ttl / time.Second)
	if ttl%time.Second > 0 {
		seconds++
	}
	// Memcached interprets numbers larger than 30 days as Unix timestamps.
	if seconds > 30*24*60*60 {
		seconds += time.Now().Unix()
	}
	if seconds < 0 || seconds > math.MaxInt32 {
		return errors.New("cache memcached: TTL exceeds protocol bounds")
	}
	return b.client.Set(&memcache.Item{Key: key, Value: data, Expiration: int32(seconds)})
}

func (b backend) Add(ctx context.Context, key string, data []byte) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	err := b.client.Add(&memcache.Item{Key: key, Value: data})
	if errors.Is(err, memcache.ErrNotStored) {
		return false, nil
	}
	return err == nil, err
}

func (b backend) Remove(ctx context.Context, key string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	err := b.client.Delete(key)
	if errors.Is(err, memcache.ErrCacheMiss) {
		return false, nil
	}
	return err == nil, err
}

func (b backend) Ping(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return b.client.Ping()
}
func (b backend) Close() error { return b.client.Close() }
