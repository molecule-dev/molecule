package paypal

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const fixtureClient = "go-paypal-client"
const fixtureCredential = "go-paypal-initial"
const fixtureBearer = "go-paypal-access"

func requireAPIError(t *testing.T, err error, status int, name string) {
	t.Helper()
	var failure *APIError
	if !errors.As(err, &failure) || failure.Status != status || failure.Name != name {
		t.Fatalf("expected PayPal HTTP %d (%s), got %v", status, name, err)
	}
}

func fixtureOAuth(t *testing.T, w http.ResponseWriter, r *http.Request, credential, bearer string) {
	t.Helper()
	id, presented, ok := r.BasicAuth()
	body, _ := io.ReadAll(r.Body)
	if !ok || id != fixtureClient || presented != credential || r.Method != http.MethodPost ||
		r.Header.Get("Content-Type") != "application/x-www-form-urlencoded" || string(body) != "grant_type=client_credentials" {
		t.Error("unexpected PayPal client-credentials token request")
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"access_token": bearer, "token_type": "Bearer", "expires_in": 120})
}

func TestPayPalOAuthCacheScopeAndErrorDialects(t *testing.T) {
	const rotated = "go-paypal-rotated"
	const replacement = "go-paypal-next"
	var oauthCalls atomic.Int64
	var planCalls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/oauth2/token":
			oauthCalls.Add(1)
			_, supplied, _ := r.BasicAuth()
			if supplied == rotated {
				fixtureOAuth(t, w, r, rotated, replacement)
				return
			}
			fixtureOAuth(t, w, r, fixtureCredential, fixtureBearer)
		case plansPath + "/P-go-plan":
			header := r.Header.Get("Authorization")
			switch planCalls.Add(1) {
			case 1:
				if header != "Bearer "+fixtureBearer {
					t.Error("PayPal initial bearer token was not used")
				}
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, `{"name":"RESOURCE_NOT_FOUND","debug_id":"go-debug","message":"private diagnostics"}`)
			case 2:
				if header != "Bearer "+replacement {
					t.Error("PayPal reused a bearer token after credential rotation")
				}
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = io.WriteString(w, `{"error":"invalid_token","error_description":"private diagnostics"}`)
			default:
				_, _ = io.WriteString(w, `{"id":"P-go-plan","product_id":"PROD-go-product"}`)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	t.Setenv(clientIDEnv, "")
	t.Setenv(secretEnv, "")
	p := New(Config{BaseURL: server.URL})
	if _, err := p.AccessToken(t.Context()); !errors.Is(err, payments.ErrProviderConfig) {
		t.Fatalf("missing PayPal credential was not reported as configuration: %v", err)
	}
	t.Setenv(clientIDEnv, fixtureClient)
	t.Setenv(secretEnv, fixtureCredential)
	var group sync.WaitGroup
	for range 10 {
		group.Go(func() {
			bearer, err := p.AccessToken(t.Context())
			if err != nil || bearer != fixtureBearer {
				t.Errorf("client-credentials grant was not returned: %v", err)
			}
		})
	}
	group.Wait()
	_, err := p.GetPlan(t.Context(), "P-go-plan")
	requireAPIError(t, err, 404, "RESOURCE_NOT_FOUND")
	if oauthCalls.Load() != 1 || strings.Contains(err.Error(), "private diagnostics") {
		t.Fatal("grant was repeated or PayPal diagnostics were echoed")
	}
	t.Setenv(secretEnv, rotated)
	_, err = p.GetPlan(t.Context(), "P-go-plan")
	requireAPIError(t, err, 401, "invalid_token")
	if oauthCalls.Load() != 2 || planCalls.Load() != 2 {
		t.Fatal("credential rotation did not refresh auth, or a failed API operation retried automatically")
	}
	plan, err := p.GetPlan(t.Context(), "P-go-plan")
	if err != nil || plan.ProductID != "PROD-go-product" || oauthCalls.Load() != 3 {
		t.Fatalf("rejected bearer was not invalidated: %v", err)
	}
	if strings.Contains(fmt.Sprintf("%#v", p), replacement) {
		t.Fatal("provider diagnostic exposed its stored access token")
	}
	registry := secrets.New(nil)
	if err := RegisterSecrets(registry); err != nil || len(registry.Definitions(nil)) != 4 {
		t.Fatal("PayPal secret declarations are incomplete")
	}
}

func TestPayPalCheckoutAndBuyerBoundVerification(t *testing.T) {
	const configuredWebhook = "go-paypal-listener"
	const buyer = "go-buyer"
	const payer = "go-payer"
	const subscription = "I-go-subscription"
	const orderID = "go-order"
	const captureID = "go-capture"
	const planID = "P-go-plan"
	const productID = "PROD-go-product"
	fixed := time.Date(2025, 1, 2, 3, 4, 5, 0, time.UTC)
	next := fixed.Add(31 * 24 * time.Hour)
	var captures atomic.Int64
	var canceled atomic.Bool
	var completed atomic.Bool
	var status atomic.Value
	status.Store("ACTIVE")
	var requester struct {
		Buyer string `json:"custom_id"`
		Plan  string `json:"plan_id"`
	}
	subscriptionJSON := func() map[string]any {
		return map[string]any{
			"id": subscription, "status": status.Load().(string), "plan_id": planID, "custom_id": buyer,
			"subscriber":   map[string]string{"payer_id": payer},
			"billing_info": map[string]string{"next_billing_time": next.Format(time.RFC3339)},
		}
	}
	orderJSON := func() Order {
		unit := PurchaseUnit{ProductID: productID, Buyer: buyer, Amount: Amount{Value: "15.00", Currency: "USD"}}
		order := Order{ID: orderID, Status: "APPROVED", Intent: "CAPTURE", Payer: Person{PayerID: payer}}
		if completed.Load() {
			order.Status = "COMPLETED"
			unit.Payments.Captures = []Capture{{ID: captureID, Status: "COMPLETED", Amount: Amount{Value: "15.0", Currency: "USD"}}}
		}
		order.Units = []PurchaseUnit{unit}
		return order
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/oauth2/token" {
			fixtureOAuth(t, w, r, fixtureCredential, fixtureBearer)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+fixtureBearer {
			t.Error("PayPal API request did not use bearer auth")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "POST " + subscriptionsPath:
			input := requester
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.Buyer != buyer || input.Plan != planID ||
				r.Header.Get("PayPal-Request-Id") != "go-checkout-retry" {
				t.Errorf("invalid subscription cart or buyer binding: %v", err)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": subscription, "links": []Link{{Rel: "approve", Href: "https://www.sandbox.paypal.com/go-checkout"}}})
		case "GET " + subscriptionsPath + "/" + subscription:
			_ = json.NewEncoder(w).Encode(subscriptionJSON())
		case "POST " + subscriptionsPath + "/" + subscription + "/cancel":
			canceled.Store(true)
			status.Store("CANCELLED")
			w.WriteHeader(http.StatusNoContent)
		case "GET " + plansPath + "/" + planID:
			_ = json.NewEncoder(w).Encode(Plan{ID: planID, ProductID: productID})
		case "GET " + ordersPath + "/" + orderID:
			_ = json.NewEncoder(w).Encode(orderJSON())
		case "POST " + ordersPath + "/" + orderID + "/capture":
			if !strings.HasPrefix(r.Header.Get("PayPal-Request-Id"), "go-capture-") ||
				r.Header.Get("Prefer") != "return=representation" {
				t.Error("order capture did not carry a stable idempotency key or full representation preference")
			}
			completed.Store(true)
			captures.Add(1)
			_ = json.NewEncoder(w).Encode(orderJSON())
		default:
			t.Errorf("unrecognized PayPal operation: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	p := New(Config{ClientID: fixtureClient, ClientSecret: fixtureCredential, BaseURL: server.URL, WebhookID: configuredWebhook, Now: func() time.Time {
		return fixed
	}})
	session, err := p.CreateCheckout(t.Context(), payments.Checkout{
		PriceID: planID, ReferenceID: buyer, Quantity: 1, IdempotencyKey: "go-checkout-retry",
		SuccessURL: "https://app.example.test/go-success", CancelURL: "https://app.example.test/go-cancel",
	})
	if err != nil || session.ID != subscription || session.URL == "" {
		t.Fatalf("PayPal subscription checkout: %+v %v", session, err)
	}
	_, err = p.VerifyPayment(t.Context(), payments.Proof{Reference: orderID, BuyerRef: "go-impostor"})
	if !errors.Is(err, payments.ErrInvalidProof) || captures.Load() != 0 {
		t.Fatalf("an order with the wrong owner reached capture: %v", err)
	}
	for range 2 {
		got, err := p.VerifyPayment(t.Context(), payments.Proof{Reference: orderID, BuyerRef: buyer, ProductID: productID})
		if err != nil || got.BuyerRef != buyer || got.TransactionID != captureID || got.CustomerID != payer || !got.ViaCheckout {
			t.Fatalf("buyer-bound captured order: %+v %v", got, err)
		}
	}
	if captures.Load() != 1 {
		t.Fatalf("returning a completed order captured it again: %v", captures.Load())
	}
	got, err := p.VerifyPayment(t.Context(), payments.Proof{Reference: subscription, BuyerRef: buyer, ProductID: planID})
	if err != nil || got.ProductID != productID || got.PriceID != planID || got.ExpiresAt == nil || !got.ExpiresAt.Equal(next) {
		t.Fatalf("buyer-bound active subscription proof: %+v %v", got, err)
	}
	status.Store("APPROVED")
	_, err = p.VerifyPayment(t.Context(), payments.Proof{Reference: subscription, BuyerRef: buyer})
	if !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatalf("approved but unpaid subscription conferred access: %v", err)
	}
	status.Store("ACTIVE")
	normalized, err := p.CancelSubscription(t.Context(), subscription)
	if err != nil || !canceled.Load() || normalized.Status != payments.Canceled || normalized.WillRenew || normalized.CanceledAt == nil {
		t.Fatalf("PayPal immediate cancellation: %+v %v", normalized, err)
	}
}

func TestPayPalWebhookVerificationPrecedesAuthorityLookup(t *testing.T) {
	const fixtureWebhook = "go-paypal-webhook"
	var verdict atomic.Value
	verdict.Store("FAILURE")
	var verificationCalls atomic.Int64
	var lookupCalls atomic.Int64
	const raw = `{"id":"go-paypal-event","event_type":"PAYMENT.SALE.COMPLETED","create_time":"2025-01-02T03:04:05Z","resource":{"billing_agreement_id":"I-go-sub","plan_id":"P-untrusted"}}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/oauth2/token":
			fixtureOAuth(t, w, r, fixtureCredential, fixtureBearer)
		case "/v1/notifications/verify-webhook-signature":
			verificationCalls.Add(1)
			body := signatureRequest{}
			err := json.NewDecoder(r.Body).Decode(&body)
			if err != nil || body.WebhookID != fixtureWebhook || string(body.Event) != raw ||
				body.Algorithm != "SHA256withRSA" || body.Transmission != "go-paypal-transmission" ||
				r.Header.Get("Authorization") != "Bearer "+fixtureBearer {
				t.Errorf("PayPal webhook was not sent for original-event verification: %v", err)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"verification_status": verdict.Load()})
		case subscriptionsPath + "/I-go-sub":
			lookupCalls.Add(1)
			_, _ = io.WriteString(w, `{"id":"I-go-sub","status":"ACTIVE","plan_id":"P-go-plan","subscriber":{"payer_id":"go-payer"},"billing_info":{"next_billing_time":"2025-02-02T03:04:05Z"}}`)
		case plansPath + "/P-go-plan":
			lookupCalls.Add(1)
			_, _ = io.WriteString(w, `{"id":"P-go-plan","product_id":"PROD-go-product"}`)
		default:
			t.Errorf("unexpected PayPal webhook path: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	p := New(Config{ClientID: fixtureClient, ClientSecret: fixtureCredential, BaseURL: server.URL, WebhookID: fixtureWebhook})
	headers := http.Header{}
	for key, value := range map[string]string{
		"PayPal-Auth-Algo": "SHA256withRSA", "PayPal-Cert-Url": "https://api.sandbox.paypal.com/v1/notifications/certs/go-fixture",
		"PayPal-Transmission-Id": "go-paypal-transmission", "PayPal-Transmission-Sig": "go-paypal-signature",
		"PayPal-Transmission-Time": "2025-01-02T03:04:06Z",
	} {
		headers.Set(key, value)
	}
	now := time.Date(2025, 1, 2, 3, 5, 0, 0, time.UTC)
	_, err := p.VerifyNotification(t.Context(), headers, []byte(raw), now)
	if !errors.Is(err, payments.ErrInvalidSignature) || lookupCalls.Load() != 0 {
		t.Fatalf("unverified PayPal data triggered a subscription lookup: %v", err)
	}
	invalid := headers.Clone()
	invalid.Add("PayPal-Transmission-Sig", "go-duplicate")
	_, err = p.VerifyNotification(t.Context(), invalid, []byte(raw), now)
	if !errors.Is(err, payments.ErrInvalidSignature) || verificationCalls.Load() != 1 {
		t.Fatalf("ambiguous signature was forwarded: %v", err)
	}
	verdict.Store("SUCCESS")
	result, err := p.VerifyNotification(t.Context(), headers, []byte(raw), now)
	if err != nil || result.ID != "go-paypal-event" || result.TransactionID != "I-go-sub" || result.ProductID != "PROD-go-product" ||
		result.PriceID != "P-go-plan" || result.Status != payments.Active || !result.AutoRenews || lookupCalls.Load() != 2 {
		t.Fatalf("verified sale did not derive data from authoritative subscription: %+v %v", result, err)
	}
}
