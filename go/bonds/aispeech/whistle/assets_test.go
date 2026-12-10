package whistle

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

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
