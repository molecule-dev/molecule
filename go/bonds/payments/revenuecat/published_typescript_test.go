package revenuecat_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/payments/revenuecat"
	"github.com/molecule-dev/molecule/go/core/payments"
)

func TestPublishedRevenueCatSubscriberContract(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_REVENUECAT_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned published TypeScript RevenueCat provider")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	const user = "go-revenuecat/member 42"
	const fixtureKey = "go-revenuecat-fixture"
	const fixtureAuth = "Bearer go-revenuecat-webhook"
	const fixtureSigning = "go-revenuecat-signature"
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	date := func(offset time.Duration) string { return now.Add(offset).Format(time.RFC3339) }
	purchased, expires, management := date(-2*time.Hour), date(2*time.Hour), "https://billing.example.test/go-revenuecat"
	active := revenuecat.Subscription{PurchasedAt: purchased, ExpiresAt: expires, Transaction: json.RawMessage(`5400123`),
		OriginalPurchaseAt: &purchased, OwnershipType: "PURCHASED", Store: "app_store"}
	trial, paused, refunded, intro, unsubscribed := active, active, active, active, active
	trial.PeriodType = "TrIaL"
	paused.ResumeAt = date(3 * time.Hour)
	refunded.RefundedAt = date(-time.Minute)
	intro.PeriodType = "intro"
	unsubscribed.UnsubscribeAt = date(-time.Hour)
	grace := revenuecat.Subscription{ExpiresAt: date(-time.Hour), GraceUntil: date(4 * time.Hour), BillingIssue: date(-time.Hour)}
	subscriber := revenuecat.Subscriber{OriginalUserID: user, FirstSeen: purchased, ManagementURL: &management, OriginalPurchaseAt: &purchased,
		Entitlements: map[string]revenuecat.Entitlement{
			"go-paid": {ProductID: "go-active", PurchasedAt: purchased, ExpiresAt: &expires}, "go-one-off": {ProductID: "go-absent", PurchasedAt: purchased},
		},
		NonSubscriptions: map[string][]revenuecat.NonSubscription{
			"go-absent": {{ID: "go-one-time-transaction", PurchasedAt: purchased, IsSandbox: true, Store: "play_store"}},
		},
		Subscriptions: map[string]revenuecat.Subscription{
			"go-active": active, "go-trial": trial, "go-paused": paused, "go-refunded": refunded,
			"go-intro": intro, "go-unsubscribed": unsubscribed, "go-grace": grace,
			"go-expired": {ExpiresAt: date(0)}, "go-no-expiry": {},
		},
	}
	requestTime := now.UnixMilli()
	envelope := revenuecat.SubscriberResponse{Subscriber: &subscriber, RequestDate: date(0), RequestMillis: &requestTime}
	var requests atomic.Int32
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.Header.Get("Authorization") != "Bearer "+fixtureKey || r.Header.Get("Accept") != "application/json" {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		switch r.URL.EscapedPath() {
		case "/v1/subscribers/go-revenuecat%2Fmember%2042":
			requests.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(envelope)
		case "/v1/subscribers/go-new-customer":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"subscriber":{"original_app_user_id":"go-new-customer"}}`))
		case "/v1/subscribers/go-absent":
			w.WriteHeader(http.StatusNotFound)
		case "/v1/subscribers/go-throttled":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"code":42994,"message":"go-private-upstream-diagnostic"}`))
		default:
			http.Error(w, "unexpected subscriber path", http.StatusBadRequest)
		}
	}))
	defer service.Close()
	base := service.URL + "/v1"
	provider, err := revenuecat.New(revenuecat.Config{BaseURL: base, APIKey: fixtureKey, WebhookAuthorization: fixtureAuth, WebhookSecret: fixtureSigning})
	if err != nil {
		t.Fatal(err)
	}
	response, err := provider.GetSubscriberResponse(ctx, user)
	received, receivedErr := json.Marshal(response)
	expected, expectedErr := json.Marshal(envelope)
	if err != nil || receivedErr != nil || expectedErr != nil || string(received) != string(expected) {
		t.Fatal("Go did not preserve the escaped subscriber's typed envelope")
	}
	native := *response.Subscriber
	if customer, err := provider.GetSubscriber(ctx, "go-new-customer"); err != nil || customer.OriginalUserID != "go-new-customer" || len(customer.Subscriptions) != 0 {
		t.Fatal("Go did not accept a newly created customer without subscriptions")
	}
	var failure *revenuecat.APIError
	if _, err := provider.GetSubscriber(ctx, "go-absent"); !errors.Is(err, payments.ErrInvalidProof) || !errors.As(err, &failure) || failure.Status != http.StatusNotFound {
		t.Fatal("Go did not reject a missing RevenueCat subscriber")
	}
	if _, err := provider.GetSubscriber(ctx, "go-throttled"); !errors.As(err, &failure) || failure.Status != 429 || failure.Code != "42994" ||
		strings.Contains(failure.Error(), "go-private-upstream-diagnostic") {
		t.Fatal("RevenueCat discarded safe error details or included the private upstream message")
	}
	end := now.Add(time.Hour).UnixMilli()
	payload, err := json.Marshal(map[string]revenuecat.Event{"event": {
		ID: "go-revenuecat-fixture-event", Type: "CANCELLATION", CancelReason: "CUSTOMER_SUPPORT", Environment: "PRODUCTION",
		AppUserID: "go-revenuecat-alias", OriginalUserID: "go-revenuecat-original", ProductID: "go-active", Entitlements: []string{"go-paid"},
		TransactionID: "go-revenuecat-transaction", OriginalTransaction: "go-revenuecat-original-transaction",
		ExpirationMillis: &end, TimestampMillis: now.UnixMilli(),
	}})
	if err != nil {
		t.Fatal(err)
	}
	stamp := strconv.FormatInt(now.Unix(), 10)
	signer := hmac.New(sha256.New, []byte(fixtureSigning))
	_, _ = fmt.Fprintf(signer, "%s.", stamp)
	_, _ = signer.Write(payload)
	signature := "t=" + stamp + ",v1=" + hex.EncodeToString(signer.Sum(nil))
	headers := make(http.Header)
	headers.Set("Authorization", fixtureAuth)
	headers.Set(revenuecat.SignatureHeader, signature)
	notification, err := provider.VerifyNotification(ctx, headers, payload, now)
	if err != nil || !notification.Revoked {
		t.Fatal("Go did not accept the signed fixture refund")
	}
	const program = `
import assert from 'node:assert/strict';
import {setProvider as setConfig} from '@molecule/api-config';
import {authenticateWebhook,findSubscription,getBaseUrl,getLatestSubscription,getSubscriber,normalizeSubscription,parseWebhookEvent,RevenueCatApiError} from '@molecule/api-payments-revenuecat';
const [id,now,body,signature] = process.argv.slice(1);
Date.now = () => Number(now);
setConfig({get:(key,fallback)=>process.env[key] ?? fallback});
assert.equal(getBaseUrl(), process.env.REVENUECAT_BASE_URL);
const response = await getSubscriber(id);
const {subscriber} = response;
assert.equal(response.request_date_ms,Number(now));
assert.equal(Date.parse(response.request_date),Number(now));
assert.equal(subscriber.management_url,'https://billing.example.test/go-revenuecat');
assert.equal(subscriber.first_seen,subscriber.original_purchase_date);
assert.equal(subscriber.entitlements['go-paid'].purchase_date,subscriber.first_seen);
assert.deepEqual(subscriber.non_subscriptions['go-absent'],[{id:'go-one-time-transaction',is_sandbox:true,purchase_date:subscriber.first_seen,store:'play_store'}]);
assert.equal(subscriber.subscriptions['go-active'].ownership_type,'PURCHASED');
const {subscriber:newCustomer} = await getSubscriber('go-new-customer');
assert.equal(newCustomer.original_app_user_id,'go-new-customer');
assert.equal(getLatestSubscription(newCustomer),null);
await assert.rejects(getSubscriber('go-absent'), error=>error instanceof RevenueCatApiError && error.status===404);
await assert.rejects(getSubscriber('go-throttled'), error=>error instanceof RevenueCatApiError && error.status===429 && error.code==='42994');
assert.equal(subscriber.original_app_user_id,id);
const entitlement = findSubscription(subscriber,'go-paid');
assert.equal(entitlement.productId,'go-active');
assert.equal(entitlement.entitlementId,'go-paid');
assert.equal(findSubscription(subscriber,'go-one-off'),null);
const latest = getLatestSubscription(subscriber);
const plans = Object.fromEntries(Object.entries(subscriber.subscriptions).map(([key,value])=>[key,normalizeSubscription(key,value)]));
const headers = {authorization:process.env.REVENUECAT_WEBHOOK_AUTHORIZATION,'x-revenuecat-webhook-signature':signature};
assert.equal(authenticateWebhook(body,headers),true);
assert.equal(authenticateWebhook(body+' ',headers),false);
assert.equal(authenticateWebhook(body,{authorization:headers.authorization}),false);
assert.equal(authenticateWebhook(body,headers,Number(now)+301000),false);
const event = parseWebhookEvent(JSON.parse(body));
process.stdout.write('\ngo-revenuecat-contract '+JSON.stringify({latest:latest.productId,plans,event}));
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, user, strconv.FormatInt(now.UnixMilli(), 10), string(payload), signature)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "REVENUECAT_BASE_URL=" + base, "REVENUECAT_SECRET_API_KEY=" + fixtureKey,
		"REVENUECAT_WEBHOOK_AUTHORIZATION=" + fixtureAuth, "REVENUECAT_WEBHOOK_SIGNING_SECRET=" + fixtureSigning}
	output, err := command.Output()
	if err != nil {
		t.Fatalf("the published RevenueCat implementation did not pass the fixture API: %v", err)
	}
	_, encoded, ok := strings.Cut(string(output), "\ngo-revenuecat-contract ")
	var published struct {
		Latest string
		Plans  map[string]payments.Subscription
		Event  struct {
			Type         string
			Subscription struct {
				CustomerID, PriceID, ProductID string
				Status                         payments.SubscriptionStatus
				ExpiresAt                      time.Time
				IsActive, AutoRenews           bool
			}
		}
	}
	if !ok || json.Unmarshal([]byte(encoded), &published) != nil || len(published.Plans) != len(native.Subscriptions) || requests.Load() != 2 {
		t.Fatal("the published reference did not report all states from the shared fixture")
	}
	if match, ok := revenuecat.LatestSubscription(native); !ok || match.ProductID != published.Latest || match.ProductID != "go-grace" {
		t.Fatal("the subscription selection did not account for billing grace")
	}
	if match, ok := revenuecat.FindSubscription(native, "go-paid"); !ok || match.ProductID != "go-active" || match.EntitlementID != "go-paid" {
		t.Fatal("the entitlement did not resolve to its subscription")
	}
	if _, ok := revenuecat.FindSubscription(native, "go-one-off"); ok {
		t.Fatal("a one-off entitlement was treated as a subscription")
	}
	webhook := published.Event.Subscription
	if published.Event.Type != "refund" || webhook.CustomerID != notification.CustomerID || webhook.PriceID != notification.PriceID ||
		webhook.ProductID != notification.ProductID || webhook.Status != notification.Status || webhook.AutoRenews != notification.AutoRenews ||
		webhook.IsActive || notification.ExpiresAt == nil || !webhook.ExpiresAt.Equal(*notification.ExpiresAt) {
		t.Fatal("the published provider and Go classified the signed refund differently")
	}
	for id, plan := range native.Subscriptions {
		t.Run(id, func(t *testing.T) {
			if normalized := revenuecat.NormalizeSubscription(id, plan, now); !reflect.DeepEqual(normalized, published.Plans[id]) {
				t.Fatalf("published subscription state differs from Go for %s", id)
			}
		})
	}
}
