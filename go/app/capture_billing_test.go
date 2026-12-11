package app

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/payments/capture"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/middleware/billingroutes"
)

func TestAppLocalCaptureBillingCheckout(t *testing.T) {
	t.Setenv("NODE_ENV", "development")

	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "app-capture-billing.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	redirects, err := payments.NewRedirects(payments.RedirectConfig{LocalDevelopment: true})
	if err != nil {
		t.Fatal(err)
	}
	capProvider, err := capture.New(capture.Config{Redirects: redirects})
	if err != nil {
		t.Fatal(err)
	}
	monthly := int64(999)
	tiers, err := billingroutes.DefineTiers(
		billingroutes.Tier{ID: "free", Name: "Free"},
		billingroutes.Tier{ID: "pro", Name: "Pro", StripePriceID: "price_local_pro", PriceMonthly: &monthly, Limits: json.RawMessage(`{"seats":5}`)},
	)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	f := newResourceFixture(t, Config{
		Database:         pool,
		Resources:        []Resource{ResourceUser, ResourcePayment},
		Clock:            func() time.Time { return now },
		BillingTiers:     tiers,
		BillingProviders: map[string]payments.Verifier{"stripe": capProvider},
		BillingRedirects: payments.RedirectConfig{LocalDevelopment: true},
	})
	token, _ := f.signup("go-capture-buyer")
	resp := f.call(http.StatusOK, http.MethodPost, "/api/billing/checkout", token, `{"priceId":"price_local_pro"}`)
	var out struct {
		CheckoutURL string `json:"checkoutUrl"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &out); err != nil ||
		!strings.HasPrefix(out.CheckoutURL, "http://localhost:3000/plan-updated?provider=stripe&sessionId=cs_capture_") {
		t.Fatalf("local capture checkout did not return loopback checkoutUrl: %q (%v)", out.CheckoutURL, err)
	}
}
