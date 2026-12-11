package app

import (
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

type appSandboxFixture struct{ codesandbox.Provider }

func (appSandboxFixture) Name() string { return "go-runtime-fixture" }

func (appSandboxFixture) HostingCapabilities() codesandbox.HostingCapabilities {
	return codesandbox.HostingCapabilities{LongLived: true, Routable: true}
}

func TestNamedCodeSandboxRegistration(t *testing.T) {
	target, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-sandbox-registry.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	f := newResourceFixture(t, Config{Database: target, Resources: []Resource{ResourceUser},
		CodeSandboxes: map[string]codesandbox.Provider{"go-compute": appSandboxFixture{}}, SandboxHostingProvider: "go-compute"})
	provider, err := codesandbox.RequireHostingProvider(f.runtime.Registry(), "go-compute")
	if err != nil || provider.Name() != "go-runtime-fixture" {
		t.Fatal("app did not register the configured hosting provider")
	}
}
