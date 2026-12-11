package google

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/core/payments"
)

func TestGooglePlayKeepsTheRequestedSubscriptionLine(t *testing.T) {
	const response = `{
  "subscriptionState":"SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
  "startTime":"2035-01-02T03:04:05Z",
  "canceledStateContext":{"userInitiatedCancellation":{"cancelTime":"2035-03-04T01:02:03Z"}},
  "lineItems":[
    {"productId":"go-backup","latestSuccessfulOrderId":"go-backup-order","expiryTime":"2035-02-03T00:00:00Z"},
    {"productId":"go-monthly","latestSuccessfulOrderId":"go-monthly-order","expiryTime":"2035-04-02T03:04:05.125Z","autoRenewingPlan":{"autoRenewEnabled":true}},
    {"productId":"go-monthly","latestSuccessfulOrderId":"go-newer-order","expiryTime":"2035-05-02T03:04:05Z"}
  ]
}`
	var purchase SubscriptionPurchase
	if err := json.Unmarshal([]byte(response), &purchase); err != nil {
		t.Fatal("invalid Google Play fixture")
	}
	monthly := NormalizeSubscription(purchase, "go-monthly")
	if monthly.ID != "go-monthly-order" || !monthly.Active || monthly.Status != payments.Active || !monthly.WillRenew ||
		monthly.CurrentPeriodEnd == nil || *monthly.CurrentPeriodEnd != 2059095845125 {
		t.Fatal("normalization used subscription data belonging to a different line item")
	}
	missing := NormalizeSubscription(purchase, "go-missing")
	if missing.ID != "" || missing.CurrentPeriodEnd != nil || missing.WillRenew || !missing.Active || missing.CanceledAt == nil {
		t.Fatal("a missing product borrowed another item's order, dates, or renewal state")
	}
	purchase.State = "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED"
	ended := NormalizeSubscription(purchase, "go-monthly")
	if ended.Status != payments.Unknown || ended.Active || IsSubscriptionActive(nil) {
		t.Fatal("unexpected Google Play subscription activity or status")
	}
	legacy := SubscriptionPurchase{LatestOrderID: "go-legacy-order", LineItems: []LineItem{
		{ProductID: "go-base", ExpiryTime: "2035-04-02T03:04:05Z"},
		{ProductID: "go-add-on", ExpiryTime: "2035-04-02T03:04:05Z"},
	}}
	if _, expiry := legacy.line("go-add-on"); expiry != nil {
		t.Fatal("one legacy order was attributed to multiple products")
	}
	t.Run("published", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_GOOGLE_PAYMENTS_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the pinned published Google Play payments fixture")
		}
		if !filepath.IsAbs(fixture) {
			t.Fatal("configure an absolute Google Play payments fixture path")
		}
		const script = `
import {readFileSync} from 'node:fs';
import {isSubscriptionActive,normalizeSubscription} from '@molecule/api-payments-google';
const purchase=JSON.parse(readFileSync(0,'utf8'));
const states=[
  normalizeSubscription(purchase,'go-monthly'),
  normalizeSubscription(purchase,'go-missing'),
  normalizeSubscription({...purchase,subscriptionState:'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED'},'go-monthly'),
];
process.stdout.write(JSON.stringify({states,emptyActive:isSubscriptionActive(null)}));
`
		cmd := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", script)
		cmd.Dir = fixture
		cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
		cmd.Stdin = bytes.NewBufferString(response)
		output, err := cmd.Output()
		var published struct {
			States      []payments.Subscription
			EmptyActive bool `json:"emptyActive"`
		}
		if err != nil || json.Unmarshal(output, &published) != nil || published.EmptyActive ||
			!reflect.DeepEqual(published.States, []payments.Subscription{monthly, missing, ended}) {
			t.Fatal("Google Play normalization differed from the published provider")
		}
	})
}
