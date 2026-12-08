package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	secretenv "github.com/molecule-dev/molecule/go/bonds/secrets/env"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestAppSecretProviderBinding(t *testing.T) {
	directory := t.TempDir()
	pool, err := sqlite.Open(t.Context(), filepath.Join(directory, "go-config.sqlite"))
	if err != nil {
		t.Fatal("could not create the secret-provider fixture database")
	}
	const fixture = "GO_APP_CONFIG_TEST"
	const value = "go-app-private-fixture"
	file := filepath.Join(directory, "go-app.env")
	if err := os.WriteFile(file, []byte(fixture+"="+value+"\n"), 0o600); err != nil {
		t.Fatal("could not write the isolated configuration fixture")
	}
	provider := secretenv.New(secretenv.Config{Path: file, Override: true})
	runtime := newResourceFixture(t, Config{Database: pool, Resources: []Resource{}, Secrets: provider,
		RequiredSingletons: []string{secrets.Category}}).runtime
	registry := runtime.Registry()
	if active, found := secrets.GetProvider(registry); !found || active != provider {
		t.Fatal("configured secret provider did not resolve from the application")
	}
	service := secrets.New(registry)
	if err := service.Register(secrets.Definition{Key: fixture}); err != nil {
		t.Fatal(err)
	}
	if actual, err := service.GetRequired(t.Context(), fixture); err != nil || actual != value {
		t.Fatal("app-scoped provider could not read the configured fixture")
	}
	report, err := service.Report(t.Context(), nil)
	data, _ := json.Marshal(report)
	if err != nil || !report.OK || len(report.Entries) != 1 || report.Entries[0].Status != "set" || strings.Contains(string(data), value) {
		t.Fatal("application configuration report did not preserve presence-only semantics")
	}
}
