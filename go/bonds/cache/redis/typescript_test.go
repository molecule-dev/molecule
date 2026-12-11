package redis

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	native "github.com/redis/go-redis/v9"

	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestTypeScriptRedisSharedLayoutLive(t *testing.T) {
	address := os.Getenv("REDIS_URL")
	if address == "" {
		t.Skip("requires an isolated Redis instance")
	}
	ctx := t.Context()
	prefix := "go-redis-ts-" + uuid.New() + ":"
	config := Config{URL: address, TypeScriptPrefix: prefix, DefaultTTL: time.Hour}
	store, err := Open(ctx, config)
	if err != nil {
		t.Fatal("could not open the shared Redis fixture")
	}
	defer store.Close()
	defer store.Clear(ctx)
	connection, err := NewClient(config)
	if err != nil {
		t.Fatal("could not open a native Redis fixture connection")
	}
	defer connection.Close()
	foreign := "go-redis-other-" + uuid.New() + ":article"
	if err := connection.Set(ctx, foreign, "go-other-namespace", time.Hour).Err(); err != nil {
		t.Fatal(err)
	}
	defer connection.Del(ctx, foreign)

	for _, data := range []struct{ key, value string }{
		{"article", `{"title":"go-shared"}`},
		{"_tags:article", `["go-initial"]`},
		{"legacy", "go-existing-string"},
	} {
		if err := connection.Set(ctx, prefix+data.key, data.value, 0).Err(); err != nil {
			t.Fatal(err)
		}
	}
	if err := connection.SAdd(ctx, prefix+"_tag:go-initial", "article").Err(); err != nil {
		t.Fatal(err)
	}
	if data, found, err := store.Get(ctx, "article"); err != nil || !found || string(data) != `{"title":"go-shared"}` {
		t.Fatal("Go could not read a TypeScript value")
	}
	if entries, err := store.GetMany(ctx, []string{"article", "legacy", "missing"}); err != nil ||
		len(entries) != 2 || string(entries["legacy"]) != "go-existing-string" {
		t.Fatal("shared cache did not preserve hits, misses, and legacy strings")
	}
	options := cache.Options{NoExpiration: true, Tags: []string{"go-current", "go-related"}}
	if err := store.Set(ctx, "article", []byte(`{"title":"go-native"}`), options); err != nil {
		t.Fatal(err)
	}
	if raw, err := connection.Get(ctx, prefix+"article").Result(); err != nil || raw != `{"title":"go-native"}` {
		t.Fatal("Go did not write the native TypeScript value layout")
	}
	if ttl, err := connection.PTTL(ctx, prefix+"article").Result(); err != nil || ttl != -1 {
		t.Fatal("the persistent TypeScript entry received an expiration")
	}
	if err := store.InvalidateTag(ctx, "go-initial"); err != nil {
		t.Fatal(err)
	}
	if present, err := store.Has(ctx, "article"); err != nil || !present {
		t.Fatal("invalidating a replaced tag removed a newer value")
	}

	_, err = connection.TxPipelined(ctx, func(pipe native.Pipeliner) error {
		for i := range 103 {
			key := fmt.Sprintf("go-batch-%03d", i)
			pipe.Set(ctx, prefix+key, `"go-tagged"`, time.Minute)
			pipe.Set(ctx, prefix+"_tags:"+key, `["go-current"]`, time.Minute)
			pipe.SAdd(ctx, prefix+"_tag:go-current", key)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.InvalidateTag(ctx, "go-current"); err != nil {
		t.Fatal(err)
	}
	if names, _, err := connection.Scan(ctx, 0, prefix+"go-batch-*", 500).Result(); err != nil || len(names) != 0 {
		t.Fatal("tag invalidation left TypeScript values after a multi-batch sweep")
	}
	if present, err := store.Has(ctx, "article"); err != nil || present {
		t.Fatal("invalidating the current tag retained its value")
	}
	if remains, err := connection.SCard(ctx, prefix+"_tag:go-related").Result(); err != nil || remains != 0 {
		t.Fatal("invalidation left stale cross-tag membership")
	}
	if err := store.Set(ctx, "go-ttl", []byte(`"go-expiration"`), cache.Options{TTL: time.Minute}); err != nil {
		t.Fatal(err)
	}
	if ttl, err := connection.PTTL(ctx, prefix+"go-ttl").Result(); err != nil || ttl <= 0 || ttl > time.Minute {
		t.Fatal("the shared cache lost its set lifetime")
	}
	if err := store.Set(ctx, "_tags:article", []byte(`"go-overwrite"`), cache.Options{}); err == nil {
		t.Fatal("the cache accepted a key reserved for shared tag metadata")
	}
	if err := store.Clear(ctx); err != nil {
		t.Fatal(err)
	}
	if value, err := connection.Get(ctx, foreign).Result(); err != nil || value != "go-other-namespace" {
		t.Fatal("clearing the dedicated prefix touched another namespace")
	}
	if _, err := connection.Get(ctx, prefix+"legacy").Result(); !errors.Is(err, native.Nil) {
		t.Fatal("clearing the shared prefix left a legacy native entry")
	}
}

func TestTypeScriptRedisConfigAndOutageBehavior(t *testing.T) {
	noRetries := 0
	config := Config{URL: "redis://127.0.0.1:1", TypeScriptPrefix: "go-redis-type-script:", CommandTimeout: 100 * time.Millisecond, MaxRetries: &noRetries}
	store, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, found, err := store.Get(t.Context(), "go-read"); err != nil || found {
		t.Fatal("an unavailable TypeScript cache caused a read failure")
	}
	if err := store.Set(t.Context(), "go-write", []byte("test"), cache.Options{}); err == nil {
		t.Fatal("an unavailable TypeScript cache reported a successful write")
	}
	if err := store.Ping(t.Context()); err == nil {
		t.Fatal("an unavailable TypeScript cache claimed readiness")
	}
	for _, prefix := range []string{"*", ":*", "go-empty", "go-" + strings.Repeat("x", 90) + ":"} {
		config.TypeScriptPrefix = prefix
		if _, err := New(config); err == nil {
			t.Fatal("a scope that could not be cleared safely was accepted")
		}
	}
}
