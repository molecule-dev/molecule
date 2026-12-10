package stripe

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/payments"
)

func TestStripeRedactsCredentialsWhenFormatted(t *testing.T) {
	configuration := Config{APIKey: "go-private-api-fixture", WebhookSecret: "go-private-webhook-fixture"}
	provider, err := New(configuration)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range []any{configuration, provider} {
		formatted := fmt.Sprintf("%v %+v %#v", value, value, value)
		serialized, err := json.Marshal(value)
		if err != nil {
			t.Fatal("Stripe configuration did not safely serialize")
		}
		formatted += string(serialized)
		if strings.Contains(formatted, "go-private-") {
			t.Fatal("formatting a Stripe configuration or provider exposed credential material")
		}
	}
}

func TestStripeProtocol(t *testing.T) {
	const serviceKey = "go-fixture-payment-key"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+serviceKey {
			t.Error("Stripe request did not use configured API authentication")
		}
		if err := r.ParseForm(); err != nil {
			t.Error("invalid Stripe form")
			w.WriteHeader(400)
			return
		}
		var payload string
		switch r.URL.Path {
		case "/v1/checkout/sessions":
			if r.Form.Get("line_items[0][price]") != "price_go_test" || r.Form.Get("line_items[0][quantity]") != "3" ||
				r.Form.Get("subscription_data[metadata][go-run]") != "go-test" || r.Form.Get("metadata[go-run]") != "go-test" ||
				r.Header.Get("Idempotency-Key") != "go-checkout" {
				t.Error("Stripe checkout lost seat quantity, retry key, or scoped metadata")
			}
			payload = `{"id":"cs_go_test","url":"https://checkout.stripe.test/go-session"}`
		case "/v1/customers":
			if r.Form.Get("metadata[go-run]") != "go-test" || r.Header.Get("Idempotency-Key") != "go-setup:customer" {
				t.Error("Stripe setup did not send separately idempotent customer metadata")
			}
			payload = `{"id":"cus_go_test","livemode":false}`
		case "/v1/setup_intents":
			if r.Form.Get("customer") != "cus_go_test" || r.Form.Get("usage") != "off_session" ||
				r.Form.Get("metadata[go-run]") != "go-test" || r.Header.Get("Idempotency-Key") != "go-setup" {
				t.Error("Stripe SetupIntent form was incomplete")
			}
			payload = `{"id":"seti_go_test","client_secret":"go-setup-fixture-secret","livemode":false}`
		case "/v1/billing_portal/sessions":
			if r.Form.Get("return_url") != "https://molecule.example.test/go-return" {
				t.Error("Stripe billing portal return URL was not sent")
			}
			payload = `{"id":"bps_go_test","url":"https://billing.stripe.test/go-portal"}`
		case "/v1/subscriptions/sub_go_test":
			status := "trialing"
			if r.Method == http.MethodDelete {
				status = "canceled"
			}
			payload = `{"id":"sub_go_test","status":"` + status + `","items":{"data":[{"current_period_start":1750000000,"current_period_end":1750000500,"price":{"product":{"id":"prod_go_test"}}}]}}`
		default:
			t.Error("unexpected Stripe protocol request")
			w.WriteHeader(404)
		}
		_, _ = io.WriteString(w, payload)
	}))
	defer server.Close()
	p, err := New(Config{APIKey: serviceKey, BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	values := map[string]string{"go-run": "go-test"}
	checkout, err := p.CreateCheckout(t.Context(), payments.Checkout{
		PriceID: "price_go_test", Quantity: 3, IdempotencyKey: "go-checkout", Metadata: values,
		SuccessURL: "https://molecule.example.test/go-success", CancelURL: "https://molecule.example.test/go-cancel",
	})
	if err != nil || checkout.ID != "cs_go_test" || checkout.URL == "" {
		t.Fatal("checkout result was not normalized")
	}
	setup, err := p.CreateSetup(t.Context(), payments.SetupInput{IdempotencyKey: "go-setup", Metadata: values})
	if err != nil || setup.ID != "seti_go_test" || setup.CustomerID != "cus_go_test" || setup.LiveMode {
		t.Fatal("card setup result did not carry its intended customer")
	}
	if portal, err := p.Portal(t.Context(), "cus_go_test", "https://molecule.example.test/go-return"); err != nil || portal.ID != "bps_go_test" {
		t.Fatal("portal session was unavailable")
	}
	sub, err := p.Subscription(t.Context(), "sub_go_test")
	if err != nil || sub.Status != payments.Trialing || !sub.Active || sub.ProductID != "prod_go_test" ||
		sub.CurrentPeriodEnd == nil || *sub.CurrentPeriodEnd != 1750000500000 {
		t.Fatal("subscription date, plan or status normalization failed")
	}
	if canceled, err := p.CancelSubscription(t.Context(), "sub_go_test"); err != nil || canceled.Active || canceled.Status != payments.Canceled {
		t.Fatal("subscription cancellation did not reflect the provider state")
	}
}

func TestStripeWebhookContract(t *testing.T) {
	const secret = "go-webhook-fixture-key"
	now := time.Unix(1750000000, 0).UTC()
	p, err := New(Config{WebhookSecret: secret})
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"id":"evt_go_fixture","created":1750000000,"type":"customer.subscription.updated","data":{"object":{"id":"sub_go_fixture","metadata":{"go-run":"go-fixture"}}}}`)
	stamp := strconv.FormatInt(now.Unix(), 10)
	signature := signFixture(body, secret, stamp)
	event, err := p.VerifyWebhook(body, signature, now)
	if err != nil || event.ID != "evt_go_fixture" || event.Type != "customer.subscription.updated" || !event.Created.Equal(now) {
		t.Fatal("valid signed Stripe event did not verify")
	}
	if _, err = p.VerifyWebhook(append([]byte(" "), body...), signature, now); !errors.Is(err, payments.ErrInvalidSignature) {
		t.Fatal("changed webhook bytes retained signature validity")
	}
	if _, err = p.VerifyWebhook(body, signature, now.Add(6*time.Minute)); !errors.Is(err, payments.ErrInvalidSignature) {
		t.Fatal("expired webhook signature was accepted")
	}
}

func TestStripeSandboxLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_STRIPE") != "1" {
		t.Skip("set MOLECULE_TEST_STRIPE=1 to create one isolated Stripe sandbox customer")
	}
	key := os.Getenv("STRIPE_SECRET_KEY")
	if !strings.HasPrefix(key, "sk_test_") && !strings.HasPrefix(key, "rk_test_") {
		t.Skip("the configured Stripe key could not be verified as test-mode")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	p, err := New(Config{APIKey: key, WebhookSecret: os.Getenv("STRIPE_WEBHOOK_SECRET")})
	if err != nil {
		t.Fatal("could not initialize Stripe sandbox")
	}
	label := "go-stripe-" + strings.ToLower(rand.Text())
	values := map[string]string{"go-run": label}
	form := url.Values{"description": {label}}
	metadata(form, "metadata", values)
	customer, err := p.send(ctx, http.MethodPost, "/v1/customers", label+"-customer", form)
	if err != nil {
		t.Fatalf("Stripe sandbox customer creation failed (%s)", classified(err))
	}
	if customer.LiveMode || !id(customer.ID, "cus_") {
		t.Fatal("Stripe did not confirm an isolated sandbox customer")
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if _, err = p.send(cleanup, http.MethodDelete, "/v1/customers/"+customer.ID, "", nil); err != nil {
			t.Error("isolated sandbox customer cleanup failed")
		}
	}()
	setup, err := p.CreateSetup(ctx, payments.SetupInput{CustomerID: customer.ID, Metadata: values, IdempotencyKey: label + "-setup"})
	if err != nil {
		t.Fatalf("Stripe sandbox SetupIntent failed (%s)", classified(err))
	}
	if setup.LiveMode || setup.CustomerID != customer.ID {
		t.Fatal("Stripe did not return the intended sandbox SetupIntent")
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if _, err = p.send(cleanup, http.MethodPost, "/v1/setup_intents/"+setup.ID+"/cancel", label+"-cancel", url.Values{}); err != nil {
			t.Error("isolated sandbox SetupIntent cleanup failed")
		}
	}()
	if p.webhook != "" {
		now := time.Now()
		body := []byte(`{"id":"evt_go-fixture","type":"setup_intent.created","data":{"object":{"metadata":{"go-run":"go-fixture"}}}}`)
		signature := signFixture(body, p.webhook, strconv.FormatInt(now.Unix(), 10))
		if _, err = p.VerifyWebhook(body, signature, now); err != nil {
			t.Fatal("configured webhook binding could not verify an isolated signed fixture")
		}
	}
}

func TestStripeSavedCardSandbox(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_STRIPE") != "1" {
		t.Skip("set MOLECULE_TEST_STRIPE=1 to verify one isolated sandbox saved method")
	}
	key := os.Getenv("STRIPE_SECRET_KEY")
	if !strings.HasPrefix(key, "sk_test_") && !strings.HasPrefix(key, "rk_test_") {
		t.Skip("the Stripe key could not be verified as test-mode")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	provider, err := New(Config{APIKey: key})
	if err != nil {
		t.Fatal("could not initialize Stripe sandbox")
	}
	label := "go-card-" + strings.ToLower(rand.Text())
	fields := map[string]string{"go-run": label}
	customer, err := provider.CreateCustomer(ctx, payments.CustomerInput{Metadata: fields, IdempotencyKey: label + "-customer"})
	if err != nil {
		t.Fatalf("sandbox customer provisioning failed (%s)", classified(err))
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if _, err := provider.send(cleanup, http.MethodDelete, "/v1/customers/"+customer, "", nil); err != nil {
			t.Error("sandbox customer cleanup failed")
		}
	})
	setup, err := provider.CreateSetup(ctx, payments.SetupInput{CustomerID: customer, Metadata: fields, IdempotencyKey: label + "-setup"})
	if err != nil || setup.LiveMode || setup.CustomerID != customer {
		t.Fatalf("sandbox setup failed (%s)", classified(err))
	}
	var confirmed bool
	t.Cleanup(func() {
		if confirmed {
			return
		}
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if _, err := provider.send(cleanup, http.MethodPost, "/v1/setup_intents/"+setup.ID+"/cancel", label+"-cancel", url.Values{}); err != nil {
			t.Error("sandbox setup cleanup failed")
		}
	})
	form := url.Values{"type": {"card"}, "card[token]": {"tok_visa"}}
	metadata(form, "metadata", fields)
	method, err := provider.send(ctx, http.MethodPost, "/v1/payment_methods", label+"-method", form)
	if err != nil || method.LiveMode || !id(method.ID, "pm_") {
		t.Fatalf("sandbox test card provisioning failed (%s)", classified(err))
	}
	var detached bool
	t.Cleanup(func() {
		if !confirmed || detached {
			return
		}
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := provider.DetachCard(cleanup, method.ID); err != nil {
			t.Error("sandbox card cleanup failed")
		}
	})
	result, err := provider.send(ctx, http.MethodPost, "/v1/setup_intents/"+setup.ID+"/confirm", label+"-confirm",
		url.Values{"payment_method": {method.ID}, "return_url": {"https://example.com/go-stripe-fixture"}})
	confirmed = err == nil && result.Status == "succeeded"
	if !confirmed {
		t.Fatalf("sandbox card setup confirmation failed (%s)", classified(err))
	}
	card, err := provider.Card(ctx, method.ID)
	if err != nil || card.CustomerID != customer || card.Last4 != "4242" || card.Brand != "visa" || card.ExpMonth < 1 {
		t.Fatalf("sandbox card lookup did not return masked data and ownership (%s)", classified(err))
	}
	if os.Getenv("MOLECULE_TEST_STRIPE_OFFSESSION") == "1" {
		t.Run("OffSessionSettlement", func(t *testing.T) {
			input := OffSessionInput{CustomerID: customer, PaymentMethodID: method.ID, AmountCents: 123,
				Metadata: fields, IdempotencyKey: label + "-offsession"}
			charge, err := provider.ChargeOffSession(ctx, input)
			if charge.ID != nil && charge.Status == OffSessionSucceeded {
				t.Cleanup(func() {
					cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
					defer cancel()
					form := url.Values{"payment_intent": {*charge.ID}}
					metadata(form, "metadata", fields)
					refund, err := provider.send(cleanup, http.MethodPost, "/v1/refunds", label+"-refund", form)
					if err != nil || refund.LiveMode || !id(refund.ID, "re_") {
						t.Error("sandbox charge cleanup refund was not acknowledged")
					}
				})
			}
			if err != nil || charge.ID == nil || charge.Status != OffSessionSucceeded || charge.AmountCents != input.AmountCents {
				t.Fatalf("sandbox saved card did not settle the requested test amount (%s)", classified(err))
			}
			retry, err := provider.ChargeOffSession(ctx, input)
			if err != nil || retry.ID == nil || *retry.ID != *charge.ID || retry.AmountCents != charge.AmountCents || retry.Status != OffSessionSucceeded {
				t.Fatal("the retry created another sandbox payment intent")
			}
		})
	}
	if err := provider.DetachCard(ctx, method.ID); err != nil {
		t.Fatalf("sandbox detach failed (%s)", classified(err))
	}
	detached = true
	card, err = provider.Card(ctx, method.ID)
	if !errors.Is(err, payments.ErrMethodMissing) && (err != nil || card.CustomerID != "") {
		t.Fatal("the fixture card remained attached after detach")
	}
}

func signFixture(body []byte, secret, stamp string) string {
	hash := hmac.New(sha256.New, []byte(secret))
	hash.Write([]byte(stamp + "."))
	hash.Write(body)
	return "t=" + stamp + ",v1=" + hex.EncodeToString(hash.Sum(nil))
}

func classified(err error) string {
	var failure *httpclient.Error
	if errors.As(err, &failure) {
		return failure.Error()
	}
	return "transport/configuration failure"
}
