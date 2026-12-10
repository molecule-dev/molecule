package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/payments/stripe"
	"github.com/molecule-dev/molecule/go/bonds/ratelimit/memory"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/paymentmethod"
)

const legacyPaymentMethodCustomersDDL = `CREATE TABLE "payment_method_customers" (
	"id" UUID PRIMARY KEY NOT NULL, "userId" UUID NOT NULL, "provider" TEXT NOT NULL,
	"providerCustomerId" TEXT NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL,
	UNIQUE ("userId", "provider"), UNIQUE ("provider", "providerCustomerId"))`

func TestSQLitePaymentMethodsHTTP(t *testing.T) {
	for _, schema := range []string{"New", "Legacy"} {
		t.Run(schema, func(t *testing.T) {
			pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-payment-methods.sqlite"))
			if err != nil {
				t.Fatal("could not open SQLite payment method fixture")
			}
			t.Cleanup(func() { _ = pool.Close() })
			if schema == "Legacy" {
				if _, err := pool.Exec(t.Context(), legacyPaymentMethodCustomersDDL); err != nil {
					t.Fatal("could not initialize the legacy SQLite saved-method schema")
				}
			}
			paymentMethodsHTTP(t, pool)
		})
	}
}

func TestPostgreSQLPaymentMethodsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL payment method fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	paymentMethodsHTTP(t, pool)
}

func TestPaymentMethodsSetupWithoutProvider(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-unconfigured-payment-methods.sqlite"))
	if err != nil {
		t.Fatal("could not open fixture")
	}
	app := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourcePaymentMethod}})
	definitions := app.runtime.Secrets().Definitions([]string{"STRIPE_SECRET_KEY"})
	if len(definitions) != 1 || definitions[0].Required == nil || !*definitions[0].Required ||
		definitions[0].HelpURL != "https://dashboard.stripe.com/apikeys" {
		t.Fatal("saved methods did not declare their Stripe configuration")
	}
	if denied := app.call(401, "POST", "/api/me/payment-methods/setup-intent", "", ""); denied.Body.String() != `{"error":"Unauthorized.","errorKey":"resource.error.unauthorized"}` {
		t.Fatal("the mounted payment method authorization gate did not return the resource envelope")
	}
	token, _ := app.signup("go-payment-methods-without-provider")
	response := app.call(503, "POST", "/api/me/payment-methods/setup-intent", token, "")
	if response.Body.String() != `{"error":"A payment method setup provider is not configured.","errorKey":"paymentMethod.error.setupIntentFailed"}` || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("missing provider did not produce the configured error and cache policy")
	}
}

type cardProviderFixture struct {
	mu        sync.Mutex
	customers map[string]string
	cards     map[string]string
	intents   map[string]string
	detached  map[string]int
	badSetup  bool
}

func (fixture *cardProviderFixture) serve(t *testing.T, w http.ResponseWriter, r *http.Request) {
	t.Helper()
	fixture.mu.Lock()
	defer fixture.mu.Unlock()
	if r.Header.Get("Authorization") != "Bearer go-payment-fixture-key" {
		t.Error("stripe fixture was called without the provider credential")
		http.Error(w, "unauthorized", 401)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if err := r.ParseForm(); err != nil {
		t.Error("provider form could not be decoded")
	}
	switch r.Method + " " + r.URL.Path {
	case "POST /v1/customers":
		user, key := r.Form.Get("metadata[go-user-id]"), r.Header.Get("Idempotency-Key")
		if !strings.HasPrefix(user, "go-") || !strings.HasPrefix(key, "go-card-customer-") {
			t.Error("test customer was missing its isolated ownership or retry identity")
		}
		customer := fixture.customers[user]
		if customer == "" {
			customer = fmt.Sprintf("cus_go_%d", len(fixture.customers)+1)
			fixture.customers[user] = customer
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"id": customer})
	case "POST /v1/setup_intents":
		user, key := r.Form.Get("metadata[go-user-id]"), r.Header.Get("Idempotency-Key")
		customer := r.Form.Get("customer")
		if customer == "" || fixture.customers[user] != customer || !strings.HasPrefix(key, "go-card-setup-") || r.Form.Get("usage") != "off_session" {
			t.Error("SetupIntent lacked its durable customer binding")
		}
		if fixture.intents == nil {
			fixture.intents = make(map[string]string)
		}
		intent := fixture.intents[key]
		if intent == "" {
			intent = fmt.Sprintf("seti_go_%d", len(fixture.intents)+1)
			fixture.intents[key] = intent
		}
		if fixture.badSetup {
			customer = "cus_go_wrong_customer"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"id": intent,
			"customer": customer, "client_secret": "go-setup-receipt"})
	default:
		method := strings.TrimPrefix(r.URL.Path, "/v1/payment_methods/")
		if id, found := strings.CutSuffix(method, "/detach"); found && r.Method == http.MethodPost {
			fixture.detached[id]++
			if id == "pm_go_detach_failure" {
				w.WriteHeader(502)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": id})
			return
		}
		if customer := fixture.cards[method]; customer != "" && r.Method == http.MethodGet {
			_ = json.NewEncoder(w).Encode(map[string]any{"id": method, "customer": customer,
				"card": map[string]any{"last4": "4242", "brand": "visa", "exp_month": 12, "exp_year": 2040}})
			return
		}
		http.Error(w, "missing", 404)
	}
}

func paymentMethodsHTTP(t *testing.T, pool database.Pool) {
	const api = "/api/me/payment-methods"
	upstream := &cardProviderFixture{customers: make(map[string]string), cards: make(map[string]string), detached: make(map[string]int)}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { upstream.serve(t, w, r) }))
	t.Cleanup(server.Close)
	provider, err := stripe.New(stripe.Config{BaseURL: server.URL, APIKey: "go-payment-fixture-key"})
	if err != nil {
		t.Fatal("could not initialize Stripe protocol fixture")
	}
	limiter, err := memory.New(memory.Config{Options: ratelimit.Options{Limits: ratelimit.Limits{Max: 2, Window: time.Minute}}})
	if err != nil {
		t.Fatal("could not initialize setup rate limiter")
	}
	clock := func() time.Time { return time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC) }
	f := newResourceFixture(t, Config{Database: pool, PaymentMethods: provider, RateLimiter: limiter, Clock: clock,
		Resources: []Resource{ResourceUser, ResourcePaymentMethod}})
	buyerToken, buyer := f.signup("go-payment-method-owner")
	otherToken, other := f.signup("go-payment-method-other")
	f.call(401, "POST", api+"/setup-intent", "", "")
	f.call(401, "GET", api, "", "")
	if got := f.call(200, "GET", api, buyerToken, ""); strings.TrimSpace(got.Body.String()) != `[]` {
		t.Fatal("empty saved-method collection differs from the original response")
	}
	setup := func(token, expected string) paymentmethod.Setup {
		t.Helper()
		result := f.call(201, "POST", api+"/setup-intent", token, "")
		var value paymentmethod.Setup
		if err := json.Unmarshal(result.Body.Bytes(), &value); err != nil || value.CustomerID == "" || value.ClientSecret == "" ||
			value.Provider != "stripe" || result.Header().Get("Cache-Control") != "no-store" || result.Header().Get("RateLimit-Remaining") != expected {
			t.Fatal("setup response lacked its expected customer, rate limit, or cache policy")
		}
		return value
	}
	first, next := setup(buyerToken, "1"), setup(buyerToken, "0")
	if first != next {
		t.Fatal("repeated setup requests did not reuse the same intent and customer")
	}
	if response := f.call(429, "POST", api+"/setup-intent", buyerToken, ""); response.Header().Get("Retry-After") == "" {
		t.Fatal("setup limit lacked a retry header")
	}
	alienSetup := setup(otherToken, "1")
	if alienSetup.CustomerID == first.CustomerID {
		t.Fatal("independent accounts shared a customer")
	}

	upstream.mu.Lock()
	upstream.cards["pm_go_visa"] = first.CustomerID
	upstream.cards["pm_go_detach_failure"] = first.CustomerID
	upstream.cards["pm_go_other"] = alienSetup.CustomerID
	upstream.mu.Unlock()
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	svc := paymentmethod.New(store, provider, nil)
	nextWindow := paymentmethod.New(store, provider, func() time.Time { return clock().Add(5 * time.Minute) })
	if intent, err := nextWindow.CreateSetup(t.Context(), buyer); err != nil || intent.ID == first.ID || intent.CustomerID != first.CustomerID {
		t.Fatal("the next setup window did not create a new intent for the same customer")
	}
	if _, err := svc.Attach(t.Context(), buyer, "pm_go_other"); !errors.Is(err, paymentmethod.ErrCustomerMismatch) {
		t.Fatal("an unrelated customer's provider card could be attached")
	}
	const workers = 8
	var wg sync.WaitGroup
	created := make(chan paymentmethod.Method, workers)
	for range workers {
		wg.Go(func() {
			value, err := svc.Attach(t.Context(), buyer, "pm_go_visa")
			if err != nil || !value.IsDefault || value.Last4 != "4242" || value.ProviderCustomerID != first.CustomerID {
				t.Error("parallel attach did not return the same confirmed card")
				return
			}
			created <- value
		})
	}
	wg.Wait()
	close(created)
	var one paymentmethod.Method
	for method := range created {
		if one.ID == "" {
			one = method
		} else if one.ID != method.ID {
			t.Fatal("parallel attach created duplicate local rows")
		}
	}
	if !isID(one.ID) {
		t.Fatal("no saved method was created")
	}
	second, err := svc.Attach(t.Context(), buyer, "pm_go_detach_failure")
	if err != nil || second.IsDefault {
		t.Fatal("second card must start without the existing default")
	}
	f.call(404, "PUT", api+"/"+one.ID+"/default", otherToken, "")
	f.call(404, "DELETE", api+"/"+one.ID, otherToken, "")
	f.call(200, "PUT", api+"/"+second.ID+"/default", buyerToken, "")
	var all []paymentmethod.Method
	if err := json.Unmarshal(f.call(200, "GET", api, buyerToken, "").Body.Bytes(), &all); err != nil || len(all) != 2 ||
		all[0].ID != second.ID || !all[0].IsDefault || all[1].IsDefault {
		t.Fatal("default promotion did not atomically assign one default")
	}
	for index := range workers {
		wg.Go(func() {
			id := []string{one.ID, second.ID}[index%2]
			if _, err := svc.SetDefault(t.Context(), buyer, id); err != nil {
				t.Error("parallel default promotion failed")
			}
		})
	}
	wg.Wait()
	rows, err := svc.List(t.Context(), buyer)
	if err != nil || len(rows) != 2 || rows[0].IsDefault == rows[1].IsDefault {
		t.Fatal("concurrent promotions violated the unique default")
	}
	f.call(204, "DELETE", api+"/"+second.ID, buyerToken, "")
	f.call(204, "DELETE", api+"/"+one.ID, buyerToken, "")
	f.call(404, "DELETE", api+"/"+one.ID, buyerToken, "")
	upstream.mu.Lock()
	if upstream.detached["pm_go_visa"] != 1 || upstream.detached["pm_go_detach_failure"] != 1 || len(upstream.customers) != 2 {
		t.Error("owner isolation or retry behavior caused unexpected provider calls")
	}
	upstream.mu.Unlock()

	// A method from an older app may have no recorded customer. Its known owner
	// must still prove the provider binding before it can be backfilled.
	legacy := uuid.New()
	if _, err := store.Create(t.Context(), "payment_methods", database.Record{"id": legacy, "userId": other, "provider": "stripe",
		"providerCustomerId": "", "providerPaymentMethodId": "pm_go_other", "last4": "4242", "brand": "visa",
		"expMonth": 12, "expYear": 2040, "createdAt": time.Now().UTC()}); err != nil {
		t.Fatal("could not initialize legacy saved payment data")
	}
	backfilled, err := svc.Attach(t.Context(), other, "pm_go_other")
	if err != nil || backfilled.ID != legacy || backfilled.ProviderCustomerID != alienSetup.CustomerID {
		t.Fatal("legacy saved payment ownership could not be proved and backfilled")
	}
	upstream.mu.Lock()
	upstream.badSetup = true
	upstream.mu.Unlock()
	invalidToken, invalidUser := f.signup("go-invalid-setup")
	invalid := f.call(502, "POST", api+"/setup-intent", invalidToken, "")
	if !strings.Contains(invalid.Body.String(), `"errorKey":"paymentMethod.error.setupIntentFailed"`) ||
		strings.Contains(invalid.Body.String(), "go-setup-receipt") {
		t.Fatal("the API did not safely report the provider's mismatched customer")
	}
	binding, err := store.FindOne(t.Context(), "payment_method_customers", []database.Condition{
		{Field: "userId", Operator: database.Equal, Value: invalidUser},
	})
	if err != nil || binding != nil {
		t.Fatal("a rejected setup intent created a local customer binding")
	}
}
