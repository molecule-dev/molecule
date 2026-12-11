package app

import (
	"io"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	errorsconsole "github.com/molecule-dev/molecule/go/bonds/errortracking/console"
	smscapture "github.com/molecule-dev/molecule/go/bonds/sms/capture"
	"github.com/molecule-dev/molecule/go/core/errortracking"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/sms"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestAppReportingAndSMSProviderBindings(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-reporting-sms.sqlite"))
	if err != nil {
		t.Fatal("could not initialize the application database fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	reporter, err := errorsconsole.New(logger.NewBondProxy(nil, io.Discard))
	if err != nil {
		t.Fatal("could not initialize the local error reporter")
	}
	delivery := smscapture.New(smscapture.Config{})
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}, ErrorTracking: reporter, SMS: delivery,
		RequiredSingletons: []string{errortracking.Category, sms.Category}})
	registry := f.runtime.Registry()
	provider, present := errortracking.GetProvider(registry)
	if !present || provider != reporter {
		t.Fatal("the app did not register its selected error reporter")
	}
	tracker := errortracking.Tracker{Provider: provider}
	if tracker.CaptureMessage(t.Context(), "go-scoped-report", errortracking.Info, errortracking.Context{}) == "" {
		t.Fatal("the configured reporter did not accept a local event")
	}
	const recipient = "+15005550006"
	result, err := sms.Send(t.Context(), registry, recipient, "go-captured-message", sms.Options{})
	if err != nil || result.To != recipient || !strings.HasPrefix(result.ID, "captured-") {
		t.Fatal("the app did not dispatch SMS through its selected provider")
	}
	isolated := new(bond.Registry)
	if _, exists := errortracking.GetProvider(isolated); exists || sms.HasProvider(isolated) {
		t.Fatal("providers escaped their application registry")
	}
}
