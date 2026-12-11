package stripe

import (
	"context"
	"crypto/rand"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

func TestStripeSandboxPlanChangeAndCancellation(t *testing.T) {
	key := os.Getenv("STRIPE_SECRET_KEY")
	if os.Getenv("MOLECULE_TEST_STRIPE_SUBSCRIPTIONS") != "1" || !strings.HasPrefix(key, "sk_test_") && !strings.HasPrefix(key, "rk_test_") {
		t.Skip("requires an opted-in Stripe test-mode subscription fixture")
	}
	p, err := New(Config{APIKey: key})
	if err != nil {
		t.Fatal("could not configure Stripe sandbox")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 65*time.Second)
	defer cancel()
	label := "go-billing-" + strings.ToLower(rand.Text())
	fields := map[string]string{"go-run": label}
	create := func(endpoint, suffix, prefix string, form url.Values) object {
		t.Helper()
		metadata(form, "metadata", fields)
		value, err := p.send(ctx, http.MethodPost, endpoint, label+"-"+suffix, form)
		if err != nil || value.LiveMode || !id(value.ID, prefix) {
			t.Fatalf("isolated sandbox %s provisioning failed (%s)", suffix, classified(err))
		}
		return value
	}
	cleanup := func(method, endpoint, suffix string, form url.Values) {
		t.Helper()
		t.Cleanup(func() {
			call, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			if _, err := p.send(call, method, endpoint, "", form); err != nil {
				t.Errorf("isolated sandbox %s cleanup failed (%s)", suffix, classified(err))
			}
		})
	}
	archive := url.Values{"active": {"false"}}
	product := create("/v1/products", "product", "prod_", url.Values{"name": {label}})
	cleanup(http.MethodPost, "/v1/products/"+product.ID, "product", archive)
	makePrice := func(amount, suffix string) object {
		value := create("/v1/prices", suffix, "price_", url.Values{
			"currency": {"usd"}, "product": {product.ID}, "unit_amount": {amount}, "recurring[interval]": {"month"},
		})
		cleanup(http.MethodPost, "/v1/prices/"+value.ID, suffix, archive)
		return value
	}
	original, upgraded := makePrice("100", "original-price"), makePrice("200", "upgraded-price")
	buyer := create("/v1/customers", "buyer", "cus_", url.Values{"description": {label}})
	cleanup(http.MethodDelete, "/v1/customers/"+buyer.ID, "buyer", nil)
	trial := create("/v1/subscriptions", "trial", "sub_", url.Values{"customer": {buyer.ID}, "items[0][price]": {original.ID},
		"trial_period_days": {"1"}, "trial_settings[end_behavior][missing_payment_method]": {"cancel"}})
	cleanup(http.MethodDelete, "/v1/subscriptions/"+trial.ID, "trial", nil)
	if trial.Status != "trialing" || trial.Customer != buyer.ID {
		t.Fatal("Stripe did not confirm the no-card sandbox trial")
	}
	change := payments.SubscriptionChange{SubscriptionID: trial.ID, CustomerID: buyer.ID, PriceID: upgraded.ID, Quantity: 1,
		IdempotencyKey: label + "-change"}
	foreign := change
	foreign.CustomerID = "cus_go_other_fixture"
	if _, err := p.ChangeSubscription(ctx, foreign); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatal("sandbox change was not restricted to the verified Stripe customer")
	}
	updated, err := p.ChangeSubscription(ctx, change)
	if err != nil || updated.ID != trial.ID || updated.Status != payments.Trialing || !updated.Active || updated.CurrentPeriodEnd == nil {
		t.Fatalf("sandbox subscription price change did not complete (%s)", classified(err))
	}
	state, err := p.ownedSubscription(ctx, trial.ID, buyer.ID)
	if err != nil || state.LiveMode || len(state.Items.Data) != 1 || state.Items.Data[0].Price.ID != upgraded.ID {
		t.Fatal("Stripe did not retain the selected sandbox price")
	}
	for range 2 {
		scheduled, err := p.ScheduleCancellation(ctx, trial.ID, buyer.ID)
		if err != nil || scheduled.ID != trial.ID || !scheduled.Active || scheduled.WillRenew {
			t.Fatalf("sandbox period-end cancellation was not durable and idempotent (%s)", classified(err))
		}
	}
}
