package google

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/molecule-dev/molecule/go/core/payments"
)

func fixtureKey(t *testing.T) (*rsa.PrivateKey, []byte) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(map[string]string{"type": "service_account", "client_email": "go-service@example.test", "private_key_id": "go-fixture-key",
		"private_key": string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)}))})
	if err != nil {
		t.Fatal(err)
	}
	return key, encoded
}

func TestGooglePlayPurchaseVerificationAndAcknowledgement(t *testing.T) {
	const app = "com.example.goapp"
	const product = "go-monthly"
	const family = "GPA.1234-5678-9876-12345"
	key, credentials := fixtureKey(t)
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	var grants, acks, reads atomic.Int32
	var purchaseState atomic.Value
	purchaseState.Store("SUBSCRIPTION_STATE_ACTIVE")
	var testPurchase, legacyOrder atomic.Bool
	var productState atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/oauth/token" {
			grants.Add(1)
			if r.Method != http.MethodPost || r.ParseForm() != nil || r.PostForm.Get("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
				t.Error("invalid Google service account OAuth request")
			}
			identity := jwt.MapClaims{}
			audience := "http://" + r.Host + "/oauth/token"
			assertion, err := jwt.ParseWithClaims(r.PostForm.Get("assertion"), identity,
				func(*jwt.Token) (any, error) { return &key.PublicKey, nil }, jwt.WithValidMethods([]string{"RS256"}),
				jwt.WithAudience(audience), jwt.WithIssuer("go-service@example.test"), jwt.WithTimeFunc(func() time.Time { return now }))
			if err != nil || !assertion.Valid || assertion.Header["kid"] != "go-fixture-key" || identity["scope"] != PublisherScope {
				t.Error("Google service account assertion did not verify")
			}
			fmt.Fprint(w, `{"access_token":"go-publisher-token","token_type":"Bearer","expires_in":3600}`)
			return
		}
		if r.Header.Get("Authorization") != "Bearer go-publisher-token" {
			t.Error("publisher request lacked token authorization")
		}
		switch r.Method + " " + r.URL.EscapedPath() {
		case "GET /applications/" + app + "/subscriptions":
			if r.URL.Query().Get("pageSize") != "1" {
				t.Error("publisher probe did not bound the requested results")
			}
			fmt.Fprint(w, `{"subscriptions":[]}`)
		case "GET /applications/" + app + "/purchases/subscriptionsv2/tokens/go-token%2Btest":
			reads.Add(1)
			lineItem := map[string]any{"productId": product, "latestSuccessfulOrderId": family + "..1",
				"expiryTime": now.Add(time.Hour).Format(time.RFC3339), "autoRenewingPlan": map[string]bool{"autoRenewEnabled": false}}
			purchase := map[string]any{"subscriptionState": purchaseState.Load().(string), "startTime": now.Format(time.RFC3339),
				"externalAccountIdentifiers": map[string]string{"obfuscatedExternalAccountId": "go-buyer"},
				"lineItems":                  []map[string]any{lineItem}}
			if legacyOrder.Load() {
				delete(lineItem, "latestSuccessfulOrderId")
				purchase["latestOrderId"] = family + "..2"
			}
			if testPurchase.Load() {
				purchase["testPurchase"] = struct{}{}
			}
			_ = json.NewEncoder(w).Encode(purchase)
		case "POST /applications/" + app + "/purchases/subscriptions/" + product + "/tokens/go-token%2Btest:acknowledge":
			acks.Add(1)
			fmt.Fprint(w, `{}`)
		case "GET /applications/" + app + "/purchases/products/go-sku/tokens/go-product-token":
			fmt.Fprintf(w, `{"orderId":"go-product-order","purchaseState":%d,"acknowledgementState":0}`, productState.Load())
		case "POST /applications/" + app + "/purchases/products/go-sku/tokens/go-product-token:acknowledge":
			fmt.Fprint(w, `{}`)
		default:
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprint(w, `{"error":{"message":"private provider details"}}`)
		}
	}))
	defer server.Close()
	provider, err := New(Config{ServiceAccountJSON: credentials, PackageName: app, APIBaseURL: server.URL, TokenURL: server.URL + "/oauth/token", Clock: func() time.Time { return now },
		AuthenticatePush: func(_ context.Context, headers http.Header) error {
			if headers.Get("Authorization") != "Bearer go-pubsub-fixture" {
				return payments.ErrInvalidSignature
			}
			return nil
		}})
	if err != nil || provider.ProbePublisher(t.Context()) != nil {
		t.Fatal("Google catalog probe failed")
	}
	proof := payments.Proof{Receipt: "go-token+test", ProductID: product}
	verified, err := provider.VerifyPayment(t.Context(), proof)
	if err != nil || verified.TransactionID != family || verified.ProductID != product || verified.BuyerRef != "go-buyer" ||
		verified.ExpiresAt == nil || !verified.ExpiresAt.Equal(now.Add(time.Hour)) || verified.AutoRenews == nil || *verified.AutoRenews || acks.Load() != 0 {
		t.Fatalf("Google Play verification changed or acknowledged too early: %v", err)
	}
	purchaseState.Store("SUBSCRIPTION_STATE_PENDING")
	if _, err = provider.VerifyPayment(t.Context(), proof); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatal("pending purchase granted access")
	}
	purchaseState.Store("SUBSCRIPTION_STATE_CANCELED")
	legacyOrder.Store(true)
	verified, err = provider.VerifyPayment(t.Context(), proof)
	if err != nil || verified.TransactionID != family || verified.ProductID != product {
		t.Fatal("the legacy order was lost for the paid-through product")
	}
	testPurchase.Store(true)
	if _, err = provider.VerifyPayment(t.Context(), proof); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatal("test purchase reached the paid plan by default")
	}
	testPurchase.Store(false)
	if _, err = provider.VerifyPayment(t.Context(), payments.Proof{Receipt: proof.Receipt, ProductID: "go-premium"}); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatal("proof for a different product was accepted")
	}
	if err = provider.AcknowledgeReceipt(t.Context(), proof); err != nil || acks.Load() != 1 || grants.Load() != 1 {
		t.Fatalf("explicit acknowledgement lost token reuse: %v", err)
	}
	if item, err := provider.VerifyProduct(t.Context(), "go-sku", "go-product-token"); err != nil || item.OrderID != "go-product-order" ||
		provider.AcknowledgeProduct(t.Context(), "go-sku", "go-product-token") != nil {
		t.Fatal("one-time purchase helpers did not match Play")
	}
	if _, err := provider.VerifySubscription(t.Context(), "go-other-token"); !errors.Is(err, payments.ErrInvalidProof) || strings.Contains(err.Error(), "private") {
		t.Fatal("invalid proof leaked the publisher response body")
	}
	wrap := func(data string) []byte {
		data = fmt.Sprintf(`{"packageName":%q,"eventTimeMillis":%q,%s}`, app, fmt.Sprint(now.UnixMilli()), data)
		return []byte(fmt.Sprintf(`{"message":{"messageId":"go-event","data":%q}}`, base64.StdEncoding.EncodeToString([]byte(data))))
	}
	subscriptionNotice := func(kind int) []byte {
		return wrap(fmt.Sprintf(`"subscriptionNotification":{"notificationType":%d,"purchaseToken":"go-token+test","subscriptionId":%q}`, kind, product))
	}
	wrapped := subscriptionNotice(3)
	before := reads.Load()
	if _, err = provider.VerifyNotification(t.Context(), nil, wrapped, now); !errors.Is(err, payments.ErrInvalidSignature) || reads.Load() != before {
		t.Fatal("untrusted notification reached the payments API")
	}
	helper := http.Header{"Authorization": {"Bearer go-pubsub-fixture"}}
	notice, err := provider.VerifyNotification(t.Context(), helper, wrapped, now)
	if err != nil || notice.ID != "go-event" || notice.TransactionID != family || notice.ProductID != product ||
		notice.Status != payments.Active || notice.Revoked || reads.Load() != before+1 {
		t.Fatalf("verified member did not retain the paid-through subscription: %v", err)
	}
	if got, err := provider.VerifyNotification(t.Context(), helper, subscriptionNotice(12), now); err != nil || got.ID != "" {
		t.Fatal("a terminal notice contradicted the confirmed paid-through subscription")
	}
	if got, err := provider.VerifyNotification(t.Context(), helper, subscriptionNotice(8), now); err != nil || got.TransactionID != family || got.Revoked {
		t.Fatal("a valid price change lost the confirmed subscription")
	}
	purchaseState.Store("SUBSCRIPTION_STATE_EXPIRED")
	if got, err := provider.VerifyNotification(t.Context(), helper, subscriptionNotice(13), now); err != nil || got.TransactionID != family || !got.Revoked {
		t.Fatal("an expired subscription did not confirm the terminal notice")
	}
	if got, err := provider.VerifyNotification(t.Context(), helper, subscriptionNotice(2), now); err != nil || got.ID != "" {
		t.Fatal("a renewal notice contradicted the verified expiry")
	}
	productNotice := func(kind int) []byte {
		return wrap(fmt.Sprintf(`"oneTimeProductNotification":{"notificationType":%d,"purchaseToken":"go-product-token","sku":"go-sku"}`, kind))
	}
	if got, err := provider.VerifyNotification(t.Context(), helper, productNotice(2), now); err != nil || got.ID != "" {
		t.Fatal("a cancellation conflicted with the verified one-time purchase")
	}
	productState.Store(1)
	if got, err := provider.VerifyNotification(t.Context(), helper, productNotice(2), now); err != nil || got.TransactionID != "go-product-order" || !got.Revoked {
		t.Fatal("the verified one-time cancellation was lost")
	}
	if got, err := provider.VerifyNotification(t.Context(), helper, productNotice(1), now); err != nil || got.ID != "" {
		t.Fatal("a purchase notice conflicted with the verified one-time cancellation")
	}
}

func TestGooglePlayConfiguredCredentialLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_GOOGLE_PLAY") != "1" || os.Getenv("GOOGLE_API_SERVICE_KEY_OBJECT") == "" {
		t.Skip("requires an explicitly enabled Google Play service account")
	}
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Run("OAuthToken", func(t *testing.T) {
		if err := provider.ProbeToken(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("PublisherCatalog", func(t *testing.T) {
		if os.Getenv("GOOGLE_PLAY_PACKAGE_NAME") == "" {
			t.Skip("Google Play application is not configured")
		}
		if err := provider.ProbePublisher(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}
