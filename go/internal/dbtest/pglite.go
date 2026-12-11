package dbtest

import (
	"os"
	"runtime"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/pglite"
	"github.com/molecule-dev/molecule/go/core/database"
)

// PGlite opens a private in-memory database for a live Go contract test.
func PGlite(t testing.TB, observe database.Observer) (*pglite.EmbeddedPool, error) {
	t.Helper()
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" || runtime.GOOS == "windows" {
		t.Skip("requires the pinned PGlite packages and a Unix socket")
	}
	return pglite.OpenEmbedded(t.Context(), pglite.EmbeddedConfig{
		DataDir: pglite.MemoryDirectory, ModulesDir: modules, ObserveFailure: observe,
	})
}
