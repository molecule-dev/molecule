package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/payments/stripe"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/middleware/billingroutes"
)

func TestSQLiteFrontendBillingHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-frontend-billing.sqlite"))
	if err != nil {
		t.Fatal("could not open billing SQLite fixture")
	}
	frontendBillingHTTP(t, pool)
}

func TestPostgreSQLFrontendBillingHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open billing PostgreSQL fixture")
	}
	frontendBillingHTTP(t, pool)
}

func frontendBillingHTTP(t *testing.T, pool database.Pool) {
	t.Helper()
	var starts, changes, cancels, portals atomic.Int32
	var pastDue atomic.Bool
	var firstID atomic.Value
	firstID.Store("")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-billing-route-key" || r.ParseForm() != nil {
			t.Error("billing request did not use configured provider credentials or form encoding")
			w.WriteHeader(400)
			return
		}
		const sub = `{"id":"sub_go_route","customer":"cus_go_route","status":%q,"cancel_at_period_end":%t,"items":{"data":[{"id":"si_go_route","price":{"id":%q,"product":"prod_go_route"},"current_period_end":1924992000}]}}`
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/checkout/sessions":
			starts.Add(1)
			idempotency := r.Header.Get("Idempotency-Key")
			if !strings.HasPrefix(idempotency, "go-billing-") || r.Form.Get("line_items[0][price]") != "price_go_route" || r.Form.Get("line_items[0][quantity]") != "1" ||
				!strings.HasPrefix(r.Form.Get("metadata[go-user-id]"), "go-") || !strings.HasPrefix(r.Form.Get("success_url"), "https://example.test/") {
				t.Error("checkout did not use trusted catalogue pricing, redirects and stable metadata")
			}
			if initial := firstID.Load().(string); initial != "" && initial != idempotency {
				t.Error("checkout retry changed the provider idempotency key")
			}
			firstID.Store(idempotency)
			fmt.Fprint(w, `{"id":"cs_go_route","url":"https://example.test/go-checkout"}`)
		case "GET /v1/subscriptions/sub_go_route":
			state := "active"
			if pastDue.Load() {
				state = "past_due"
			}
			fmt.Fprintf(w, sub, state, false, "price_go_old")
		case "POST /v1/subscriptions/sub_go_route":
			if r.Form.Get("cancel_at_period_end") == "true" {
				cancels.Add(1)
				fmt.Fprintf(w, sub, "active", true, "price_go_route")
				return
			}
			changes.Add(1)
			if r.Form.Get("proration_behavior") != "always_invoice" || r.Form.Get("payment_behavior") != "error_if_incomplete" ||
				r.Form.Get("items[0][id]") != "si_go_route" || r.Form.Get("items[0][price]") != "price_go_route" || r.Form.Get("items[0][quantity]") != "1" {
				t.Error("upgrade did not require a successful prorated payment for the selected seats")
			}
			fmt.Fprintf(w, sub, "active", false, "price_go_route")
		case "POST /v1/billing_portal/sessions":
			portals.Add(1)
			if r.Form.Get("customer") != "cus_go_route" || r.Form.Get("return_url") != "https://example.test/go-account" {
				t.Error("portal used an unverified purchaser or an external redirect")
			}
			fmt.Fprint(w, `{"id":"bps_go_route","url":"https://example.test/go-portal"}`)
		default:
			t.Error("billing app called an unexpected provider operation")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	provider, err := stripe.New(stripe.Config{BaseURL: server.URL, APIKey: "go-billing-route-key"})
	if err != nil {
		t.Fatal(err)
	}
	monthly := int64(900)
	tiers, err := billingroutes.DefineTiers(billingroutes.Tier{ID: "free", Name: "Free"}, billingroutes.Tier{ID: "go-route-pro", Name: "Go Billing Pro",
		PriceMonthly: &monthly, StripePriceID: "price_go_route", Limits: json.RawMessage(`{"projects":10}`)})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourcePayment}, Clock: func() time.Time { return now },
		BillingTiers: tiers, BillingProviders: map[string]payments.Verifier{"stripe": provider},
		BillingRedirects: payments.RedirectConfig{AppOrigin: "https://example.test", BillingReturn: "/go-account"}})
	definitions := f.runtime.Secrets().Definitions([]string{"STRIPE_SECRET_KEY"})
	if len(definitions) != 1 || definitions[0].HelpURL != "https://dashboard.stripe.com/apikeys" {
		t.Fatal("billing did not publish the declared configuration to the application")
	}
	buyerToken, buyer := f.signup("go-billing-route-buyer")
	otherToken, _ := f.signup("go-billing-route-other")
	const api = "/api/billing"
	f.call(401, "GET", api+"/status", "", "")
	if response := f.call(200, "GET", api+"/tiers", "", ""); !strings.Contains(response.Body.String(), `"stripePriceId":"price_go_route"`) || !strings.Contains(response.Body.String(), `"price":"$9/mo"`) {
		t.Fatal("public frontend catalogue did not link the expected purchasable tier")
	}
	f.call(400, "POST", api+"/checkout", buyerToken, `{"priceId":"price_go_forged"}`)
	for range 2 {
		w := f.call(200, "POST", api+"/checkout", buyerToken, `{"priceId":"price_go_route","userId":"go-forged"}`)
		if !strings.Contains(w.Body.String(), `"checkoutUrl":"https://example.test/go-checkout"`) || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("checkout response did not expose a private hosted session")
		}
	}
	if starts.Load() != 2 {
		t.Fatal("only authorized checkout requests should reach Stripe")
	}
	plans, _ := bond.Get[payments.PlanService](f.runtime.Registry(), payments.PlanCategory)
	if tier, found := plans.FindByIdentifier("stripe", "price_go_route"); !found || tier.Key != "go-route-pro" {
		t.Fatal("frontend tier was not registered for receipt and webhook resolution")
	}
	ledger, _ := bond.Get[payments.RecordService](f.runtime.Registry(), payments.RecordCategory)
	if err := ledger.Store(t.Context(), payments.Record{UserID: buyer, Platform: "stripe", TransactionID: "sub_go_route", ProductID: "price_go_route",
		Data: map[string]any{"customerId": "cus_go_route"}}); err != nil {
		t.Fatal(err)
	}
	store := pool.(database.Stores).DataStore()
	if _, err := store.UpdateByID(t.Context(), "users", buyer, database.Record{"planKey": "go-route-pro", "planExpiresAt": now.Add(time.Hour)}); err != nil {
		t.Fatal(err)
	}
	if w := f.call(200, "GET", api+"/status", buyerToken, ""); !strings.Contains(w.Body.String(), `"planKey":"go-route-pro"`) || !strings.Contains(w.Body.String(), `"isFree":false`) {
		t.Fatal("billing status did not use the authenticated user's current plan")
	}
	if w := f.call(200, "GET", api+"/status", otherToken, ""); !strings.Contains(w.Body.String(), `"planKey":"free"`) {
		t.Fatal("another account's stored plan was exposed")
	}
	if w := f.call(200, "POST", api+"/checkout", buyerToken, `{"priceId":"price_go_route"}`); !strings.Contains(w.Body.String(), `"updated":true`) || !strings.Contains(w.Body.String(), `"autoRenews":true`) {
		t.Fatal("existing paid subscription did not use an immediate paid upgrade")
	}
	pastDue.Store(true)
	f.call(502, "POST", api+"/checkout", buyerToken, `{"priceId":"price_go_route"}`)
	pastDue.Store(false)
	f.call(400, "POST", api+"/cancel", otherToken, "")
	f.call(200, "POST", api+"/cancel", buyerToken, "")
	f.call(502, "POST", api+"/portal", otherToken, `{"returnPath":"/go-account"}`)
	f.call(200, "POST", api+"/portal", buyerToken, `{"returnPath":"//go-outside.test"}`)
	if starts.Load() != 2 || changes.Load() != 1 || cancels.Load() != 1 || portals.Load() != 1 {
		t.Fatal("operations escaped trusted buyer association or retried an unpaid plan")
	}
}
