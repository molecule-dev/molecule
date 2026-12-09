package memcached

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bradfitz/gomemcache/memcache"

	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestPublishedTypeScriptMemcachedBidirectionalLive(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_MEMCACHED_NODE_DIR")
	address := os.Getenv("MEMCACHED_SERVERS")
	if reference == "" || address == "" || strings.Contains(address, ",") {
		t.Skip("requires one Memcached service and the pinned published TypeScript provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	ctx := t.Context()
	prefix := "go-published-memcache-" + uuid.New() + ":"
	version := prefix + "__version__"
	native := memcache.New(address)
	t.Cleanup(func() {
		for _, generation := range []string{"v7:", "v8:"} {
			for _, suffix := range []string{
				"go-native", "go-reference", "go-before-clear", "go-reference-invalidates",
				"_tag:go-shared", "_tag:go-reference-invalidates", "_tags:go-native", "_tags:go-reference", "_tags:go-reference-invalidates",
			} {
				_ = native.Delete(prefix + generation + suffix)
			}
		}
		_ = native.Delete(version)
		_ = native.Close()
	})
	if err := native.Set(&memcache.Item{Key: version, Value: []byte("7")}); err != nil {
		t.Fatal("could not seed an isolated live Memcached generation")
	}
	provider, err := Open(ctx, Config{Servers: []string{address}, TypeScriptPrefix: prefix, Timeout: 2 * time.Second})
	if err != nil {
		t.Fatal("could not open the Go Memcached provider")
	}
	t.Cleanup(func() { _ = provider.Close() })
	if err := provider.Set(ctx, "go-native", []byte(`{"owner":"go"}`), cache.Options{Tags: []string{"go-shared"}}); err != nil {
		t.Fatal("could not write the Go fixture")
	}
	const program = `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, address, keyPrefix, phase] = process.argv.slice(1);
const { createProvider } = await import(pathToFileURL(join(dir,'node_modules','@molecule','api-cache-memcached','dist','index.js')));
const store = createProvider({servers:address, keyPrefix, options:{timeout:2000, retries:0}});
try {
  if (phase === 'populate') {
    assert.deepEqual(await store.getMany(['go-native','go-nothing']), new Map([['go-native',{owner:'go'}]]));
    await store.set('go-reference', {owner:'typescript'}, {tags:['go-shared'], ttl:60});
    assert.equal(await store.has('go-reference'), true);
  } else {
    assert.deepEqual(await store.getMany(['go-native','go-reference']), new Map());
    await store.invalidateTag('go-reference-invalidates');
    assert.equal(await store.get('go-reference-invalidates'), undefined);
    await store.set('go-before-clear', {owner:'typescript'});
    await store.clear();
    assert.equal(await store.get('go-before-clear'), undefined);
  }
} finally { await store.close(); }
`
	run := func(phase string) {
		t.Helper()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference, address, prefix, phase)
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		if err := command.Run(); err != nil {
			t.Fatalf("published TypeScript Memcached phase %q failed: %v", phase, err)
		}
	}
	run("populate")
	results, err := provider.GetMany(ctx, []string{"go-native", "go-reference", "go-nothing"})
	if err != nil || len(results) != 2 || string(results["go-native"]) != `{"owner":"go"}` ||
		string(results["go-reference"]) != `{"owner":"typescript"}` {
		t.Fatal("Go did not consume the unchanged TypeScript provider's live cache value")
	}
	if err := provider.InvalidateTag(ctx, "go-shared"); err != nil {
		t.Fatal("Go could not invalidate a tag shared with the TypeScript provider")
	}
	if err := provider.Set(ctx, "go-reference-invalidates", []byte(`{"owner":"go"}`), cache.Options{
		Tags: []string{"go-reference-invalidates"},
	}); err != nil {
		t.Fatal("could not set a tag for the TypeScript provider to invalidate")
	}
	run("clear")
	if _, err := native.Get(prefix + "v7:go-reference-invalidates"); !errors.Is(err, memcache.ErrCacheMiss) {
		t.Fatal("TypeScript did not delete the Go value from the previous generation")
	}
	if data, found, err := provider.Get(ctx, "go-before-clear"); err != nil || found || len(data) != 0 {
		t.Fatal("Go did not honor the namespace advanced by the TypeScript provider")
	}
	if counter, err := native.Get(version); err != nil || string(counter.Value) != "8" {
		t.Fatal("TypeScript did not advance the shared namespace")
	}
}
