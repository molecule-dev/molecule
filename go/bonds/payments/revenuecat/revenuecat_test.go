package revenuecat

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
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

func TestRevenueCatVerificationBindsAuthenticatedSubscriber(t *testing.T) {
	t.Setenv("REVENUECAT_ALLOW_SANDBOX", "")
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodGet || r.URL.EscapedPath() != "/v1/subscribers/go-account%2Bprimary" ||
			r.Header.Get("Authorization") != "Bearer go-revenuecat-fixture" {
			t.Error("RevenueCat subscriber request carried the wrong identity or scope")
		}
		_, _ = w.Write([]byte(`{"subscriber":{"original_app_user_id":"go-original-account","entitlements":{"go-entitlement":{"product_identifier":"go-product"},"go-one-time":{"product_identifier":"go-lifetime"},"go-sandbox":{"product_identifier":"go-test"},"go-refund":{"product_identifier":"go-refunded"}},"subscriptions":{"go-product":{"expires_date":"2026-12-06T12:00:00Z","grace_period_expires_date":"2026-12-10T12:00:00Z","store_transaction_id":9007199254740993,"purchase_date":"2026-11-08T12:00:00Z","unsubscribe_detected_at":"2026-12-02T12:00:00Z"},"go-test":{"expires_date":"2026-12-10T12:00:00Z","is_sandbox":true,"store_transaction_id":"go-test-transaction"},"go-refunded":{"expires_date":"2026-12-10T12:00:00Z","refunded_at":"2026-12-02T12:00:00Z","store_transaction_id":"go-refunded-transaction"}}}}`))
	}))
	defer server.Close()
	opts := Config{
		APIKey: "go-revenuecat-fixture", BaseURL: server.URL + "/v1",
		Now: func() time.Time { return time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC) },
		ResolveAppUserID: func(_ context.Context, owner string) (string, error) {
			if owner != "go-authenticated" {
				return "", payments.ErrInvalidProof
			}
			return "go-account+primary", nil
		},
	}
	provider, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	anonymous, err := New(Config{BaseURL: opts.BaseURL, APIKey: opts.APIKey})
	if err != nil {
		t.Fatal(err)
	}
	const anonymousID = "$RCAnonymousID:go-public-fixture"
	if _, err := anonymous.VerifyPayment(ctx, payments.Proof{Receipt: anonymousID, BuyerRef: anonymousID, ProductID: "go-entitlement"}); !errors.Is(err, payments.ErrInvalidProof) || calls.Load() != 0 {
		t.Fatal("a public anonymous identifier reached the purchase verification API")
	}
	if _, err := provider.VerifyPayment(ctx, payments.Proof{Receipt: "go-known-victim", ProductID: "go-entitlement", BuyerRef: "go-authenticated"}); !errors.Is(err, payments.ErrInvalidProof) || calls.Load() != 0 {
		t.Fatalf("unbound receipt was queried: %v", err)
	}
	if _, err := provider.VerifyPayment(ctx, payments.Proof{Receipt: "go-account+primary", ProductID: "go-entitlement"}); !errors.Is(err, payments.ErrInvalidProof) || calls.Load() != 0 {
		t.Fatalf("public receipt without authentication was queried: %v", err)
	}
	good := payments.Proof{Receipt: "go-account+primary", ProductID: "go-entitlement", BuyerRef: "go-authenticated"}
	result, err := provider.VerifyPayment(ctx, good)
	if err != nil || result.ProductID != "go-product" || result.PriceID != "go-entitlement" || result.TransactionID != "9007199254740993" ||
		result.CustomerID != "go-original-account" || result.BuyerRef != good.BuyerRef || result.AutoRenews == nil || *result.AutoRenews ||
		result.ExpiresAt == nil || result.ExpiresAt.Format(time.RFC3339) != "2026-12-10T12:00:00Z" {
		t.Fatalf("RevenueCat verified the wrong entitlement or lost transaction precision: %+v %v", result, err)
	}
	for _, id := range []string{"go-one-time", "go-refund", "go-sandbox"} {
		good.ProductID = id
		if _, err := provider.VerifyPayment(ctx, good); !errors.Is(err, payments.ErrInvalidProof) {
			t.Fatalf("%s granted a live entitlement: %v", id, err)
		}
	}
	opts.AllowSandbox = true
	sandbox, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	good.ProductID = "go-sandbox"
	if receipt, err := sandbox.VerifyPayment(ctx, good); err != nil || receipt.TransactionID != "go-test-transaction" {
		t.Fatalf("opted-in sandbox subscriber: %v", err)
	}
}

func TestRevenueCatMissingCredentialsHaveSetupGuidance(t *testing.T) {
	t.Setenv(apiKeyEnv, "")
	t.Setenv(webhookAuthorizationEnv, "")
	t.Setenv(webhookSigningEnv, "")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("RevenueCat tried to contact the vendor without its required credentials")
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer server.Close()
	provider, err := New(Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	check := func(err error, key string) {
		t.Helper()
		configuration, ok := payments.ConfigNotConfigured(err)
		if !ok || !strings.Contains(configuration.Error(), key) || !strings.Contains(configuration.Error(), "https://app.revenuecat.com/") {
			t.Fatal("RevenueCat did not return its tagged credential guidance")
		}
	}
	_, err = provider.GetSubscriber(t.Context(), "go-subscriber")
	check(err, apiKeyEnv)
	_, err = provider.VerifyNotification(t.Context(), nil, nil, time.Time{})
	check(err, webhookAuthorizationEnv)
}

func TestRevenueCatDoesNotFollowCredentialRedirects(t *testing.T) {
	var calls atomic.Int32
	redirected := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirected.Close()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, redirected.URL+"/go-redirect", http.StatusTemporaryRedirect)
	}))
	defer upstream.Close()
	client, err := New(Config{BaseURL: upstream.URL, APIKey: "go-revenuecat-redirect-fixture"})
	if err != nil {
		t.Fatal(err)
	}
	var failure *APIError
	if _, err := client.GetSubscriber(t.Context(), "go-subscriber"); !errors.As(err, &failure) || failure.Status != 307 || calls.Load() != 0 {
		t.Fatal("RevenueCat followed a redirect outside the configured request")
	}
}

func TestRevenueCatWebhookRequiresAllConfiguredProofs(t *testing.T) {
	t.Setenv("REVENUECAT_WEBHOOK_AUTHORIZATION", "")
	t.Setenv("REVENUECAT_WEBHOOK_SIGNING_SECRET", "")
	t.Setenv("REVENUECAT_ALLOW_SANDBOX", "")
	const shared = "Bearer go-auth-fixture"
	const signing = "go-signing-fixture"
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	opts := Config{WebhookAuthorization: shared, WebhookSecret: signing}
	provider, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	build := func(kind, reason, environment string, stamp time.Time) (http.Header, []byte) {
		t.Helper()
		ends := now.AddDate(0, 0, 3).UnixMilli()
		event := Event{
			ID: "go-event", Type: kind, CancelReason: reason, Environment: environment,
			AppUserID: "go-alias", OriginalUserID: "go-original", TransactionID: "go-renewal", OriginalTransaction: "go-original-transaction",
			ProductID: "go-product", Entitlements: []string{"go-entitlement"}, PeriodType: "TRIAL",
			ExpirationMillis: &ends, TimestampMillis: now.UnixMilli(),
		}
		raw, err := json.Marshal(map[string]Event{"event": event})
		if err != nil {
			t.Fatal(err)
		}
		signature := hmac.New(sha256.New, []byte(signing))
		_, _ = fmt.Fprintf(signature, "%d.", stamp.Unix())
		_, _ = signature.Write(raw)
		header := make(http.Header)
		header.Set("Authorization", shared)
		header.Set(SignatureHeader, fmt.Sprintf("t=%d,v1=%s", stamp.Unix(), hex.EncodeToString(signature.Sum(nil))))
		return header, raw
	}
	headers, raw := build("CANCELLATION", "UNSUBSCRIBE", "PRODUCTION", now)
	actual, err := provider.VerifyNotification(ctx, headers, raw, now)
	if err != nil || actual.ID != "go-event" || actual.CustomerID != "go-original" || actual.TransactionID != "go-original-transaction" ||
		actual.Status != payments.Trialing || actual.AutoRenews || actual.Revoked ||
		actual.ExpiresAt == nil || actual.PriceID != "go-entitlement" {
		t.Fatalf("ordinary unsubscription should preserve paid time: %+v %v", actual, err)
	}
	for _, header := range []string{"Authorization", SignatureHeader} {
		modified := headers.Clone()
		modified.Del(header)
		if _, err := provider.VerifyNotification(ctx, modified, raw, now); !errors.Is(err, payments.ErrInvalidSignature) {
			t.Fatalf("missing configured webhook proof was accepted: %v", err)
		}
	}
	if _, err := provider.VerifyNotification(ctx, headers, append(append([]byte(nil), raw...), ' '), now); !errors.Is(err, payments.ErrInvalidSignature) {
		t.Fatalf("valid signature accepted changed raw bytes: %v", err)
	}
	headers, raw = build("CANCELLATION", "CUSTOMER_SUPPORT", "PRODUCTION", now)
	refund, err := provider.VerifyNotification(ctx, headers, raw, now)
	if err != nil || !refund.Revoked || refund.Status != payments.Canceled {
		t.Fatalf("authenticated refund retained entitlement: %+v %v", refund, err)
	}
	headers, raw = build("RENEWAL", "", "SANDBOX", now)
	if notification, err := provider.VerifyNotification(ctx, headers, raw, now); err != nil || notification.ID != "" {
		t.Fatalf("sandbox webhook was accepted by default: %v", err)
	}
	headers, raw = build("RENEWAL", "", "PRODUCTION", now.Add(-6*time.Minute))
	if _, err := provider.VerifyNotification(ctx, headers, raw, now); !errors.Is(err, payments.ErrInvalidSignature) {
		t.Fatalf("stale signed event accepted: %v", err)
	}
	headers, raw = build("TRANSFER", "", "PRODUCTION", now)
	if notification, err := provider.VerifyNotification(ctx, headers, raw, now); err != nil || notification.ID != "" {
		t.Fatalf("account-only notification generated entitlement: %v", err)
	}
	unconfigured, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := unconfigured.VerifyNotification(ctx, headers, raw, now); !errors.Is(err, payments.ErrProviderConfig) ||
		strings.Contains(err.Error(), shared) {
		t.Fatalf("unconfigured webhooks did not fail closed: %v", err)
	}
}
