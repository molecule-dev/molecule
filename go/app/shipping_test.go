package app

import (
	"errors"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/shipping/easypost"
	"github.com/molecule-dev/molecule/go/bonds/shipping/shippo"
	"github.com/molecule-dev/molecule/go/core/shipping"
)

func TestApplicationBondsShipping(t *testing.T) {
	post, err := easypost.New(easypost.Config{APIKey: "go-easypost-startup"})
	if err != nil {
		t.Fatal(err)
	}
	ship, err := shippo.New(shippo.Config{APIKey: "go-shippo-startup"})
	if err != nil {
		t.Fatal(err)
	}
	for _, candidate := range []shipping.Provider{nil, post, ship} {
		pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-shipping-app.sqlite"))
		if err != nil {
			t.Fatal(err)
		}
		f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}, Shipping: candidate})
		registry := f.runtime.Registry()
		active, err := shipping.GetProvider(registry)
		if candidate == nil {
			if !errors.Is(err, shipping.ErrUnbonded) || active != nil {
				t.Fatal("unconfigured app resolved a shipping provider")
			}
			continue
		}
		if err != nil || active != candidate {
			t.Fatal("the scoped app resolved a different shipping provider")
		}
		carriers, err := shipping.ListSupportedCarriers(t.Context(), registry)
		if err != nil || len(carriers) == 0 || carriers[0] != "usps" {
			t.Fatal("app code could not resolve the configured carrier catalog")
		}
	}
}
