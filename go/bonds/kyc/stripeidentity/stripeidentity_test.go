package stripeidentity_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/kyc/stripeidentity"
	"github.com/molecule-dev/molecule/go/core/kyc"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestStripeIdentityProtocol(t *testing.T) {
	var canceled atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-fixture" || r.Header.Get("Stripe-Version") != "2024-06-20" {
			t.Error("stripe identity auth headers or API version changed")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/identity/verification_sessions":
			if r.URL.Query().Get("limit") != "1" {
				t.Error("credential probe was not bounded")
			}
			_, _ = w.Write([]byte(`{"data":[]}`))
		case "POST /v1/identity/verification_sessions":
			if r.ParseForm() != nil || r.Form.Get("type") != "document" || r.Form.Get("return_url") != "https://go.invalid/go-return" ||
				r.Form.Get("metadata[go-molecule_user_id]") != "go-original" || r.Form.Get("metadata[go-purpose]") != "go-test" ||
				r.Form.Get("metadata[go-molecule_verification_type]") != "document" || r.Header.Get("Idempotency-Key") != "go-attempt" {
				t.Error("Stripe Identity passed unbound metadata or omitted create options")
			}
			_, _ = w.Write([]byte(`{"id":"vs_go_fixture","url":"https://go.invalid/go-session","expires_at":1800000000}`))
		case "GET /v1/identity/verification_sessions/vs_go_fixture":
			if canceled.Load() {
				_, _ = w.Write([]byte(`{"id":"vs_go_fixture","status":"canceled","type":"document"}`))
			} else {
				_, _ = w.Write([]byte(`{"id":"vs_go_fixture","status":"requires_action","type":"document","last_error":{"code":"document_expired","reason":"Provider reason go-fixture"}}`))
			}
		case "GET /v1/identity/verification_sessions/vs_go_refused":
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = w.Write([]byte(`{"error":{"code":"session_refused","message":"go-private-response-fixture"}}`))
		case "POST /v1/identity/verification_sessions/vs_go_fixture/cancel":
			if r.Header.Get("Idempotency-Key") != "go-identity-cancel-vs_go_fixture" {
				t.Error("cancellation did not send a stable idempotency key")
			}
			if canceled.Swap(true) {
				w.WriteHeader(400)
				return
			}
			_, _ = w.Write([]byte(`{"id":"vs_go_fixture","status":"canceled","type":"document"}`))
		default:
			t.Error("unused Stripe Identity endpoint")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	p, err := stripeidentity.New(stripeidentity.Config{APIKey: "go-fixture", BaseURL: server.URL, MetadataNamespace: "go-"})
	if err != nil || p.Probe(t.Context()) != nil {
		t.Fatal("could not initialize or probe Stripe Identity")
	}
	definitions := secrets.New(nil)
	if err := definitions.Register(stripeidentity.SecretDefinitions()...); err != nil || len(definitions.Definitions(nil)) != 2 {
		t.Fatal("Stripe Identity requires typed declarations for both credentials")
	}
	registry := new(bond.Registry)
	if _, err := kyc.GetProvider(registry); !errors.Is(err, kyc.ErrUnbonded) {
		t.Fatal("empty application registry returned an identity provider")
	}
	if _, err := kyc.CreateVerificationSession(t.Context(), registry, kyc.CreateOptions{}); !errors.Is(err, kyc.ErrUnbonded) {
		t.Fatal("creating a session without a provider did not report configuration failure")
	}
	if err := kyc.SetProvider(registry, p); err != nil || !kyc.HasProvider(registry) || kyc.HasProvider(new(bond.Registry)) {
		t.Fatal("could not register Stripe Identity only in the target application")
	}
	if registered, ok := kyc.GetOptionalProvider(registry); !ok || registered != p {
		t.Fatal("KYC registry did not return the configured provider")
	}
	if _, err := kyc.CreateVerificationSession(t.Context(), registry, kyc.CreateOptions{UserID: "go-invalid", Type: kyc.Document, ReturnURL: "http://go.invalid"}); !errors.Is(err, stripeidentity.ErrInput) {
		t.Fatal("identity flow accepted an insecure callback")
	}
	created, err := kyc.CreateVerificationSession(t.Context(), registry, kyc.CreateOptions{UserID: "go-original", Type: kyc.Document, ReturnURL: "https://go.invalid/go-return", IdempotencyKey: "go-attempt",
		Metadata: map[string]string{"go-molecule_user_id": "go-spoof", "go-purpose": "go-test"}})
	if err != nil || created.SessionID != "vs_go_fixture" || created.URL == nil || created.ExpiresAt == nil || *created.ExpiresAt != 1800000000000 {
		t.Fatal("Stripe Identity creation changed the session projection")
	}
	status, err := kyc.GetVerificationStatus(t.Context(), registry, created.SessionID)
	if err != nil || status.Status != kyc.RequiresInput || status.LastErrorCode != "document_expired" || strings.Contains(status.LastErrorReason, "go-fixture") {
		t.Fatal("Stripe Identity status mapping or secret-free error projection failed")
	}
	_, err = kyc.GetVerificationStatus(t.Context(), registry, "vs_go_refused")
	var refusal *stripeidentity.APIError
	if !errors.As(err, &refusal) || refusal.Status != http.StatusPaymentRequired || refusal.Code != "session_refused" ||
		strings.Contains(err.Error(), "go-private-response-fixture") {
		t.Fatal("Stripe Identity did not preserve the sanitized vendor error code")
	}
	for range 2 {
		status, err := kyc.CancelVerificationSession(t.Context(), registry, created.SessionID)
		if err != nil || status.Status != kyc.Canceled {
			t.Fatal("repeated cancellation was not idempotent")
		}
	}
}

func TestStripeIdentityWebhook(t *testing.T) {
	const fixtureSecret = "go-fixture-webhook-key"
	now := time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)
	p, err := stripeidentity.New(stripeidentity.Config{WebhookSecret: fixtureSecret, Clock: func() time.Time { return now }, MetadataNamespace: "go-"})
	if err != nil {
		t.Fatal("could not initialize Stripe Identity webhook fixture")
	}
	registry := new(bond.Registry)
	if err := kyc.SetProvider(registry, p); err != nil {
		t.Fatal("could not install Stripe Identity webhook provider")
	}
	body := []byte(`{"id":"evt_go_fixture","type":"identity.verification_session.verified","data":{"object":{"id":"vs_go_fixture","status":"verified","type":"id_number","metadata":{"go-molecule_user_id":"go-user","go-case":"go-case-1"}, "client_secret":"go-private-field"}}}`)
	headers := http.Header{"stripe-signature": {signature(body, fixtureSecret, now)}}
	event, err := kyc.ProcessWebhook(t.Context(), registry, headers, body)
	if err != nil || event.Type != kyc.EventVerified || event.SessionID != "vs_go_fixture" || event.UserID != "go-user" ||
		event.VerificationType != kyc.IDNumber || event.Metadata["go-case"] != "go-case-1" || event.Raw != nil {
		t.Fatal("signed KYC event lost normalized scope or exposed raw private fields")
	}
	invalid := []http.Header{
		{"Stripe-Signature": {signature(body, fixtureSecret, now.Add(-6*time.Minute))}},
		{"Stripe-Signature": {signature(body, "go-other-key", now)}},
		{"Stripe-Signature": {signature(body, fixtureSecret, now), "go-other"}},
		{"Stripe-Signature": {"t=," + signature(body, fixtureSecret, now)}},
	}
	for _, headers := range invalid {
		if _, err := kyc.ProcessWebhook(t.Context(), registry, headers, body); !errors.Is(err, stripeidentity.ErrSignature) {
			t.Fatal("invalid, duplicated, or stale Stripe Identity signatures were accepted")
		}
	}
	if _, err := kyc.ProcessWebhook(t.Context(), registry, headers, append([]byte(" "), body...)); !errors.Is(err, stripeidentity.ErrSignature) {
		t.Fatal("changed raw payload passed signature verification")
	}
}

func TestStripeIdentitySandboxLive(t *testing.T) {
	key := os.Getenv("STRIPE_SECRET_KEY")
	if os.Getenv("MOLECULE_TEST_KYC_VENDOR") != "1" || !strings.HasPrefix(key, "sk_test_") && !strings.HasPrefix(key, "rk_test_") {
		t.Skip("explicit Stripe Identity test-mode credential required")
	}
	p, err := stripeidentity.New(stripeidentity.Config{APIKey: key, MetadataNamespace: "go-"})
	if err != nil || p.Probe(t.Context()) != nil {
		t.Fatal("Stripe Identity read-only credential verification failed")
	}
	idempotency := "go-" + uuid.New()
	session, err := p.CreateVerificationSession(t.Context(), kyc.CreateOptions{UserID: "go-kyc-sandbox-" + uuid.New(), Type: kyc.Document, IdempotencyKey: idempotency,
		Metadata: map[string]string{"go-fixture": "go-verification-lifecycle"}})
	if err != nil || session.SessionID == "" {
		t.Fatalf("Stripe Identity sandbox session creation failed: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if status, err := p.CancelVerificationSession(ctx, session.SessionID); err != nil || status.Status != kyc.Canceled {
			t.Error("Stripe Identity isolated sandbox session cleanup was not confirmed")
		}
	})
	status, err := p.GetVerificationStatus(t.Context(), session.SessionID)
	if err != nil || status.Status != kyc.Pending && status.Status != kyc.RequiresInput || status.Type != kyc.Document {
		t.Fatalf("Stripe Identity sandbox verification status did not match: %v", err)
	}
	status, err = p.CancelVerificationSession(t.Context(), session.SessionID)
	if err != nil || status.Status != kyc.Canceled {
		t.Fatalf("Stripe Identity sandbox verification could not be canceled: %v", err)
	}
}

func TestStripeIdentityConfiguredWebhookLive(t *testing.T) {
	key := os.Getenv("STRIPE_IDENTITY_WEBHOOK_SECRET")
	if os.Getenv("MOLECULE_TEST_KYC_VENDOR") != "1" || key == "" {
		t.Skip("configured Stripe Identity webhook verification is opt-in")
	}
	now := time.Now()
	p, err := stripeidentity.New(stripeidentity.Config{WebhookSecret: key, Clock: func() time.Time { return now }, MetadataNamespace: "go-"})
	if err != nil {
		t.Fatal("Stripe Identity configured webhook provider could not initialize")
	}
	body := []byte(`{"id":"evt_go_fixture","type":"identity.verification_session.canceled","data":{"object":{"id":"vs_go_fixture","type":"document","metadata":{"go-molecule_user_id":"go-user"}}}}`)
	event, err := p.ProcessWebhook(t.Context(), http.Header{"Stripe-Signature": {signature(body, key, now)}}, body)
	if err != nil || event.Type != kyc.EventCanceled || event.UserID != "go-user" {
		t.Fatal("configured webhook credential did not verify an isolated signed fixture")
	}
}

func signature(body []byte, secret string, now time.Time) string {
	stamp := strconv.FormatInt(now.Unix(), 10)
	hash := hmac.New(sha256.New, []byte(secret))
	_, _ = hash.Write([]byte(stamp + "."))
	_, _ = hash.Write(body)
	return "t=" + stamp + ",v1=" + hex.EncodeToString(hash.Sum(nil))
}
