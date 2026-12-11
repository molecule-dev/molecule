// Package memcached implements Molecule cache storage on Memcached.
package memcached

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"math"
	"net"
	"time"

	"github.com/bradfitz/gomemcache/memcache"

	"github.com/molecule-dev/molecule/go/bonds/cache/internal/versioned"
	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

// Open constructs and probes a Memcached cache.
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

// New constructs a namespaced cache without opening a Memcached connection.
func New(cfg Config) (cache.Provider, error) {
	addresses, err := serverAddresses(cfg)
	if err != nil {
		return nil, err
	}
	var servers memcache.ServerList
	if err := servers.SetServers(addresses...); err != nil {
		return nil, errors.New("cache memcached: could not resolve a configured server")
	}
	var selector memcache.ServerSelector = &servers
	if cfg.TypeScriptPrefix != "" && len(addresses) > 1 {
		selector = newKetamaSelector(addresses, &servers)
	}
	client := memcache.NewFromSelector(selector)
	client.Timeout = cfg.Timeout
	if client.Timeout == 0 {
		client.Timeout = 2 * time.Second
	}
	client.MaxIdleConns = cfg.MaxIdleConns
	storage := backend{client: client, servers: &servers}
	var provider cache.Provider
	if cfg.TypeScriptPrefix == "" {
		provider, err = versioned.New(storage, cfg.Namespace, cfg.DefaultTTL)
	} else {
		provider, err = newTypeScriptStore(storage, cfg.TypeScriptPrefix, cfg.DefaultTTL)
	}
	if err != nil {
		return nil, errors.Join(err, client.Close())
	}
	return provider, nil
}

// RegisterLifecycleIntegration registers the Memcached probe and shutdown hook.
func RegisterLifecycleIntegration(lifecycle processlifecycle.CacheRegistrar, provider cache.Provider) (func(), error) {
	return versioned.RegisterLifecycle(lifecycle, provider, "Memcached answers a cache read")
}

type backend struct {
	client  *memcache.Client
	servers *memcache.ServerList
}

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
	ctx, cancel := context.WithTimeout(ctx, b.client.Timeout)
	defer cancel()
	return b.servers.Each(func(address net.Addr) error {
		return probe(ctx, address)
	})
}

func probe(ctx context.Context, address net.Addr) error {
	// Use a dedicated connection so cancellation cannot disrupt pooled cache operations.
	var dialer net.Dialer
	connection, err := dialer.DialContext(ctx, address.Network(), address.String())
	if err != nil {
		return err
	}
	defer connection.Close()
	cancelRead := context.AfterFunc(ctx, func() { _ = connection.Close() })
	defer cancelRead()
	_, err = io.WriteString(connection, "version\r\n")
	if err == nil {
		var line []byte
		line, err = bufio.NewReader(connection).ReadSlice('\n')
		if err == nil && (!bytes.HasPrefix(line, []byte("VERSION ")) || !bytes.HasSuffix(line, []byte("\r\n")) || len(line) <= 10) {
			err = errors.New("cache memcached: invalid readiness response")
		}
	}
	if cause := ctx.Err(); cause != nil {
		return cause
	}
	return err
}

func (b backend) Close() error { return b.client.Close() }
