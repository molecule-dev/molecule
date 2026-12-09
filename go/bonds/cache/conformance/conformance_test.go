package conformance_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/cache/memcached"
	"github.com/molecule-dev/molecule/go/bonds/cache/memory"
	"github.com/molecule-dev/molecule/go/bonds/cache/redis"
	lifecycle "github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

type openCache func(context.Context, string) (cache.Provider, error)

func TestMemoryCache(t *testing.T) {
	exercise(t, func(_ context.Context, _ string) (cache.Provider, error) {
		return memory.New(memory.Config{Capacity: 20})
	}, false)
	provider, err := memory.New(memory.Config{Capacity: 2})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	ctx := t.Context()
	set := func(key string) {
		t.Helper()
		if err := provider.Set(ctx, key, []byte(key), cache.Options{}); err != nil {
			t.Fatal(err)
		}
	}
	set("first")
	set("second")
	if _, ok, err := provider.Get(ctx, "first"); err != nil || !ok {
		t.Fatal("expected cache hit")
	}
	set("third")
	if ok, err := provider.Has(ctx, "second"); err != nil || ok {
		t.Fatal("LRU did not evict least recently used entry")
	}
}

func TestRedisCacheLive(t *testing.T) {
	raw := os.Getenv("REDIS_URL")
	if raw == "" {
		t.Skip("set REDIS_URL for live Redis tests")
	}
	exercise(t, func(ctx context.Context, namespace string) (cache.Provider, error) {
		return redis.Open(ctx, redis.Config{URL: raw, Namespace: namespace, DefaultTTL: 2 * time.Minute})
	}, true)
}

func TestMemcachedLive(t *testing.T) {
	raw := os.Getenv("MEMCACHED_SERVERS")
	if raw == "" {
		t.Skip("set MEMCACHED_SERVERS for live Memcached tests")
	}
	exercise(t, func(ctx context.Context, namespace string) (cache.Provider, error) {
		return memcached.Open(ctx, memcached.Config{Servers: strings.Split(raw, ","), Namespace: namespace, DefaultTTL: 2 * time.Minute})
	}, true)
}

func TestRemoteCacheLifecycleLive(t *testing.T) {
	redisURL, servers := os.Getenv("REDIS_URL"), os.Getenv("MEMCACHED_SERVERS")
	if redisURL == "" || servers == "" {
		t.Skip("set REDIS_URL and MEMCACHED_SERVERS for live cache lifecycle checks")
	}
	for _, backend := range []struct {
		name     string
		open     func(string) (cache.Provider, error)
		register func(processlifecycle.CacheRegistrar, cache.Provider) (func(), error)
	}{
		{"redis", func(namespace string) (cache.Provider, error) {
			return redis.New(redis.Config{URL: redisURL, Namespace: namespace})
		}, redis.RegisterLifecycleIntegration},
		{"memcached", func(namespace string) (cache.Provider, error) {
			return memcached.New(memcached.Config{Servers: strings.Split(servers, ","), Namespace: namespace})
		}, memcached.RegisterLifecycleIntegration},
	} {
		t.Run(backend.name, func(t *testing.T) {
			ctx := t.Context()
			provider, err := backend.open("go-cache-lifecycle-" + strings.ToLower(rand.Text()))
			if err != nil {
				t.Fatal("could not initialize the scoped cache provider")
			}
			t.Cleanup(func() { _ = provider.Close() })
			process, err := lifecycle.New(lifecycle.Config{ConsecutiveProbes: 1})
			if err != nil {
				t.Fatal(err)
			}
			release, err := backend.register(process, provider)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(release)
			process.MarkReady()
			if _, err := process.RunWarmup(ctx); err != nil {
				t.Fatal(err)
			}
			startup, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			for {
				ready := process.IsReady(startup)
				if len(ready.Checks) != 1 || ready.Checks[0].Critical {
					t.Fatal("the live cache did not register exactly one non-critical readiness check")
				}
				if ready.Ready && ready.Checks[0].OK {
					break
				}
				if !ready.Checks[0].TimedOut || startup.Err() != nil {
					t.Fatalf("cache readiness probe failed: ready=%t timedOut=%t", ready.Ready, ready.Checks[0].TimedOut)
				}
			}
			if _, err := process.RegisterShutdownHook(processlifecycle.ShutdownHook{Name: "database", Order: 30, Run: func(ctx context.Context) error {
				if provider.Ping(ctx) == nil {
					return errors.New("cache remained open during database shutdown")
				}
				return nil
			}}); err != nil {
				t.Fatal(err)
			}
			shutdown, err := process.RunShutdownHooks(ctx, "go-cache-proof")
			if err != nil || len(shutdown.Hooks) != 2 || shutdown.Hooks[0].Name != "cache" || !shutdown.Hooks[0].OK || !shutdown.Hooks[1].OK {
				t.Fatal("the cache did not shut down before the rest of the application")
			}
			if err := provider.Close(); err != nil || provider.Ping(ctx) == nil {
				t.Fatal("later calls reopened a shut-down cache")
			}
		})
	}
}

func exercise(t *testing.T, open openCache, shared bool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	namespace := "go-cache-" + strings.ToLower(rand.Text())
	p, err := open(ctx, namespace)
	if err != nil {
		t.Fatal("could not connect to test cache")
	}
	defer p.Close()
	if err := p.Ping(ctx); err != nil {
		t.Fatal("readiness probe failed")
	}
	neighbor, err := open(ctx, namespace+"-other")
	if err != nil {
		t.Fatal("could not connect to adjacent namespace")
	}
	defer neighbor.Close()
	peer := p
	if shared {
		peer, err = open(ctx, namespace)
		if err != nil {
			t.Fatal("could not connect a second cache client")
		}
		defer peer.Close()
	}
	read := func(provider cache.Provider, key, expected string, found bool) {
		t.Helper()
		data, ok, err := provider.Get(ctx, key)
		if err != nil || ok != found || !bytes.Equal(data, []byte(expected)) {
			t.Fatalf("unexpected cache result for %q, found=%v", key, ok)
		}
	}
	write := func(provider cache.Provider, key, value string, options cache.Options) {
		t.Helper()
		if err := provider.Set(ctx, key, []byte(value), options); err != nil {
			t.Fatalf("cache could not set %q", key)
		}
	}
	write(neighbor, "go-user", "neighbor", cache.Options{})
	if shared {
		if err := p.Set(ctx, "go-persistent", []byte("data"), cache.Options{NoExpiration: true}); err == nil {
			t.Fatal("versioned storage accepted an entry it cannot reclaim")
		}
		read(peer, "go-persistent", "", false)
	}
	write(p, "go-user", "original", cache.Options{Tags: []string{"account"}})
	write(p, "go-shared", "other", cache.Options{Tags: []string{"account"}})
	read(peer, "go-user", "original", true)
	write(p, "go-user", "replacement", cache.Options{})
	if err = peer.InvalidateTag(ctx, "account"); err != nil {
		t.Fatal("could not invalidate cache tag")
	}
	read(p, "go-user", "replacement", true)
	read(p, "go-shared", "", false)
	write(p, "go-expiring", "soon", cache.Options{TTL: time.Second})
	read(peer, "go-expiring", "soon", true)
	// Memcached advances TTL at second boundaries.
	select {
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	case <-time.After(1200 * time.Millisecond):
	}
	read(p, "go-expiring", "", false)
	if err = p.SetMany(ctx, []cache.Entry{{Key: "go-a", Value: []byte("a")}, {Key: "go-b", Value: []byte("b")}}, cache.Options{}); err != nil {
		t.Fatal("bulk write failed")
	}
	now, err := peer.GetMany(ctx, []string{"go-a", "go-b", "go-missing"})
	if err != nil || len(now) != 2 || string(now["go-a"]) != "a" || string(now["go-b"]) != "b" {
		t.Fatal("bulk read failed")
	}
	if count, err := peer.DeleteMany(ctx, []string{"go-a", "go-missing", "go-b"}); err != nil || count != 2 {
		t.Fatal("bulk delete failed")
	}
	var calls atomic.Int32
	var group sync.WaitGroup
	for range 8 {
		group.Go(func() {
			value, err := p.GetOrSet(ctx, "go-fill", func(context.Context) ([]byte, error) {
				calls.Add(1)
				return []byte("shared"), nil
			}, cache.Options{})
			if err != nil || string(value) != "shared" {
				t.Error("coalesced value was lost")
			}
		})
	}
	group.Wait()
	if calls.Load() != 1 {
		t.Fatal("cache factory ran more than once")
	}
	if err = peer.Clear(ctx); err != nil {
		t.Fatal("could not clear isolated cache namespace")
	}
	read(p, "go-user", "", false)
	read(neighbor, "go-user", "neighbor", true)
	if _, err := neighbor.Delete(ctx, "go-user"); err != nil {
		t.Fatal("could not clean up adjacent fixture")
	}
}
