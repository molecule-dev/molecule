package memcached

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bradfitz/gomemcache/memcache"

	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestTypeScriptMemcachedBatchReadsOneGeneration(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	const prefix = "go-bulk-fixture:"
	commands := make(chan string, 8)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
				scanner := bufio.NewScanner(conn)
				for scanner.Scan() {
					count := len(commands)
					command := scanner.Text()
					parts := strings.Fields(command)
					if len(parts) < 2 {
						return
					}
					select {
					case commands <- command:
					default:
						return
					}
					for _, key := range parts[1:] {
						value := ""
						switch key {
						case prefix + "__version__":
							value = "8"
							if count == 0 {
								value = "7"
							}
						case prefix + "v7:go-one":
							value = "go-first"
						case prefix + "v7:go-two":
							value = "go-second"
						}
						if value != "" {
							_, _ = fmt.Fprintf(conn, "VALUE %s 0 %d 1\r\n%s\r\n", key, len(value), value)
						}
					}
					_, _ = fmt.Fprint(conn, "END\r\n")
				}
			}()
		}
	}()
	provider, err := New(Config{Servers: []string{listener.Addr().String()}, TypeScriptPrefix: prefix, Timeout: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = provider.Close() })
	values, err := provider.GetMany(t.Context(), []string{"go-one", "go-two", "go-missing"})
	if err != nil || len(values) != 2 || string(values["go-one"]) != "go-first" || string(values["go-two"]) != "go-second" {
		t.Fatalf("batch mixed namespace versions or included a missing key: %v", err)
	}
	if len(commands) != 2 {
		t.Fatalf("expected a version lookup and a single grouped fetch, received %d commands", len(commands))
	}
	version, batch := <-commands, <-commands
	if !strings.HasSuffix(version, prefix+"__version__") ||
		!strings.HasSuffix(batch, prefix+"v7:go-one "+prefix+"v7:go-two "+prefix+"v7:go-missing") {
		t.Fatal("batch did not reuse its resolved generation and group the keys")
	}
}

func TestTypeScriptMemcachedSharedLayoutLive(t *testing.T) {
	address := os.Getenv("MEMCACHED_SERVERS")
	if address == "" || strings.Contains(address, ",") {
		t.Skip("requires a single scoped Memcached service")
	}
	ctx := t.Context()
	prefix := "go-memcache-ts-" + uuid.New() + ":"
	physical := prefix + "v7:"
	foreign := "go-memcache-other-" + uuid.New() + ":example"
	version := prefix + "__version__"
	native := memcache.New(address)
	defer native.Close()
	defer func() {
		for _, key := range []string{version, foreign, physical + "article", physical + "other",
			physical + "first", physical + "second", physical + "_tag:go-previous", physical + "_tag:go-current",
			physical + "_tag:go-concurrent", physical + "_tags:article", physical + "_tags:first", physical + "_tags:second"} {
			_ = native.Delete(key)
		}
	}()
	for _, item := range []memcache.Item{
		{Key: version, Value: []byte("7")},
		{Key: physical + "article", Value: []byte(`{"title":"go-existing"}`)},
		{Key: physical + "_tags:article", Value: []byte("go-previous\n")},
		{Key: physical + "_tag:go-previous", Value: []byte(physical + "article\n")},
		{Key: foreign, Value: []byte("go-unrelated")},
	} {
		if err := native.Set(&item); err != nil {
			t.Fatal("could not seed the isolated TypeScript cache fixture")
		}
	}
	settings := Config{TypeScriptPrefix: prefix, DefaultTTL: time.Hour}
	store, err := Open(ctx, settings)
	if err != nil {
		t.Fatal("could not open the shared cache fixture")
	}
	defer store.Close()
	if raw, found, err := store.Get(ctx, "article"); err != nil || !found || string(raw) != `{"title":"go-existing"}` {
		t.Fatal("Go could not read the existing TypeScript data")
	}
	if err := store.Set(ctx, "article", []byte(`{"title":"go-updated"}`), cache.Options{
		NoExpiration: true, Tags: []string{"go-current"},
	}); err != nil {
		t.Fatal(err)
	}
	if item, err := native.Get(physical + "article"); err != nil || string(item.Value) != `{"title":"go-updated"}` || item.Flags != 0 {
		t.Fatal("Go did not preserve the TypeScript string representation")
	}
	if err := store.InvalidateTag(ctx, "go-previous"); err != nil {
		t.Fatal(err)
	}
	if exists, err := store.Has(ctx, "article"); err != nil || !exists {
		t.Fatal("invalidating an old tag removed a retagged entry")
	}
	if err := native.Append(&memcache.Item{Key: physical + "_tag:go-current", Value: []byte(foreign + "\n")}); err != nil {
		t.Fatal("could not seed the stale member")
	}
	if err := store.InvalidateTag(ctx, "go-current"); err != nil {
		t.Fatal(err)
	}
	if _, err := native.Get(physical + "article"); !errors.Is(err, memcache.ErrCacheMiss) {
		t.Fatal("invalidating the current tag left its entry")
	}
	if item, err := native.Get(foreign); err != nil || string(item.Value) != "go-unrelated" {
		t.Fatal("an out-of-namespace tag member was touched")
	}

	reader, err := Open(ctx, settings)
	if err != nil {
		t.Fatal("could not open an independent Go process fixture")
	}
	defer reader.Close()
	var wg sync.WaitGroup
	for i, handle := range []cache.Provider{store, reader} {
		key := []string{"first", "second"}[i]
		wg.Go(func() {
			if err := handle.Set(ctx, key, []byte("go-concurrent"), cache.Options{Tags: []string{"go-concurrent"}}); err != nil {
				t.Errorf("shared tag write failed: %v", err)
			}
		})
	}
	wg.Wait()
	if err := store.InvalidateTag(ctx, "go-concurrent"); err != nil {
		t.Fatal(err)
	}
	if data, err := reader.GetMany(ctx, []string{"first", "second"}); err != nil || len(data) != 0 {
		t.Fatal("concurrent writers lost a shared tag membership")
	}
	if err := store.Set(ctx, "other", []byte("go-before-clear"), cache.Options{}); err != nil {
		t.Fatal(err)
	}
	if err := store.Clear(ctx); err != nil {
		t.Fatal(err)
	}
	if counter, err := native.Get(version); err != nil || string(counter.Value) != "8" {
		t.Fatal("Go clear did not advance the native TypeScript counter")
	}
	if hit, err := reader.Has(ctx, "other"); err != nil || hit {
		t.Fatal("another Go reader continued serving the cleared generation")
	}
	if err := native.Delete(version); err != nil {
		t.Fatal("could not simulate eviction of the owned version marker")
	}
	if hit, err := reader.Has(ctx, "other"); err != nil || hit {
		t.Fatal("evicting the version marker made old data reachable again")
	}
}

func TestTypeScriptMemcachedConfigAndOutageBehavior(t *testing.T) {
	config := Config{Servers: []string{"127.0.0.1:1"}, TypeScriptPrefix: "go-shared:", Timeout: 100 * time.Millisecond}
	store, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, found, err := store.Get(t.Context(), "go-read"); err != nil || found {
		t.Fatal("the down cache caused a read failure")
	}
	if err := store.Set(t.Context(), "go-write", []byte("go-test"), cache.Options{}); err == nil {
		t.Fatal("the down cache acknowledged a write")
	}
	if err := store.Ping(t.Context()); err == nil {
		t.Fatal("the down cache claimed readiness")
	}
	for _, prefix := range []string{"*:", "can't-scope", "go unsafe:"} {
		config.TypeScriptPrefix = prefix
		if _, err := New(config); err == nil {
			t.Fatal("a malformed shared prefix was accepted")
		}
	}
	config.TypeScriptPrefix = "go-shared:"
	config.Servers = []string{"127.0.0.1:1", "127.0.0.1:2"}
	multi, err := New(config)
	if err != nil {
		t.Fatal("the shared layout did not initialize default multi-server routing")
	}
	multi.Close()
}

func TestTypeScriptMemcachedKetamaMatchesNode(t *testing.T) {
	addresses := []string{"127.0.0.1:11211", "127.0.0.1:11212", "127.0.0.1:11213"}
	var servers memcache.ServerList
	if err := servers.SetServers(addresses...); err != nil {
		t.Fatal(err)
	}
	ring := newKetamaSelector(addresses, &servers)
	// The lockfile's hashring 3.2.0 produced these results for Memcached
	// 2.2.2's default algorithm, compatibility and default-port settings.
	for _, item := range []struct {
		key  string
		port int
	}{
		{"go-cache:__version__", 11211},
		{"go-cache:v7:go-article", 11212},
		{"go-cache:v7:go-user", 11213},
		{"go-cache:v7:go-unicode-🧪", 11213},
		{"go-cache:v7:_tag:go-articles", 11213},
		{"go-cache:v7:_tags:go-article", 11213},
		{"go-cache:v7:go-first", 11211},
		{"go-cache:v7:go-second", 11213},
		{"go-cache:v7:go-third", 11211},
		{"go-cache:v8:go-third", 11212},
		{"go-cache:v7:_tag:go-first", 11213},
		{"go-cache:v10:go-session", 11212},
	} {
		server, err := ring.PickServer(item.key)
		if err != nil || server.String() != fmt.Sprintf("127.0.0.1:%d", item.port) {
			t.Errorf("Go and TypeScript selected different servers for %q", item.key)
		}
	}
}

func TestTypeScriptMemcachedMultipleServersLive(t *testing.T) {
	first, peer := os.Getenv("MEMCACHED_SERVERS"), os.Getenv("MOLECULE_TEST_MEMCACHED_PEER_ADDRESS")
	if first == "" || peer == "" || first == peer || strings.Contains(first, ",") {
		t.Skip("requires two isolated Memcached endpoints")
	}
	addresses := []string{first, peer}
	ctx := t.Context()
	prefix := "go-memcache-cluster-" + uuid.New() + ":"
	physical := prefix + "v7:"
	tag := "go-shared"
	version := prefix + "__version__"
	owned := []string{version, physical + "_tag:" + tag}
	clients := []*memcache.Client{memcache.New(first), memcache.New(peer)}
	t.Cleanup(func() {
		for _, client := range clients {
			for _, key := range owned {
				_ = client.Delete(key)
			}
			_ = client.Close()
		}
	})
	var servers memcache.ServerList
	if err := servers.SetServers(addresses...); err != nil {
		t.Fatal("could not resolve the isolated Memcached endpoints")
	}
	ring := newKetamaSelector(addresses, &servers)
	reader := memcache.NewFromSelector(ring)
	defer reader.Close()
	if err := reader.Set(&memcache.Item{Key: version, Value: []byte("7")}); err != nil {
		t.Fatal("could not seed the TypeScript namespace counter")
	}
	store, err := Open(ctx, Config{Servers: addresses, TypeScriptPrefix: prefix})
	if err != nil {
		t.Fatal("could not open the shared TypeScript Memcached cluster")
	}
	defer store.Close()
	locations := make(map[int]bool)
	keys := make([]string, 0, 25)
	for i := range 24 {
		key := fmt.Sprintf("go-cluster-%d", i)
		keys = append(keys, key)
		owned = append(owned, physical+key, physical+"_tags:"+key)
		if err := store.Set(ctx, key, []byte(key), cache.Options{Tags: []string{tag}}); err != nil {
			t.Fatal("could not store the tagged value")
		}
		occurrences := 0
		for index, client := range clients {
			item, err := client.Get(physical + key)
			if errors.Is(err, memcache.ErrCacheMiss) {
				continue
			}
			if err != nil || string(item.Value) != key {
				t.Fatal("a physical Memcached server returned the wrong value")
			}
			locations[index] = true
			occurrences++
		}
		if occurrences != 1 {
			t.Fatal("a value did not have exactly one physical cache placement")
		}
	}
	if len(locations) != 2 {
		t.Fatal("the isolated cache fixture did not write to both Memcached servers")
	}
	bulk, err := store.GetMany(ctx, append(keys, "go-missing"))
	if err != nil || len(bulk) != len(keys) {
		t.Fatalf("multi-get did not combine hits from both servers: %v", err)
	}
	for _, key := range keys {
		if string(bulk[key]) != key {
			t.Fatal("multi-get returned an incorrect result")
		}
	}
	if err := store.InvalidateTag(ctx, tag); err != nil {
		t.Fatal("cross-server tag invalidation failed")
	}
	for _, client := range clients {
		for i := range 24 {
			if _, err := client.Get(physical + fmt.Sprintf("go-cluster-%d", i)); !errors.Is(err, memcache.ErrCacheMiss) {
				t.Fatal("the cross-server invalidation left a tagged value reachable")
			}
		}
	}
	if err := store.Clear(ctx); err != nil {
		t.Fatal("could not advance the shared cluster generation")
	}
	if counter, err := reader.Get(version); err != nil || string(counter.Value) != "8" {
		t.Fatal("the independent cluster reader did not see the generation increment")
	}
}
