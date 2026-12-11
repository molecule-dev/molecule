package stripe

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/payments"
)

func TestStripeChargeSettlementAndOverageProtocol(t *testing.T) {
	var charges, overages atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var response string
		switch r.URL.Path {
		case "/v1/customers/cus_go_owner":
			response = `{"id":"cus_go_owner","invoice_settings":{"default_payment_method":{"id":"pm_go_default"}}}`
		case "/v1/customers/cus_go_empty":
			response = `{"id":"cus_go_empty","invoice_settings":{}}`
		case "/v1/payment_methods":
			if r.URL.Query().Get("customer") != "cus_go_empty" || r.URL.Query().Get("type") != "card" || r.URL.Query().Get("limit") != "1" {
				t.Error("off-session fallback did not scope the card query to its customer")
			}
			response = `{"data":[]}`
		case "/v1/payment_methods/pm_go_default":
			response = `{"id":"pm_go_default","customer":"cus_go_owner","card":{"last4":"4242"}}`
		case "/v1/payment_methods/pm_go_other":
			response = `{"id":"pm_go_other","customer":"cus_go_other","card":{"last4":"4242"}}`
		case "/v1/subscriptions/sub_go_owned":
			response = `{"id":"sub_go_owned","customer":"cus_go_owner"}`
		case "/v1/subscriptions/sub_go_foreign":
			response = `{"id":"sub_go_foreign","customer":"cus_go_foreign"}`
		case "/v1/invoiceitems":
			overages.Add(1)
			_ = r.ParseForm()
			if r.Method != http.MethodPost || r.Header.Get("Idempotency-Key") != "go-overage-key" || r.Form.Get("customer") != "cus_go_owner" ||
				r.Form.Get("subscription") != "sub_go_owned" || r.Form.Get("amount") != "630" || r.Form.Get("currency") != "usd" ||
				r.Form.Get("metadata[overagePriceId]") != "price_go_usage" || r.Form.Get("metadata[go-run]") != "go-overage" {
				t.Error("Stripe invoice item was missing amount, subscription ownership or retry metadata")
			}
			response = `{"id":"ii_go_overage","customer":"cus_go_owner","amount":630}`
		case "/v1/payment_intents":
			charges.Add(1)
			_ = r.ParseForm()
			if r.Method != http.MethodPost || r.Form.Get("customer") != "cus_go_owner" || r.Form.Get("amount") != "240" ||
				r.Form.Get("payment_method") != "pm_go_default" || r.Form.Get("currency") != "usd" || r.Form.Get("off_session") != "true" ||
				r.Form.Get("confirm") != "true" || r.Form.Get("automatic_payment_methods[enabled]") != "true" || r.Form.Get("automatic_payment_methods[allow_redirects]") != "never" {
				t.Error("off-session charge did not preserve its customer, card or confirmation policy")
			}
			switch r.Header.Get("Idempotency-Key") {
			case "go-settled":
				response = `{"id":"pi_go_charge","status":"succeeded","customer":"cus_go_owner","currency":"usd","amount_received":240}`
			case "go-short":
				response = `{"id":"pi_go_charge","status":"succeeded","customer":"cus_go_owner","currency":"usd","amount_received":239}`
			case "go-requires-action":
				w.WriteHeader(http.StatusPaymentRequired)
				response = `{"error":{"type":"card_error","decline_code":"authentication_required","message":"go-provider diagnostic","payment_intent":{"id":"pi_go_action","status":"requires_action","customer":"cus_go_owner"}}}`
			case "go-declined":
				response = `{"id":"pi_go_charge","status":"requires_payment_method","customer":"cus_go_owner","currency":"usd","amount_received":240,"last_payment_error":{"decline_code":"do_not_honor"}}`
			default:
				t.Error("payment intent was posted with an unknown retry key")
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
		_, _ = fmt.Fprint(w, response)
	}))
	defer server.Close()
	p, err := New(Config{APIKey: "go-billing-fixture", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	overage := UsageOverageInput{CustomerID: "cus_go_owner", PriceID: "price_go_usage", SubscriptionID: "sub_go_owned", AmountCents: 630,
		IdempotencyKey: "go-overage-key", Metadata: map[string]string{"go-run": "go-overage"}}
	if result, err := p.ReportUsageOverage(ctx, overage); err != nil || result.ID != "ii_go_overage" || result.AmountCents != 630 || len(overage.Metadata) != 1 {
		t.Fatal("overage was not acknowledged exactly once with stable app metadata")
	}
	overage.SubscriptionID = "sub_go_foreign"
	if _, err := p.ReportUsageOverage(ctx, overage); !errors.Is(err, payments.ErrInvalidProof) || overages.Load() != 1 {
		t.Fatal("an invoice item could be attached to an unrelated subscription")
	}
	for _, item := range []struct {
		key, method, customer, decline string
		status                         OffSessionStatus
		amount                         int64
		err                            error
	}{
		{"go-settled", "", "cus_go_owner", "", OffSessionSucceeded, 240, nil},
		{"go-short", "pm_go_default", "cus_go_owner", "", "", 0, payments.ErrInvalidProof},
		{"go-requires-action", "pm_go_default", "cus_go_owner", "authentication_required", OffSessionRequiresAction, 0, nil},
		{"go-declined", "pm_go_default", "cus_go_owner", "do_not_honor", OffSessionFailed, 0, nil},
		{"go-empty", "", "cus_go_empty", "", OffSessionFailed, 0, nil},
		{"go-foreign", "pm_go_other", "cus_go_owner", "", "", 0, payments.ErrInvalidProof},
	} {
		result, err := p.ChargeOffSession(ctx, OffSessionInput{CustomerID: item.customer, PaymentMethodID: item.method, AmountCents: 240, IdempotencyKey: item.key})
		if !errors.Is(err, item.err) || result.Status != item.status || result.AmountCents != item.amount || result.DeclineCode != item.decline ||
			strings.Contains(result.FailureMessage, "go-provider diagnostic") {
			t.Errorf("off-session charge returned an incorrect or unsafe outcome for %s", item.key)
		}
	}
	if charges.Load() != 4 {
		t.Fatal("an account without an owned card could create a payment intent")
	}
}
