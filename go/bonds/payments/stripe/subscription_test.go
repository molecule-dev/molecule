package stripe

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestStripeCheckoutAndSubscriptionManagement(t *testing.T) {
	var writes atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/checkout/sessions/cs_go_session":
			_, _ = fmt.Fprint(w, `{"id":"cs_go_session","url":null,"subscription":{"id":"sub_go_account"}}`)
		case "/v1/subscriptions/sub_go_account":
			if r.Method == http.MethodGet {
				_, _ = fmt.Fprint(w, `{"id":"sub_go_account","customer":"cus_go_customer","status":"active","items":{"data":[{"id":"si_go_base"},{"id":"si_go_extra"}]}}`)
				return
			}
			writes.Add(1)
			_ = r.ParseForm()
			if r.Method != http.MethodPost || r.Header.Get("Idempotency-Key") != "go-subscription-update" ||
				r.Form.Get("cancel_at_period_end") != "false" || r.Form.Get("proration_behavior") != "always_invoice" ||
				r.Form.Get("payment_behavior") != "error_if_incomplete" || r.Form.Get("items[0][id]") != "si_go_base" ||
				r.Form.Get("items[0][price]") != "price_go_new" || r.Form.Get("items[0][quantity]") != "4" ||
				r.Form.Get("items[1][id]") != "si_go_extra" || r.Form.Has("items[1][quantity]") {
				t.Error("Stripe subscription update changed line-item counts or billing behavior")
			}
			_, _ = fmt.Fprint(w, `{"id":"sub_go_account","customer":"cus_go_customer","status":"active","current_period_end":1797000000,"items":{"data":[{"id":"si_go_base","price":{"product":"prod_go_plan"}}]}}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := New(Config{APIKey: "go-subscription-fixture", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if checkout, err := provider.GetCheckoutSession(ctx, "cs_go_session"); err != nil || checkout.ID != "cs_go_session" || checkout.URL != nil || checkout.SubscriptionID != "sub_go_account" {
		t.Fatal("checkout lookup lost its nullable URL or expanded subscription")
	}
	update := SubscriptionUpdate{SubscriptionID: "sub_go_account", CustomerID: "cus_go_customer"}
	if result, err := provider.UpdateSubscription(ctx, update); err != nil || !result.Active || writes.Load() != 0 {
		t.Fatal("an empty subscription update mutated the Stripe subscription")
	}
	paused, four := false, 4
	update.CancelAtPeriodEnd, update.ProrationBehavior, update.PaymentBehavior = &paused, "always_invoice", "error_if_incomplete"
	update.IdempotencyKey = "go-subscription-update"
	update.Items = []SubscriptionItemUpdate{{ID: "si_go_base", PriceID: "price_go_new", Quantity: &four}, {ID: "si_go_extra", PriceID: "price_go_extra"}}
	if result, err := provider.UpdateSubscription(ctx, update); err != nil || result.ProductID != "prod_go_plan" || !result.WillRenew {
		t.Fatal("subscription update did not return the normalized result")
	}
	update.Items[0].ID = "si_go_foreign"
	if _, err := provider.UpdateSubscription(ctx, update); !errors.Is(err, payments.ErrInvalidProof) || writes.Load() != 1 {
		t.Fatal("subscription update could change a line from another account")
	}
	if NormalizeSubscriptionStatus("unpaid") != payments.PastDue || NormalizeSubscriptionStatus("go-unknown") != payments.Unknown {
		t.Fatal("Stripe subscription status did not normalize using the shared contract")
	}
	declarations := SecretDefinitions()
	if len(declarations) != 3 || declarations[0].Key != "STRIPE_SECRET_KEY" || declarations[1].Key != "STRIPE_WEBHOOK_SECRET" ||
		declarations[2].Key != "STRIPE_CONNECT_WEBHOOK_SECRET" || declarations[2].Required == nil || *declarations[2].Required ||
		secrets.New(nil).Register(declarations...) != nil {
		t.Fatal("Stripe configuration requirements could not be registered")
	}
}
