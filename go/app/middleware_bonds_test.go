package app

import (
	"net/http"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func TestDefaultHTTPMiddlewareBonds(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-middleware.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated SQLite")
	}
	fixture := newResourceFixture(t, Config{Database: pool})
	registry := fixture.runtime.Registry()
	for _, category := range []string{httpmiddleware.BodyParserCategory, httpmiddleware.CookieParserCategory, httpmiddleware.CORSCategory} {
		if _, ok := bond.Get[func(http.Handler) http.Handler](registry, category); !ok {
			t.Fatalf("missing bound middleware for %s", category)
		}
	}
	if _, ok := bond.Get[func(httpmiddleware.UploadOptions) (func(http.Handler) http.Handler, error)](registry, httpmiddleware.UploadParserCategory); !ok {
		t.Fatal("native upload parser factory was not available through the application registry")
	}
}
