package app

import (
	"net/http"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/uploads/filesystem"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func TestDefaultHTTPMiddlewareBonds(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-middleware.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated SQLite")
	}
	store, err := filesystem.Open(t.Context(), t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	fixture := newResourceFixture(t, Config{Database: pool, Uploads: store})
	registry := fixture.runtime.Registry()
	for _, category := range []string{httpmiddleware.BodyParserCategory, httpmiddleware.CookieParserCategory, httpmiddleware.CORSCategory} {
		if _, ok := bond.Get[func(http.Handler) http.Handler](registry, category); !ok {
			t.Fatalf("missing bound middleware for %s", category)
		}
	}
	if _, ok := bond.Get[func(httpmiddleware.UploadOptions) (func(http.Handler) http.Handler, error)](registry, httpmiddleware.UploadParserCategory); !ok {
		t.Fatal("native upload parser factory was not available through the application registry")
	}
	if provider, err := uploads.GetProvider(registry); err != nil || provider != store {
		t.Fatal("application did not bond its configured upload storage")
	}
}
