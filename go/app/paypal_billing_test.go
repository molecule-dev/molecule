package app

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/payments/paypal"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/middleware/billingroutes"
)

func TestSQLitePayPalPlanRevision(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-paypal-revision.sqlite"))
	if err != nil {
		t.Fatal("could not open the PayPal SQLite fixture")
	}
	verifyPayPalPlanRevision(t, pool)
}

func TestPostgreSQLPayPalPlanRevision(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open the PayPal PostgreSQL fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	verifyPayPalPlanRevision(t, pool)
}

func verifyPayPalPlanRevision(t *testing.T, pool database.Pool) {
	t.Helper()
	const subscription = "I-go-owned-plan"
	const previous = "P-go-original"
	const next = "P-go-next"
	const payer = "go-original-payer"
	const approval = "https://www.sandbox.paypal.com/go-plan-reapproval"
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	periodEnd := now.Add(31 * 24 * time.Hour).Format(time.RFC3339)
	var owner atomic.Value
	owner.Store("")
	var wrongOwner, immediate, changed, canceled atomic.Bool
	var revisions, checkouts, cancellations atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/oauth2/token" {
			client, secret, ok := r.BasicAuth()
			if !ok || client != "go-paypal-fixture-client" || secret != "go-paypal-fixture-secret" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = io.WriteString(w, `{"access_token":"go-paypal-fixture-bearer","expires_in":3600}`)
			return
		}
		if r.Header.Get("Authorization") != "Bearer go-paypal-fixture-bearer" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/billing/subscriptions/" + subscription:
			plan, customer, status := previous, payer, "ACTIVE"
			if changed.Load() {
				plan = next
			}
			if wrongOwner.Load() {
				customer = "go-unrelated-payer"
			}
			if canceled.Load() {
				status = "CANCELLED"
			}
			_, _ = fmt.Fprintf(w, `{"id":%q,"status":%q,"plan_id":%q,"custom_id":%q,"subscriber":{"payer_id":%q},"billing_info":{"next_billing_time":%q}}`, subscription, status, plan, owner.Load(), customer, periodEnd)
		case "GET /v1/billing/plans/" + previous:
			_, _ = fmt.Fprintf(w, `{"id":%q,"product_id":"PROD-go-original"}`, previous)
		case "GET /v1/billing/plans/" + next:
			_, _ = fmt.Fprintf(w, `{"id":%q,"product_id":"PROD-go-next"}`, next)
		case "POST /v1/billing/subscriptions/" + subscription + "/revise":
			revisions.Add(1)
			var input struct {
				Plan string `json:"plan_id"`
			}
			key := r.Header.Get("PayPal-Request-Id")
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Plan != next || !strings.HasPrefix(key, "go-") || len(key) > 38 {
				t.Error("the revision did not carry the trusted plan and retry key")
			}
			if immediate.Load() {
				changed.Store(true)
				_, _ = fmt.Fprintf(w, `{"id":%q}`, subscription)
				return
			}
			_, _ = fmt.Fprintf(w, `{"id":%q,"links":[{"rel":"approve","href":%q}]}`, subscription, approval)
		case "POST /v1/billing/subscriptions/" + subscription + "/cancel":
			cancellations.Add(1)
			canceled.Store(true)
			w.WriteHeader(http.StatusNoContent)
		case "POST /v1/billing/subscriptions":
			checkouts.Add(1)
			w.WriteHeader(http.StatusConflict)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider := paypal.New(paypal.Config{ClientID: "go-paypal-fixture-client", ClientSecret: "go-paypal-fixture-secret", BaseURL: server.URL,
		Now: func() time.Time { return now }})
	tiers, err := billingroutes.DefineTiers(billingroutes.Tier{ID: "free", Name: "Free"},
		billingroutes.Tier{ID: "go-next", Name: "Go next plan", StripePriceID: next})
	if err != nil {
		t.Fatal("could not register the PayPal checkout tier")
	}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourcePayment}, Clock: func() time.Time { return now },
		BillingProviders: map[string]payments.Verifier{"paypal": provider}, BillingRouteProvider: "paypal",
		BillingTiers:     tiers,
		BillingRedirects: payments.RedirectConfig{AppOrigin: "https://example.test"},
		BillingPlans: []payments.Plan{
			{Key: "go-original", Platform: "paypal", ProductID: "PROD-go-original", PriceIDs: []string{previous}},
			{Key: "go-next", Platform: "paypal", ProductID: "PROD-go-next", PriceIDs: []string{next}},
		}})
	token, id := f.signup("go-paypal-plan-owner")
	other, _ := f.signup("go-paypal-plan-outsider")
	owner.Store(id)
	path := "/api/users/" + id
	checkPlan := func(body, expected string) {
		t.Helper()
		if !strings.Contains(body, `"planKey":"`+expected+`"`) {
			t.Fatal("the active plan did not match the provider-confirmed state")
		}
	}
	checkPlan(f.call(200, "POST", path+"/verify-payment/paypal", token, `{"subscriptionId":"`+subscription+`"}`).Body.String(), "go-original")
	const requestedPlan = `{"planKey":"go-next"}`
	f.call(401, "PATCH", path+"/plan", other, requestedPlan)
	wrongOwner.Store(true)
	f.call(400, "PATCH", path+"/plan", token, requestedPlan)
	wrongOwner.Store(false)
	if revisions.Load() != 0 || checkouts.Load() != 0 {
		t.Fatal("a cross-account plan change reached the provider mutation")
	}
	for _, response := range []string{
		f.call(201, "PATCH", path+"/plan", token, requestedPlan).Body.String(),
		f.call(200, "POST", "/api/billing/checkout", token, `{"priceId":"`+next+`"}`).Body.String(),
	} {
		if !strings.Contains(response, `"checkoutUrl":"`+approval+`"`) {
			t.Fatal("PayPal's approved redirect was lost on a plan change")
		}
	}
	checkPlan(f.call(200, "GET", path, token, "").Body.String(), "go-original")
	immediate.Store(true)
	checkPlan(f.call(200, "PATCH", path+"/plan", token, requestedPlan).Body.String(), "go-next")
	checkPlan(f.call(200, "GET", path, token, "").Body.String(), "go-next")
	if revisions.Load() != 3 || checkouts.Load() != 0 {
		t.Fatal("changing the plan created a second subscription")
	}
	f.call(400, "POST", "/api/billing/cancel", other, "")
	wrongOwner.Store(true)
	f.call(502, "POST", "/api/billing/cancel", token, "")
	wrongOwner.Store(false)
	if cancellations.Load() != 0 {
		t.Fatal("another buyer's subscription was sent for cancellation")
	}
	f.call(200, "POST", "/api/billing/cancel", token, "")
	f.call(400, "POST", "/api/billing/cancel", token, "")
	if !strings.Contains(f.call(200, "PATCH", path+"/plan", token, `{"planKey":""}`).Body.String(), `"planAutoRenews":false`) || cancellations.Load() != 1 {
		t.Fatal("a repeated cancellation made another upstream mutation")
	}
}
