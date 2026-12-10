package app

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/i18n"
)

func TestApplicationSelectsAdditionalEmbeddedLocaleCatalogs(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-extra-locales.sqlite"))
	if err != nil {
		t.Fatal("could not create the application locale fixture")
	}
	app := newResourceFixture(t, Config{
		Database:       pool,
		Resources:      []Resource{ResourceUser},
		LocaleCatalogs: []string{"queue-rabbitmq", "queue-rabbitmq"},
	}).runtime
	provider, ok := i18n.GetProvider(app.Registry())
	if !ok {
		t.Fatal("the application did not register its translator")
	}
	message, found := provider.Match("queue.rabbitmq.error.sendBatchNotSupported", "fr-CA")
	if !found || message != "sendBatch non pris en charge" {
		t.Fatal("additional locale catalog did not preserve the language fallback")
	}
	if _, found := provider.Match("user.error.notFound", "en"); !found {
		t.Fatal("selecting an additional locale removed account translations")
	}
	if _, err := New(t.Context(), Config{I18n: i18n.NewMemory("en"), LocaleCatalogs: []string{"queue-rabbitmq"}}); err == nil ||
		!strings.Contains(err.Error(), "custom translator") {
		t.Fatal("the application accepted conflicting locale configuration")
	}
}
