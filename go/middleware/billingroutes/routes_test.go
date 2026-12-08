package billingroutes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/resources/payment"
)

func TestTiersAndPublicCatalogue(t *testing.T) {
	monthly, yearly := int64(1299), int64(12000)
	definitions := []Tier{{ID: "free", Name: "Free"}, {ID: "go-pro", Name: "Go Pro", StripePriceID: "price_go_pro", PriceMonthly: &monthly,
		Features: []string{"go-feature"}, Limits: json.RawMessage(`{"tools":5}`)}, {ID: "go-year", Name: "Go Year", PriceYearly: &yearly}}
	tiers, err := DefineTiers(definitions...)
	if err != nil {
		t.Fatal(err)
	}
	definitions[1].Features[0] = "mutated"
	monthly = 0
	if !tiers.AtLeast("go-pro", "free") || tiers.AtLeast("free", "go-pro") || tiers.AtLeast("unknown", "free") {
		t.Fatal("tier ordering did not preserve the declared upgrades")
	}
	tier, found := tiers.ByPrice("price_go_pro")
	if !found || *tier.PriceMonthly != 1299 || tier.Features[0] != "go-feature" {
		t.Fatal("tier configuration was mutated across the registry")
	}
	if _, err := tiers.Require("missing"); !errors.Is(err, ErrTier) {
		t.Fatal("missing required tier did not return a typed error")
	}
	if _, err := DefineTiers(definitions[1], definitions[1]); !errors.Is(err, ErrTier) {
		t.Fatal("duplicate tier was accepted")
	}
	h, err := New(Config{Tiers: tiers, ResolveUser: func(*http.Request) string { return "" }})
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/tiers", nil))
	var table struct{ Data []PricingTier }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &table) != nil || len(table.Data) != 3 || table.Data[1].Prices[0].Price != "$12.99/mo" ||
		table.Data[2].Prices[0].Price != "$120/yr" || table.Data[1].Prices[0].StripePriceID != nil || string(table.Data[1].Limits) != `{"tools":5}` {
		t.Fatalf("frontend catalogue contract failed: %s", w.Body)
	}
	for _, tc := range []struct{ method, path string }{{"GET", "/status"}, {"POST", "/checkout"}, {"POST", "/cancel"}, {"POST", "/portal"}} {
		w = httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		if w.Code != 401 || strings.TrimSpace(w.Body.String()) != `{"code":"auth.unauthorized","message":"Authentication required."}` {
			t.Fatalf("private route %s exposed user billing data", tc.path)
		}
	}
}

func TestBillingRouteStartupAndConfigurationContract(t *testing.T) {
	monthly := int64(1290)
	tiers, err := DefineTiers(Tier{ID: "free", Name: "Free"}, Tier{ID: "go-paid", Name: "Paid", StripePriceID: "price_go_paid", PriceMonthly: &monthly})
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := payment.NewCatalog()
	if err != nil {
		t.Fatal(err)
	}
	secretSettings := secrets.New(nil)
	var missing bool
	config := Config{
		Tiers: tiers, Plans: catalog, ProviderName: "go-provider", Secrets: secretSettings,
		ResolveUser: func(*http.Request) string { return "go-user" },
		Provider: &Provider{UpdateSubscription: func(context.Context, string, string) (SubscriptionUpdate, error) {
			if missing {
				return SubscriptionUpdate{}, fmt.Errorf("masked: %w", secretSettings.NotConfigured("STRIPE_SECRET_KEY", "checkout"))
			}
			return SubscriptionUpdate{Updated: true}, nil
		}},
	}
	h, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	plan, ok := catalog.FindByIdentifier("go-provider", "price_go_paid")
	if !ok || plan.Key != "go-paid" || plan.Price != "$12.9" || !plan.Capabilities["premium"] {
		t.Fatal("router startup did not share its purchasable tier with payment verification")
	}
	if _, err := New(config); err != nil {
		t.Fatal("billing startup could not be retried")
	}
	modified := config
	modified.ProviderName = "go-conflicting-provider"
	if _, err := New(modified); err == nil {
		t.Fatal("conflicting payment rail was silently installed")
	}
	checkout := func() *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("POST", "/checkout", strings.NewReader(`{"priceId":"price_go_paid"}`)))
		return w
	}
	if w := checkout(); w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"updated":true}` {
		t.Fatal("successful subscription changes without a snapshot must still return an update")
	}
	missing = true
	if w := checkout(); w.Code != 503 || !strings.Contains(w.Body.String(), `"code":"config.notConfigured"`) ||
		!strings.Contains(w.Body.String(), "STRIPE_SECRET_KEY") || !strings.Contains(w.Body.String(), "https://dashboard.stripe.com/apikeys") || strings.Contains(w.Body.String(), "masked:") {
		t.Fatal("billing configuration errors lost actionable guidance or exposed internal context")
	}

	unpriced, err := DefineTiers(Tier{ID: "free", Name: "Free"}, Tier{ID: "go-unpriced", Name: "Unpriced", PriceMonthly: &monthly})
	if err != nil {
		t.Fatal(err)
	}
	var warnings int
	config.Tiers = unpriced
	config.Logger = billingLogger(func(level logger.Level, fields []logger.Field) {
		if level == logger.Warn && len(fields) == 1 && fields[0].Key == "tiers" {
			ids, _ := fields[0].Value.([]string)
			if len(ids) == 1 && ids[0] == "go-unpriced" {
				warnings++
			}
		}
	})
	if _, err := New(config); err != nil || warnings != 1 {
		t.Fatal("missing purchasable prices did not produce one startup warning")
	}
}

type billingLogger func(logger.Level, []logger.Field)

func (log billingLogger) Log(_ context.Context, level logger.Level, _ string, fields ...logger.Field) {
	log(level, fields)
}

func TestBillingRouteProviderAndStatus(t *testing.T) {
	monthly := int64(1200)
	tiers, err := DefineTiers(Tier{ID: "free", Name: "Free"}, Tier{ID: "go-paid", Name: "Go Paid", StripePriceID: "price_go_paid", PriceMonthly: &monthly})
	if err != nil {
		t.Fatal(err)
	}
	redirects, err := payments.NewRedirects(payments.RedirectConfig{AppOrigin: "https://example.test"})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	var returnURL string
	var cancelErr error
	var stored, override, providerErr bool
	options := Config{Tiers: tiers, Redirects: redirects, ResolveUser: func(*http.Request) string { return "go-user" }, Clock: func() time.Time { return now },
		Provider: &Provider{
			UpdateSubscription: func(_ context.Context, user, price string) (SubscriptionUpdate, error) {
				if user != "go-user" || price != "price_go_paid" {
					t.Fatal("billing route passed a caller-controlled price or account")
				}
				return SubscriptionUpdate{CheckoutURL: "https://example.test/go-checkout"}, nil
			}, CancelSubscription: func(context.Context, string) (bool, error) { return stored, cancelErr },
			Portal: func(_ context.Context, _, target string) (string, error) {
				returnURL = target
				return "https://example.test/go-portal", nil
			}},
		UserPlan: func(context.Context, string) (PlanState, error) {
			expiry := now.Add(-time.Hour)
			if stored {
				expiry = now.Add(time.Hour)
			}
			return PlanState{Key: "go-paid", ExpiresAt: &expiry}, nil
		}, ResolveStatus: func(context.Context, string, *http.Request) (*Status, error) {
			if providerErr {
				return nil, errors.New("provider details")
			}
			if override {
				return &Status{PlanKey: "go-override", Category: "go-override", Name: "Override", Limits: json.RawMessage(`{}`)}, nil
			}
			return nil, nil
		}}
	h, err := New(options)
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path, body string, status int, fragment string) {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		if w.Code != status || !strings.Contains(w.Body.String(), fragment) {
			t.Fatalf("%s %s got %d: %s", method, path, w.Code, w.Body)
		}
	}
	call("GET", "/status", "", 200, `"planKey":"free"`)
	call("POST", "/checkout", `{"priceId":3}`, 400, `billing.invalidPriceId`)
	call("POST", "/checkout", `{"priceId":"go-forged"}`, 400, `billing.unknownPriceId`)
	call("POST", "/checkout", `{"priceId":"price_go_paid","userId":"go-other"}`, 200, `"checkoutUrl":"https://example.test/go-checkout"`)
	call("POST", "/cancel", "", 400, `billing.cancelFailed`)
	call("POST", "/portal", `{"returnUrl":"https://example.test/go-settings"}`, 200, `"url":"https://example.test/go-portal"`)
	if returnURL != "https://example.test/go-settings" {
		t.Fatal("same-origin legacy return URL was not accepted")
	}
	call("POST", "/portal", `{"returnPath":"/%2foutside.test"}`, 200, `"url":"https://example.test/go-portal"`)
	if returnURL != "https://example.test" {
		t.Fatal("an escaped external return path crossed the app origin")
	}
	stored = true
	call("GET", "/status", "", 200, `"planKey":"go-paid"`)
	call("POST", "/cancel", "", 200, `"canceled":true`)
	cancelErr = payments.ErrProviderConfig
	call("POST", "/cancel", "", 503, `config.notConfigured`)
	override = true
	call("GET", "/status", "", 200, `"planKey":"go-override"`)
	providerErr = true
	call("GET", "/status", "", 502, `billing.statusFailed`)
}
