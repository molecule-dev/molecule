package app

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/payments/stripe"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/entitlements"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestSQLiteUserBillingHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-user-billing.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite billing fixture")
	}
	userBillingHTTP(t, pool)
}

func TestPostgreSQLUserBillingHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL billing fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	userBillingHTTP(t, pool)
}

type receiptFixture struct {
	acknowledge func(context.Context, payments.Proof) error
}

func (receiptFixture) VerificationFlow() payments.VerificationFlow { return payments.StoreReceipt }

func (receiptFixture) VerifyPayment(_ context.Context, input payments.Proof) (payments.Verified, error) {
	if input.Receipt != "go-native-receipt" || input.ProductID != "go-native-product" {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	return payments.Verified{TransactionID: "go-native-transaction", ProductID: input.ProductID}, nil
}

func (fixture receiptFixture) AcknowledgeReceipt(ctx context.Context, proof payments.Proof) error {
	return fixture.acknowledge(ctx, proof)
}

func userBillingHTTP(t *testing.T, pool database.Pool) {
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	expires := now.Add(31 * 24 * time.Hour)
	var user string
	var mu sync.Mutex
	var cancels int
	var checkoutKeys []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer go-billing-protocol" {
			t.Error("provider received a billing request without its API authentication")
		}
		w.Header().Set("Content-Type", "application/json")
		if err := r.ParseForm(); err != nil {
			t.Error("billing provider could not decode a fixture request")
		}
		var doc map[string]any
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/checkout/sessions":
			checkoutKeys = append(checkoutKeys, r.Header.Get("Idempotency-Key"))
			quantity := r.Form.Get("line_items[0][quantity]")
			if r.Form.Get("client_reference_id") != user || r.Form.Get("metadata[go-user-id]") != "go-"+user ||
				r.Form.Get("line_items[0][price]") != "price_go_plan" || quantity != "3" && quantity != "4" ||
				r.Form.Get("success_url") != "https://example.test/plan-updated?provider=stripe&sessionId={CHECKOUT_SESSION_ID}" ||
				!strings.HasPrefix(r.Header.Get("Idempotency-Key"), "go-billing-") {
				t.Error("checkout did not use the authorized owner, configured plan and trusted redirect")
			}
			doc = map[string]any{"id": "cs_go_complete", "url": "https://example.test/go-checkout"}
		case "GET /v1/checkout/sessions/cs_go_complete", "GET /v1/checkout/sessions/cs_go_pending":
			paymentState, identifier := "paid", "cs_go_complete"
			if strings.HasSuffix(r.URL.Path, "pending") {
				paymentState, identifier = "unpaid", "cs_go_pending"
			}
			doc = map[string]any{"id": identifier, "status": "complete", "mode": "subscription", "payment_status": paymentState,
				"client_reference_id": user, "customer": "cus_go_owner", "subscription": "sub_go_plan"}
		case "GET /v1/subscriptions/sub_go_plan":
			doc = map[string]any{"id": "sub_go_plan", "customer": "cus_go_owner", "status": "active", "items": map[string]any{
				"data": []any{map[string]any{"current_period_end": expires.Unix(), "price": map[string]any{"id": "price_go_plan", "product": "prod_go_plan"}}},
			}}
		case "DELETE /v1/subscriptions/sub_go_plan":
			cancels++
			doc = map[string]any{"id": "sub_go_plan", "status": "canceled"}
		case "POST /v1/billing_portal/sessions":
			if r.Form.Get("return_url") != "https://example.test/go-billing" || r.Form.Get("customer") != "cus_go_owner" {
				t.Error("billing portal was not scoped to the established customer and app origin")
			}
			doc = map[string]any{"id": "bps_go_plan", "url": "https://example.test/go-portal"}
		default:
			w.WriteHeader(404)
			doc = map[string]any{"error": "fixture route missing"}
		}
		_ = json.NewEncoder(w).Encode(doc)
	}))
	t.Cleanup(server.Close)
	const webhookKey = "go-billing-notification-fixture"
	provider, err := stripe.New(stripe.Config{BaseURL: server.URL, APIKey: "go-billing-protocol", WebhookSecret: webhookKey})
	if err != nil {
		t.Fatal("could not initialize the Stripe protocol provider")
	}
	verificationOff, err := stripe.New(stripe.Config{BaseURL: server.URL, WebhookSecret: webhookKey})
	if err != nil {
		t.Fatal("could not initialize the webhook-only Stripe provider")
	}
	notificationsOff, err := stripe.New(stripe.Config{BaseURL: server.URL, APIKey: "go-billing-protocol"})
	if err != nil {
		t.Fatal("could not initialize the verification-only Stripe provider")
	}
	acknowledgements := 0
	receipts := receiptFixture{acknowledge: func(ctx context.Context, proof payments.Proof) error {
		acknowledgements++
		rows, err := pool.Query(ctx, `SELECT "transactionId" FROM "payments" WHERE "transactionId"=$1`, "go-native-transaction")
		if err != nil || len(rows.Values) != 1 || proof.Receipt != "go-native-receipt" || proof.ProductID != "go-native-product" {
			t.Error("receipt was acknowledged before its payment was durably stored")
		}
		return fmt.Errorf("store endpoint unavailable in the fixture")
	}}
	captured := &capturedAnalytics{events: make(chan analytics.Event, 64)}
	f := newResourceFixture(t, Config{Database: pool, Clock: func() time.Time { return now }, Resources: []Resource{ResourceUser, ResourcePayment}, Analytics: captured,
		BillingProviders: map[string]payments.Verifier{"stripe": provider, "go-store": receipts,
			"go-verification-off": verificationOff, "go-notifications-off": notificationsOff},
		BillingRedirects: payments.RedirectConfig{AppOrigin: "https://example.test", BillingReturn: "/go-billing"},
		BillingPlans: []payments.Plan{
			{Key: "go-pro", Platform: "stripe", PriceIDs: []string{"price_go_plan"}},
			{Key: "go-native", Platform: "go-store", ProductID: "go-native-product"},
		}})
	owner, userID := f.signup("go-billing-owner")
	other, otherID := f.signup("go-billing-other")
	third, thirdID := f.signup("go-billing-third")
	mu.Lock()
	user = userID
	mu.Unlock()
	path, otherPath, thirdPath := "/api/users/"+userID, "/api/users/"+otherID, "/api/users/"+thirdID
	planCache, err := bond.Require[*entitlements.PlanCache](f.runtime.Registry(), entitlements.PlanCacheCategory)
	if err != nil {
		t.Fatal("app could not resolve the entitlement cache")
	}
	assertCachedPlan := func(plan string) {
		t.Helper()
		state, err := planCache.Resolve(t.Context(), userID)
		if err != nil || state.PlanKey != plan {
			t.Fatal("billing changes did not invalidate the user's warm entitlement cache")
		}
	}
	assertCachedPlan("")
	assertKey := func(body, key string) {
		t.Helper()
		if !strings.Contains(body, fmt.Sprintf(`"errorKey":%q`, key)) {
			t.Errorf("response lacked the expected error key %s", key)
		}
	}
	for _, request := range []struct{ method, path, credential string }{
		{"GET", path + "/verify-payment/go-verification-off?subscriptionId=sub_go_plan", "STRIPE_SECRET_KEY"},
		{"POST", "/api/users/payment-notification/go-notifications-off", "STRIPE_WEBHOOK_SECRET"},
	} {
		response := f.call(503, request.method, request.path, owner, "")
		assertKey(response.Body.String(), "config.notConfigured")
		if !strings.Contains(response.Body.String(), request.credential) || strings.Contains(response.Body.String(), webhookKey) {
			t.Fatal("billing route did not return the safe missing credential detail")
		}
	}
	assertPlan := func(body string, key string, renews bool) {
		t.Helper()
		var result struct {
			Props struct {
				PlanKey    *string `json:"planKey"`
				AutoRenews bool    `json:"planAutoRenews"`
			} `json:"props"`
		}
		if json.Unmarshal([]byte(body), &result) != nil || result.Props.PlanKey == nil || *result.Props.PlanKey != key || result.Props.AutoRenews != renews {
			t.Fatal("user response did not contain the expected normalized plan update")
		}
	}
	f.call(401, "GET", path+"/verify-payment/stripe?subscriptionId=cs_go_complete", "", "")
	f.call(401, "POST", path+"/billing-portal/stripe", other, "")
	f.call(400, "PATCH", path+"/plan", owner, `{"planKey":"go-unregistered"}`)
	assertKey(f.call(400, "PATCH", path+"/plan", owner, `{"planKey":"go-native"}`).Body.String(), "user.error.subscriptionActivationRequiresVerification")
	f.call(404, "POST", path+"/billing-portal/stripe", owner, "")
	assertKey(f.call(403, "POST", path+"/verify-payment/stripe", owner, `{"subscriptionId":"sub_go_plan"}`).Body.String(), "user.payment.subscriptionOwnershipMismatch")
	assertKey(f.call(400, "GET", path+"/verify-payment/stripe?subscriptionId=cs_go_pending", owner, "").Body.String(), "user.payment.verificationFailed")
	checkout := f.call(201, "PATCH", path+"/plan", owner, `{"planKey":"go-pro","quantity":3,"priceId":"go-forged"}`)
	if checkout.Header().Get("Cache-Control") != "no-store" || !strings.Contains(checkout.Body.String(), `"checkoutUrl":"https://example.test/go-checkout"`) {
		t.Fatal("checkout response did not carry its trusted, private destination")
	}
	f.call(201, "PATCH", path+"/plan", owner, `{"planKey":"go-pro","quantity":3}`)
	f.call(201, "PATCH", path+"/plan", owner, `{"planKey":"go-pro","quantity":4}`)
	mu.Lock()
	if len(checkoutKeys) != 3 || checkoutKeys[0] != checkoutKeys[1] || checkoutKeys[0] == checkoutKeys[2] {
		t.Error("an identical checkout did not reuse its key or a changed quantity reused it")
	}
	mu.Unlock()
	assertKey(f.call(403, "GET", otherPath+"/verify-payment/stripe?subscriptionId=cs_go_complete", other, "").Body.String(),
		"user.payment.subscriptionOwnershipMismatch")
	assertPlan(f.call(200, "GET", path+"/verify-payment/stripe?sessionId=cs_go_complete", owner, "").Body.String(), "go-pro", true)
	assertCachedPlan("go-pro")
	assertPlan(f.call(200, "POST", path+"/verify-payment/stripe", owner, `{"subscriptionId":"sub_go_plan"}`).Body.String(), "go-pro", true)
	assertKey(f.call(403, "GET", otherPath+"/verify-payment/stripe?subscriptionId=cs_go_complete", other, "").Body.String(), "user.payment.transactionAlreadyClaimed")
	portal := f.call(200, "POST", path+"/billing-portal/stripe", owner, `{"returnPath":"//outside.test/go-portal"}`)
	if !strings.Contains(portal.Body.String(), `"url":"https://example.test/go-portal"`) || portal.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatal("portal response lacked its private hosted session")
	}
	assertPlan(f.call(200, "PATCH", path+"/plan", owner, `{"planKey":""}`).Body.String(), "go-pro", false)
	mu.Lock()
	if cancels != 1 {
		t.Error("downgrade did not cancel the user's subscription before preserving their paid period")
	}
	mu.Unlock()
	assertExpiry := func(expected *time.Time) {
		t.Helper()
		var result struct {
			Props struct {
				Expiry *time.Time `json:"planExpiresAt"`
			} `json:"props"`
		}
		if json.Unmarshal(f.call(200, "GET", path, owner, "").Body.Bytes(), &result) != nil ||
			expected == nil && result.Props.Expiry != nil || expected != nil && (result.Props.Expiry == nil || !expected.Equal(*result.Props.Expiry)) {
			t.Fatal("payment event did not preserve the expected subscription expiry")
		}
	}
	postEvent := func(expected int, event, kind, status string, occurred, end time.Time, signed bool) {
		t.Helper()
		body := fmt.Sprintf(`{"id":%q,"type":%q,"created":%d,"data":{"object":{"id":"sub_go_plan","customer":"cus_go_owner",
			"status":%q,"items":{"data":[{"current_period_end":%d,"price":{"id":"price_go_plan","product":"prod_go_plan"}}]}}}}`,
			event, kind, occurred.Unix(), status, end.Unix())
		r := httptest.NewRequest("POST", "/api/users/payment-notification/stripe", strings.NewReader(body))
		if signed {
			mac := hmac.New(sha256.New, []byte(webhookKey))
			_, _ = fmt.Fprintf(mac, "%d.%s", now.Unix(), body)
			r.Header.Set("Stripe-Signature", fmt.Sprintf("t=%d,v1=%x", now.Unix(), mac.Sum(nil)))
		}
		response := httptest.NewRecorder()
		f.runtime.ServeHTTP(response, r)
		if response.Code != expected || expected == 200 && response.Body.String() != "OK" {
			t.Fatalf("payment notification returned %d, want %d", response.Code, expected)
		}
	}
	extended := expires.Add(31 * 24 * time.Hour)
	postEvent(400, "evt_go_unsigned", "customer.subscription.updated", "active", now.Add(-time.Minute), extended, false)
	postEvent(200, "evt_go_past_due", "customer.subscription.updated", "past_due", now.Add(-4*time.Minute), extended, true)
	assertExpiry(&expires)
	postEvent(200, "evt_go_renewed", "customer.subscription.updated", "active", now.Add(-3*time.Minute), extended, true)
	assertExpiry(&extended)
	postEvent(200, "evt_go_out_of_order", "customer.subscription.updated", "active", now.Add(-4*time.Minute), extended.Add(time.Hour), true)
	assertExpiry(&extended)
	postEvent(200, "evt_go_cancelled", "customer.subscription.deleted", "canceled", now.Add(-2*time.Minute), extended, true)
	postEvent(200, "evt_go_renewed", "customer.subscription.updated", "active", now.Add(-3*time.Minute), extended, true)
	assertExpiry(nil)
	assertPlan(f.call(200, "GET", path, owner, "").Body.String(), "", false)
	assertCachedPlan("")
	assertPlan(f.call(200, "POST", otherPath+"/verify-payment/go-store", other, `{"planKey":"go-native","receipt":"go-native-receipt"}`).Body.String(), "go-native", false)
	assertKey(f.call(403, "POST", thirdPath+"/verify-payment/go-store", third, `{"planKey":"go-native","receipt":"go-native-receipt"}`).Body.String(),
		"user.payment.transactionAlreadyClaimed")
	if acknowledgements != 1 {
		t.Fatal("only the accepted owner should trigger receipt acknowledgement")
	}
	if err := f.runtime.Close(); err != nil {
		t.Fatal("the app did not drain payment analytics")
	}
	close(captured.events)
	var recorded []analytics.Event
	for event := range captured.events {
		if strings.HasPrefix(event.Name, "payment.record_") {
			recorded = append(recorded, event)
		}
	}
	want := []analytics.Event{
		{Name: "payment.record_stored", UserID: userID, Properties: analytics.Properties{"platformKey": "stripe", "productId": "prod_go_plan"}},
		{Name: "payment.record_store_conflict", UserID: otherID, Properties: analytics.Properties{"platformKey": "stripe", "productId": "prod_go_plan"}},
		{Name: "payment.record_stored", UserID: otherID, Properties: analytics.Properties{"platformKey": "go-store", "productId": "go-native-product"}},
		{Name: "payment.record_store_conflict", UserID: thirdID, Properties: analytics.Properties{"platformKey": "go-store", "productId": "go-native-product"}},
	}
	if !reflect.DeepEqual(recorded, want) {
		t.Fatalf("payment analytics captured %d events, expected %d first claims and conflicts with public fields", len(recorded), len(want))
	}
}
