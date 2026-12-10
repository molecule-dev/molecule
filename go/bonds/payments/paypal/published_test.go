package paypal

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/payments"
)

func TestPayPalPublishedSubscriptionQuantityAndDetails(t *testing.T) {
	const id = "I-go-quantity"
	const plan = "P-go-quantity"
	const buyer = "go-buyer-quantity"
	const retry = "go-subscription-retry"
	const success = "https://app.example.test/go-approved"
	const cancel = "https://app.example.test/go-canceled"
	const approval = "https://www.sandbox.paypal.com/go-approve"
	const details = `{"id":"I-go-quantity","status":"ACTIVE","plan_id":"P-go-quantity","custom_id":"go-buyer-quantity","subscriber":{"payer_id":"go-fixture-payer","email_address":"go-buyer@example.test","name":{"given_name":"Go","surname":"Fixture"}},"billing_info":{"next_billing_time":"2040-02-01T00:00:00Z","last_payment":{"amount":{"value":"15.00","currency_code":"USD"},"time":"2040-01-01T00:00:00Z"}}}`
	wireOrder := map[string]any{
		"plan_id": plan, "custom_id": buyer, "quantity": "3",
		"application_context": map[string]any{"return_url": success, "cancel_url": cancel, "user_action": "SUBSCRIBE_NOW"},
	}
	var creates atomic.Int32
	var mu sync.Mutex
	var retryKeys []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/oauth2/token" {
			fixtureOAuth(t, w, r, fixtureCredential, fixtureBearer)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+fixtureBearer {
			t.Error("unexpected PayPal fixture authorization")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST " + subscriptionsPath:
			creates.Add(1)
			var payload map[string]any
			key := r.Header.Get("PayPal-Request-Id")
			if json.NewDecoder(r.Body).Decode(&payload) != nil || !reflect.DeepEqual(payload, wireOrder) || key == "" || len(key) > 38 {
				t.Error("PayPal checkout changed the buyer, quantity, approval URLs, or retry key")
			}
			mu.Lock()
			retryKeys = append(retryKeys, key)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(Subscription{ID: id, Links: []Link{{Rel: "approve", Href: approval}}})
		case "GET " + subscriptionsPath + "/" + id:
			_, _ = io.WriteString(w, details)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider := New(Config{ClientID: fixtureClient, ClientSecret: fixtureCredential, BaseURL: server.URL})
	checkout := payments.Checkout{PriceID: plan, Quantity: 3, ReferenceID: buyer,
		SuccessURL: success, CancelURL: cancel, IdempotencyKey: retry}
	created, err := provider.CreateCheckout(t.Context(), checkout)
	if err != nil || created.ID != id || created.URL != approval || creates.Load() != 1 {
		t.Fatal("PayPal did not start the intended approval")
	}
	checkout.ReferenceID = ""
	if _, err := provider.CreateCheckout(t.Context(), checkout); !errors.Is(err, ErrInput) || creates.Load() != 1 {
		t.Fatal("an application checkout without an authenticated account reached PayPal")
	}
	got, err := provider.GetSubscription(t.Context(), id)
	if err != nil {
		t.Fatal("could not read the native PayPal subscription fixture")
	}
	actual, err := json.Marshal(got)
	if err != nil || !sameObject(actual, []byte(details)) {
		t.Fatal("PayPal did not retain the published subscription fields")
	}
	t.Run("published", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_PAYPAL_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the pinned published PayPal fixture")
		}
		if !filepath.IsAbs(fixture) {
			t.Fatal("configure an absolute PayPal fixture path")
		}
		const script = `
import {createSubscription,getSubscription} from '@molecule/api-payments-paypal';
const [planId,customId,idempotencyKey,returnUrl,cancelUrl,id]=process.argv.slice(1);
const checkout=await createSubscription({planId,customId,quantity:3,idempotencyKey,returnUrl,cancelUrl});
const subscription=await getSubscription(id);
process.stdout.write(JSON.stringify({checkout,subscription}));
`
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", script, plan, buyer, retry, success, cancel, id)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "PAYPAL_BASE_URL=" + server.URL,
			"PAYPAL_CLIENT_ID=" + fixtureClient, "PAYPAL_CLIENT_SECRET=" + fixtureCredential}
		payload, err := command.Output()
		var published struct {
			Checkout     payments.HostedSession
			Subscription json.RawMessage
		}
		if err != nil || json.NewDecoder(bytes.NewReader(payload)).Decode(&published) != nil ||
			published.Checkout != created || !sameObject(published.Subscription, actual) || creates.Load() != 2 {
			t.Fatal("Go and the published PayPal provider disagreed on subscription checkout")
		}
	})
	input := SubscriptionInput{PlanID: plan, BuyerRef: buyer, Quantity: 3,
		SuccessURL: success, CancelURL: cancel, IdempotencyKey: "go-" + strings.Repeat("a", 60)}
	for range 2 {
		if _, err := provider.CreateSubscription(t.Context(), input); err != nil {
			t.Fatal("PayPal could not retry checkout with a long application key")
		}
	}
	mu.Lock()
	if retryKeys[0] != retry || retryKeys[len(retryKeys)-1] != retryKeys[len(retryKeys)-2] || retryKeys[len(retryKeys)-1] == retry {
		t.Error("PayPal did not preserve short keys and consistently shorten long retry keys")
	}
	mu.Unlock()
}

func sameObject(first, second []byte) bool {
	var left, right map[string]any
	return json.Unmarshal(first, &left) == nil && json.Unmarshal(second, &right) == nil && reflect.DeepEqual(left, right)
}
