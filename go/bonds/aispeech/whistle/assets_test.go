package whistle

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestWhistleMirroredAssetsUseReleaseSpecificCache(t *testing.T) {
	parts := map[string]string{"/release/needle.js": "go-needle-js", "/release/needle.wasm": "go-needle-wasm", "/models/whistle.cact": "go-whistle-model"}
	var calls atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		value, ok := parts[r.URL.Path]
		if !ok || r.Method != http.MethodGet || r.Header.Get("Authorization") != "" {
			t.Error("mirror sent an unexpected public asset request")
			w.WriteHeader(http.StatusNotFound)
			return
		}
		calls.Add(1)
		_, _ = io.WriteString(w, value)
	}))
	defer server.Close()
	transport := server.Client().Transport.(*http.Transport).Clone()
	transport.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport}
	digest := func(path string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(parts[path]))) }
	sources := AssetSources{
		Engine:  AssetSource{URL: "https://example.com/release/needle.js", SHA256: digest("/release/needle.js")},
		WASM:    AssetSource{SHA256: digest("/release/needle.wasm")},
		Weights: AssetSource{URL: "https://example.com/models/whistle.cact", SHA256: digest("/models/whistle.cact")},
	}
	cache := t.TempDir()
	first, err := prepareAssetSources(t.Context(), cache, client, sources)
	if err != nil || filepath.Dir(first.NodeDir) != cache || calls.Load() != 3 {
		t.Fatal("the mirror did not publish all verified assets into a release-specific directory")
	}
	for path, expected := range map[string]string{first.EnginePath: parts["/release/needle.js"], first.WASMPath: parts["/release/needle.wasm"], first.WeightsPath: parts["/models/whistle.cact"]} {
		data, err := os.ReadFile(path)
		if err != nil || string(data) != expected {
			t.Fatal("the cached asset did not match its verified mirror bytes")
		}
	}
	cached, err := prepareAssetSources(t.Context(), cache, client, sources)
	if err != nil || cached != first || calls.Load() != 3 {
		t.Fatal("unchanged checksums did not reuse the release cache")
	}
	for _, address := range []string{"http://example.com/needle.js", "https://127.0.0.1/needle.js", "https://user@example.com/needle.js"} {
		bad := sources
		bad.Engine.URL = address
		if _, err := PrepareAssetSources(t.Context(), cache, bad); !errors.Is(err, ErrInput) {
			t.Fatal("an unsupported asset location was accepted")
		}
	}
	replacement := sources
	replacement.Engine.SHA256 = strings.Repeat("0", 64)
	if _, err := prepareAssetSources(t.Context(), cache, client, replacement); !errors.Is(err, ErrAssets) {
		t.Fatal("an alternate release accepted bytes with a mismatched checksum")
	}
	if _, err := prepareAssetSources(t.Context(), cache, client, sources); err != nil || calls.Load() != 4 {
		t.Fatal("a failed alternate release changed the existing verified cache")
	}
}

func TestPinnedAssetsVerifyAndReuseLocalCache(t *testing.T) {
	const valid = "go-known-asset"
	var mode, calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "" || r.Method != http.MethodGet {
			t.Error("public asset provisioning sent credentials or used the wrong method")
		}
		switch mode.Load() {
		case 0:
			_, _ = io.WriteString(w, "go-wrong-asset")
		case 1:
			_, _ = io.WriteString(w, strings.Repeat("x", 128))
		default:
			_, _ = io.WriteString(w, valid)
		}
	}))
	defer server.Close()
	cache := t.TempDir()
	assets := []pinnedAsset{{name: "needle.js", url: server.URL, digest: fmt.Sprintf("%x", sha256.Sum256([]byte(valid))), limit: 64}}
	for _, state := range []int32{0, 1} {
		mode.Store(state)
		if _, err := prepareAssets(t.Context(), cache, server.Client(), assets); !errors.Is(err, ErrAssets) {
			t.Fatal("an invalid asset was accepted")
		}
		if entries, err := os.ReadDir(cache); err != nil || len(entries) != 0 {
			t.Fatal("a failed download left staged files in the model cache")
		}
	}
	mode.Store(2)
	config, err := prepareAssets(t.Context(), cache, server.Client(), assets)
	if err != nil || config.EnginePath != filepath.Join(cache, "needle.js") {
		t.Fatal("the verified engine asset was not published")
	}
	server.Close()
	if _, err := prepareAssets(t.Context(), cache, server.Client(), assets); err != nil || calls.Load() != 3 {
		t.Fatal("the verified cache could not be reused without its server")
	}
	if err := os.WriteFile(config.EnginePath, []byte("go-corrupted"), 0600); err != nil {
		t.Fatal("could not prepare a damaged local cache entry")
	}
	if _, err := prepareAssets(t.Context(), cache, server.Client(), assets); !errors.Is(err, ErrAssets) {
		t.Fatal("a damaged local file was accepted when its server was unreachable")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := prepareAssets(ctx, cache, server.Client(), assets); !errors.Is(err, context.Canceled) {
		t.Fatal("asset preparation ignored cancellation")
	}
}

func TestPreparePublicWhistleAssetsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_WHISTLE_DOWNLOAD") != "1" {
		t.Skip("public asset downloads are opt-in")
	}
	cache := t.TempDir()
	first, err := PreparePinnedAssets(t.Context(), cache)
	if err != nil {
		t.Fatal("could not obtain the checksum-verified public release")
	}
	second, err := PreparePinnedAssets(t.Context(), cache)
	if err != nil || first != second {
		t.Fatal("the approved public release was not reusable from the cache")
	}
}
