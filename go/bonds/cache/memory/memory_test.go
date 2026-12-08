package memory

import (
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/cache"
)

func TestMemoryPresenceDoesNotRefreshRecency(t *testing.T) {
	provider, err := New(Config{Capacity: 2, CleanupInterval: -1})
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
	set("go-first")
	set("go-second")
	if present, err := provider.Has(ctx, "go-first"); err != nil || !present {
		t.Fatal("presence check did not see an existing key")
	}
	set("go-third")
	if present, err := provider.Has(ctx, "go-first"); err != nil || present {
		t.Fatal("presence check changed the least recently used key")
	}
	if _, err := provider.GetOrSet(ctx, "go-missing", nil, cache.Options{}); !errors.Is(err, cache.ErrFactory) {
		t.Fatal("nil cache factory did not fail before scheduling work")
	}
}

func TestMemoryPeriodicCleanupAndNoExpiration(t *testing.T) {
	var nanos atomic.Int64
	nanos.Store(time.Unix(1_800_000_000, 0).UnixNano())
	provider, err := New(Config{CleanupInterval: 5 * time.Millisecond, DefaultTTL: time.Minute,
		Clock: func() time.Time { return time.Unix(0, nanos.Load()) }})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	ctx := t.Context()
	if err := provider.Set(ctx, "go-expiring", []byte("expiring"), cache.Options{Tags: []string{"go-old"}}); err != nil {
		t.Fatal(err)
	}
	if err := provider.Set(ctx, "go-persistent", []byte("persistent"), cache.Options{NoExpiration: true}); err != nil {
		t.Fatal(err)
	}
	if err := provider.Set(ctx, "go-ambiguous", nil, cache.Options{TTL: time.Second, NoExpiration: true}); err == nil {
		t.Fatal("accepted contradictory lifetime options")
	}
	nanos.Add(int64(time.Minute))
	deadline := time.NewTimer(time.Second)
	defer deadline.Stop()
	poll := time.NewTicker(5 * time.Millisecond)
	defer poll.Stop()
	for {
		provider.mu.Lock()
		expired := provider.entries["go-expiring"] == nil && len(provider.tags["go-old"]) == 0
		provider.mu.Unlock()
		if expired {
			break
		}
		select {
		case <-deadline.C:
			t.Fatal("periodic cleanup left an expired key or tag")
		case <-poll.C:
		}
	}
	if value, found, err := provider.Get(ctx, "go-persistent"); err != nil || !found || string(value) != "persistent" {
		t.Fatal("an explicit no-expiry entry inherited the default lifetime")
	}
	if err := provider.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-provider.stop:
	default:
		t.Fatal("closing the provider did not stop periodic cleanup")
	}
}

func TestMemoryDeleteRemovesPendingExpiry(t *testing.T) {
	now := time.Unix(1000, 0)
	provider, err := New(Config{CleanupInterval: -1, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	ctx := t.Context()
	if err := provider.Set(ctx, "go-expiring", nil, cache.Options{TTL: time.Second, Tags: []string{"go-expiry"}}); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Second)
	if removed, err := provider.Delete(ctx, "go-expiring"); err != nil || !removed {
		t.Fatal("deletion did not report removing a key pending expiry cleanup")
	}
	if removed, err := provider.Delete(ctx, "go-expiring"); err != nil || removed || len(provider.tags) != 0 {
		t.Fatal("deletion left an expired value or tag behind")
	}
}
