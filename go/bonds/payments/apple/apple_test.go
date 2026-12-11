package apple

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

func TestAppleReceiptSandboxOptInAndEntitlementChecks(t *testing.T) {
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	var productionCalls, sandboxCalls atomic.Int32
	var refunded atomic.Bool
	const bundle = "dev.molecule.go-fixture"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&payload) != nil || payload["receipt-data"] != "go-receipt" ||
			payload["password"] != "go-fixture-secret" || payload["exclude-old-transactions"] != true {
			t.Error("Apple receipt request did not carry the configured options")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/prod":
			productionCalls.Add(1)
			fmt.Fprint(w, `{"status":21007}`)
		case "/sandbox":
			sandboxCalls.Add(1)
			item := map[string]string{"original_transaction_id": "go-original", "transaction_id": "go-new", "product_id": "go-monthly",
				"expires_date_ms": fmt.Sprint(now.Add(time.Hour).UnixMilli()), "app_account_token": "go-buyer"}
			if refunded.Load() {
				item["cancellation_date_ms"] = fmt.Sprint(now.UnixMilli())
			}
			response := map[string]any{"status": 0, "environment": "Sandbox", "receipt": map[string]any{"bundle_id": bundle},
				"latest_receipt_info":  []map[string]string{{"original_transaction_id": "go-old", "expires_date_ms": fmt.Sprint(now.Add(-time.Hour).UnixMilli())}, item},
				"pending_renewal_info": []map[string]string{{"original_transaction_id": "go-original", "auto_renew_status": "0"}}}
			_ = json.NewEncoder(w).Encode(response)
		default:
			t.Error("unexpected App Store request")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	t.Setenv("APPLE_ALLOW_SANDBOX_RECEIPTS", "false")
	cfg := Config{SharedSecret: "go-fixture-secret", BundleID: bundle, ProductionURL: server.URL + "/prod", SandboxURL: server.URL + "/sandbox", Clock: func() time.Time { return now }}
	provider, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	proof := payments.Proof{Receipt: "go-receipt", ProductID: "go-monthly"}
	if _, err = provider.VerifyPayment(t.Context(), proof); !errors.Is(err, payments.ErrInvalidProof) || productionCalls.Load() != 1 || sandboxCalls.Load() != 0 {
		t.Fatal("sandbox receipt was retried without explicit authorization")
	}
	cfg.AllowSandbox = true
	provider, err = New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := provider.VerifyPayment(t.Context(), proof)
	if err != nil || verified.TransactionID != "go-original" || verified.BuyerRef != "go-buyer" || verified.ProductID != "go-monthly" ||
		verified.ExpiresAt == nil || !verified.ExpiresAt.Equal(now.Add(time.Hour)) || verified.AutoRenews == nil || *verified.AutoRenews || sandboxCalls.Load() != 1 {
		t.Fatalf("Apple receipt normalization changed: %v", err)
	}
	if _, err = provider.VerifyPayment(t.Context(), payments.Proof{Receipt: proof.Receipt, ProductID: "go-premium"}); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatal("receipt granted the wrong product")
	}
	legacy := []byte(`{"notification_type":"REFUND","unified_receipt":{"latest_receipt":"go-receipt"}}`)
	notice, err := provider.VerifyNotification(t.Context(), nil, legacy, now)
	if err != nil || notice.Revoked || notice.TransactionID != "go-original" || notice.Status != payments.Active {
		t.Fatal("unsigned notification fields affected the receipt's state")
	}
	refunded.Store(true)
	if _, err = provider.VerifyPayment(t.Context(), proof); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatal("refunded receipt granted access")
	}
	notice, err = provider.VerifyNotification(t.Context(), nil, legacy, now)
	if err != nil || !notice.Revoked || notice.Status != payments.Expired {
		t.Fatal("confirmed App Store refund did not revoke the receipt")
	}
}

func newCertificate(t *testing.T, serial int64, now time.Time, issuer *x509.Certificate, issuerKey *ecdsa.PrivateKey, ca bool, marker []int) (*x509.Certificate, *ecdsa.PrivateKey) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(serial), Subject: pkix.Name{CommonName: fmt.Sprintf("go-fixture-%d", serial)},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour), BasicConstraintsValid: true, IsCA: ca, KeyUsage: x509.KeyUsageDigitalSignature}
	if marker != nil {
		template.ExtraExtensions = []pkix.Extension{{Id: marker, Value: []byte{5, 0}}}
	}
	if ca {
		template.KeyUsage |= x509.KeyUsageCertSign
	}
	if issuer == nil {
		issuer, issuerKey = template, key
	}
	raw, err := x509.CreateCertificate(rand.Reader, template, issuer, &key.PublicKey, issuerKey)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(raw)
	if err != nil {
		t.Fatal(err)
	}
	return cert, key
}

func signFixture(t *testing.T, key *ecdsa.PrivateKey, chain []*x509.Certificate, algorithm string, payload any) string {
	t.Helper()
	certs := make([]string, len(chain))
	for i, cert := range chain {
		certs[i] = base64.StdEncoding.EncodeToString(cert.Raw)
	}
	header, err := json.Marshal(map[string]any{"alg": algorithm, "x5c": certs})
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	signing := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(data)
	digest := sha256.Sum256([]byte(signing))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	var signature [64]byte
	r.FillBytes(signature[:32])
	s.FillBytes(signature[32:])
	return signing + "." + base64.RawURLEncoding.EncodeToString(signature[:])
}

func TestAppleSignedNotificationsPinChainAndApplication(t *testing.T) {
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	root, rootKey := newCertificate(t, 1, now, nil, nil, true, nil)
	intermediate, intermediateKey := newCertificate(t, 2, now, root, rootKey, true, appStoreIntermediateOID)
	leaf, leafKey := newCertificate(t, 3, now, intermediate, intermediateKey, false, appStoreLeafOID)
	chain := []*x509.Certificate{leaf, intermediate}
	const bundle = "dev.molecule.go-fixture"
	transaction := map[string]any{"transactionId": "go-current", "originalTransactionId": "go-order", "productId": "go-monthly",
		"bundleId": bundle, "environment": "Production", "expiresDate": now.Add(time.Hour).UnixMilli()}
	renew := signFixture(t, leafKey, chain, "ES256", map[string]any{"originalTransactionId": "go-order", "environment": "Production", "autoRenewStatus": 1})
	data := map[string]any{"bundleId": bundle, "appAppleId": 1234, "environment": "Production", "status": 1,
		"signedTransactionInfo": signFixture(t, leafKey, chain, "ES256", transaction), "signedRenewalInfo": renew}
	outer := map[string]any{"notificationUUID": "go-apple-event", "notificationType": "DID_RENEW", "signedDate": now.UnixMilli(), "data": data}
	provider, err := New(Config{BundleID: bundle, AppAppleID: 1234})
	if err != nil {
		t.Fatal(err)
	}
	signed := signFixture(t, leafKey, chain, "ES256", outer)
	raw := []byte(fmt.Sprintf(`{"signedPayload":%q}`, signed))
	if _, err = provider.VerifyNotification(t.Context(), nil, raw, now); !errors.Is(err, payments.ErrInvalidSignature) {
		t.Fatal("an unrelated root was accepted by the App Store verifier")
	}
	provider.verifyJWS = func(payload string, at time.Time) ([]byte, error) { return verifySigned(payload, root, at) }
	result, err := provider.VerifyNotification(t.Context(), nil, raw, now)
	if err != nil || result.ID != "go-apple-event" || result.TransactionID != "go-order" || result.ProductID != "go-monthly" ||
		result.Revoked || !result.AutoRenews || result.ExpiresAt == nil || !result.ExpiresAt.Equal(now.Add(time.Hour)) {
		t.Fatalf("signed App Store renewal did not normalize: %v", err)
	}
	if _, err = provider.VerifyNotification(t.Context(), nil, raw, now.Add(2*time.Hour)); !errors.Is(err, payments.ErrInvalidSignature) {
		t.Fatal("expired signers were accepted")
	}
	provider.config.BundleID = "dev.different.go-fixture"
	if _, err = provider.VerifyNotification(t.Context(), nil, raw, now); !errors.Is(err, payments.ErrInvalidSignature) {
		t.Fatal("signed notification for another application was accepted")
	}
	provider.config.BundleID = bundle
	outer["notificationType"] = "REFUND"
	signed = signFixture(t, leafKey, chain, "ES256", outer)
	result, err = provider.VerifyNotification(t.Context(), nil, []byte(fmt.Sprintf(`{"signedPayload":%q}`, signed)), now)
	if err != nil || !result.Revoked || result.AutoRenews {
		t.Fatal("signed App Store refund was ignored")
	}
	if _, err = verifySigned(signFixture(t, leafKey, chain, "ES384", outer), root, now); !errors.Is(err, payments.ErrInvalidSignature) {
		t.Fatal("unexpected JWS algorithm was accepted")
	}
}

func TestApplePaymentsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_APPLE_IAP") != "1" {
		t.Skip("requires explicitly enabled App Store live checks")
	}
	t.Run("PublicSigningRoot", func(t *testing.T) {
		client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://www.apple.com/certificateauthority/AppleRootCA-G3.cer", nil)
		if err != nil {
			t.Fatal("could not prepare Apple signing root request")
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal("Apple signing root request failed")
		}
		defer response.Body.Close()
		body, err := io.ReadAll(io.LimitReader(response.Body, 64<<10))
		root, parseErr := signingRoot()
		digest := sha256.Sum256(body)
		if err != nil || parseErr != nil || response.StatusCode != http.StatusOK || string(body) != string(root.Raw) ||
			hex.EncodeToString(digest[:]) != "63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179" {
			t.Fatal("Apple's published signing root did not match the pinned certificate")
		}
	})
	t.Run("SandboxConnectivity", func(t *testing.T) {
		if os.Getenv("APPLE_SHARED_SECRET") == "" {
			t.Skip("requires an App Store shared secret")
		}
		provider, err := New(Config{AllowSandbox: true})
		if err != nil {
			t.Fatal(err)
		}
		fixture := base64.StdEncoding.EncodeToString([]byte("go-synthetic-invalid-receipt"))
		receipt, err := provider.VerifyReceipt(t.Context(), fixture, true)
		if err != nil {
			t.Fatal(err)
		}
		if *receipt.Status != 21002 && *receipt.Status != 21003 {
			t.Fatalf("unexpected sandbox response: %s", DescribeStatus(*receipt.Status))
		}
	})
	t.Run("ValidSandboxReceipt", func(t *testing.T) {
		receipt, product := os.Getenv("MOLECULE_TEST_APPLE_SANDBOX_RECEIPT"), os.Getenv("MOLECULE_TEST_APPLE_SANDBOX_PRODUCT")
		if strings.TrimSpace(receipt) == "" || strings.TrimSpace(product) == "" || os.Getenv("APPLE_SHARED_SECRET") == "" {
			t.Skip("requires an unexpired dedicated App Store sandbox test receipt and product")
		}
		provider, err := New(Config{AllowSandbox: true, ProductionURL: DefaultSandboxURL})
		if err != nil {
			t.Fatal(err)
		}
		if verified, err := provider.VerifyPayment(t.Context(), payments.Proof{Receipt: receipt, ProductID: product}); err != nil || verified.TransactionID == "" {
			t.Fatal("Apple did not verify the sandbox subscription fixture")
		}
	})
}

func TestAppleParityHelpersAndBundleValidation(t *testing.T) {
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	defs := SecretDefinitions()
	if len(defs) != 2 || defs[0].Key != "APPLE_SHARED_SECRET" || defs[0].Required == nil || !*defs[0].Required ||
		defs[1].Key != "APPLE_IAP_BUNDLE_ID" || defs[1].Required == nil || *defs[1].Required {
		t.Fatalf("unexpected Apple secret definitions: %+v", defs)
	}

	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/prod":
			fmt.Fprint(w, `{"status":21007}`)
		case "/sandbox":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":      0,
				"environment": "Sandbox",
				"receipt":     map[string]any{"bundle_id": "dev.other.app"},
				"latest_receipt_info": []map[string]string{{
					"original_transaction_id": "orig-1",
					"transaction_id":          "tx-1",
					"product_id":              "pro-monthly",
					"expires_date_ms":         fmt.Sprint(now.Add(time.Hour).UnixMilli()),
				}},
			})
		}
	}))
	defer server.Close()

	// Missing APPLE_SHARED_SECRET fails closed before any network call.
	t.Setenv("APPLE_SHARED_SECRET", "")
	unconfigured, err := New(Config{ProductionURL: server.URL + "/prod", SandboxURL: server.URL + "/sandbox"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := unconfigured.VerifyReceipt(t.Context(), "receipt-data", false); !payments.IsConfigNotConfiguredError(err) || calls.Load() != 0 {
		t.Fatalf("expected missing secret config error before network call, got err=%v calls=%d", err, calls.Load())
	}

	// APPLE_IAP_BUNDLE_ID is enforced on VerifyReceipt including after 21007 sandbox retry.
	t.Setenv("APPLE_IAP_BUNDLE_ID", "dev.molecule.expected")
	provider, err := New(Config{
		SharedSecret:  "fixture-secret",
		AllowSandbox:  true,
		ProductionURL: server.URL + "/prod",
		SandboxURL:    server.URL + "/sandbox",
		Clock:         func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.VerifyReceipt(t.Context(), "receipt-data", false); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatalf("expected ErrInvalidProof for mismatched bundle_id on sandbox retry, got %v", err)
	}

	// Helpers: GetLatestSubscription, IsSubscriptionActive, GetAutoRenewStatus, NormalizeSubscription, SubscriptionEvent.
	futureMS := fmt.Sprint(now.Add(2 * time.Hour).UnixMilli())
	pastMS := fmt.Sprint(now.Add(-2 * time.Hour).UnixMilli())
	purchaseMS := fmt.Sprint(now.Add(-time.Hour).UnixMilli())
	cancelMS := fmt.Sprint(now.Add(-30 * time.Minute).UnixMilli())
	receipt := Receipt{
		PendingRenewalInfo: []PendingRenewal{
			{OriginalTransactionID: "orig-off", AutoRenewStatus: "0"},
			{OriginalTransactionID: "orig-on", AutoRenewStatus: "1"},
			{OriginalTransactionID: "orig-unknown", AutoRenewStatus: ""},
		},
	}
	receipt.Receipt.Purchases = []Purchase{
		{OriginalTransactionID: "orig-old", ProductID: "pro", ExpiresDateMS: pastMS},
		{OriginalTransactionID: "orig-off", ProductID: "pro", PurchaseDateMS: purchaseMS, ExpiresDateMS: futureMS, IsTrial: "true"},
	}
	latestSub, ok := GetLatestSubscription(receipt)
	if !ok || latestSub.OriginalTransactionID != "orig-off" {
		t.Fatalf("GetLatestSubscription picked wrong item: %+v ok=%v", latestSub, ok)
	}
	if !IsSubscriptionActive(latestSub, now) {
		t.Fatal("expected future uncanceled subscription to be active")
	}
	if off := GetAutoRenewStatus(receipt, "orig-off"); off == nil || *off {
		t.Fatalf("expected false for auto_renew_status=0, got %v", off)
	}
	if on := GetAutoRenewStatus(receipt, "orig-on"); on == nil || !*on {
		t.Fatalf("expected true for auto_renew_status=1, got %v", on)
	}
	if unk := GetAutoRenewStatus(receipt, "orig-unknown"); unk != nil {
		t.Fatalf("expected nil for unknown auto_renew_status, got %v", *unk)
	}
	if !autoRenews(receipt, Purchase{OriginalTransactionID: "orig-unknown", ExpiresDateMS: futureMS}, now) {
		t.Fatal("expected autoRenews to fall back to active status when auto_renew_status is unrecognized")
	}

	normWithRenewal := NormalizeSubscription(latestSub, &receipt, now)
	if normWithRenewal.Provider != "apple" || normWithRenewal.Status != payments.Trialing || !normWithRenewal.Active ||
		normWithRenewal.WillRenew || normWithRenewal.CurrentPeriodStart == nil || normWithRenewal.CurrentPeriodEnd == nil ||
		len(normWithRenewal.RawData) == 0 {
		t.Fatalf("unexpected NormalizeSubscription with renewal info: %+v", normWithRenewal)
	}
	normInferred := NormalizeSubscription(latestSub, nil, now)
	if !normInferred.WillRenew {
		t.Fatal("expected WillRenew to infer true for active subscription when renewalResponse is nil")
	}
	canceledNorm := NormalizeSubscription(Purchase{
		OriginalTransactionID: "orig-cancel",
		ProductID:             "pro",
		ExpiresDateMS:         futureMS,
		CancellationDateMS:    cancelMS,
	}, nil, now)
	if canceledNorm.Status != payments.Canceled || canceledNorm.Active || canceledNorm.CanceledAt == nil || canceledNorm.WillRenew {
		t.Fatalf("unexpected canceled NormalizeSubscription: %+v", canceledNorm)
	}
	if SubscriptionEvent("SUBSCRIBED") != "renewed" || SubscriptionEvent("REFUND") != "refund" ||
		SubscriptionEvent("REVOKE") != "canceled" || SubscriptionEvent("EXPIRED") != "expired" ||
		SubscriptionEvent("METADATA_UPDATE") != "metadata_update" {
		t.Fatal("SubscriptionEvent mapping did not match canonical vocabulary")
	}
	if !strings.Contains(DescribeStatus(21004), "shared secret") || !strings.Contains(DescribeStatus(99999), "99999") {
		t.Fatal("DescribeStatus output mismatch")
	}
}

func TestAppleJWSCertificateUsageAndV2EdgeCases(t *testing.T) {
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	rootDigest := sha256.Sum256(RootCAG3DER())
	if hex.EncodeToString(rootDigest[:]) != "63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179" {
		t.Fatal("RootCAG3DER fingerprint mismatch")
	}

	root, rootKey := newCertificate(t, 10, now, nil, nil, true, nil)
	intermediate, intermediateKey := newCertificate(t, 11, now, root, rootKey, true, appStoreIntermediateOID)
	leaf, leafKey := newCertificate(t, 12, now, intermediate, intermediateKey, false, appStoreLeafOID)

	// Leaf missing KeyUsageDigitalSignature must be rejected.
	badLeafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	badLeafTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(13),
		Subject:               pkix.Name{CommonName: "no-key-usage"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(time.Hour),
		BasicConstraintsValid: true,
		IsCA:                  false,
		ExtraExtensions:       []pkix.Extension{{Id: appStoreLeafOID, Value: []byte{5, 0}}},
	}
	badLeafRaw, err := x509.CreateCertificate(rand.Reader, badLeafTmpl, intermediate, &badLeafKey.PublicKey, intermediateKey)
	if err != nil {
		t.Fatal(err)
	}
	badLeaf, err := x509.ParseCertificate(badLeafRaw)
	if err != nil {
		t.Fatal(err)
	}
	jwsNoUsage := signFixture(t, badLeafKey, []*x509.Certificate{badLeaf, intermediate, root}, "ES256", map[string]any{"ok": true})
	if _, err := DecodeAndVerifyJWS(jwsNoUsage, root.Raw, now); !errors.Is(err, payments.ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for leaf lacking KeyUsageDigitalSignature, got %v", err)
	}

	// Valid 3-cert chain works via DecodeAndVerifyJWS.
	validJWS := signFixture(t, leafKey, []*x509.Certificate{leaf, intermediate, root}, "ES256", map[string]any{"hello": "world"})
	decoded, err := DecodeAndVerifyJWS(validJWS, root.Raw, now)
	if err != nil || !strings.Contains(string(decoded), `"hello":"world"`) {
		t.Fatalf("DecodeAndVerifyJWS failed on valid 3-cert chain: err=%v payload=%s", err, decoded)
	}

	const bundle = "dev.molecule.v2"
	provider, err := New(Config{BundleID: bundle})
	if err != nil {
		t.Fatal(err)
	}
	provider.verifyJWS = func(payload string, at time.Time) ([]byte, error) { return verifySigned(payload, root, at) }

	// V1 TEST and CONSUMPTION_REQUEST are ignored cleanly without receipt lookup.
	for _, legacyType := range []string{"TEST", "CONSUMPTION_REQUEST"} {
		n, err := provider.VerifyNotification(t.Context(), nil, []byte(fmt.Sprintf(`{"notification_type":%q}`, legacyType)), now)
		if err != nil || n.ID != "" {
			t.Fatalf("v1 %s should be ignored, got n=%+v err=%v", legacyType, n, err)
		}
	}

	chain := []*x509.Certificate{leaf, intermediate, root}
	// V2 CONSUMPTION_REQUEST without signedTransactionInfo is ignored cleanly.
	consumptionOuter := signFixture(t, leafKey, chain, "ES256", map[string]any{
		"notificationUUID": "uuid-cr",
		"notificationType": "CONSUMPTION_REQUEST",
		"signedDate":       now.UnixMilli(),
		"data":             map[string]any{"bundleId": bundle, "environment": "Production"},
	})
	if n, err := provider.VerifyNotification(t.Context(), nil, []byte(fmt.Sprintf(`{"signedPayload":%q}`, consumptionOuter)), now); err != nil || n.ID != "" {
		t.Fatalf("v2 CONSUMPTION_REQUEST should be ignored, got n=%+v err=%v", n, err)
	}

	// V2 fallback to transactionId when originalTransactionId is absent + minimal signedRenewalInfo.
	txnFallback := signFixture(t, leafKey, chain, "ES256", map[string]any{
		"transactionId": "tx-only-1",
		"productId":     "pro-monthly",
		"bundleId":      bundle,
		"environment":   "Production",
		"expiresDate":   now.Add(time.Hour).UnixMilli(),
	})
	minimalRenewal := signFixture(t, leafKey, chain, "ES256", map[string]any{"autoRenewStatus": 1})
	outerFallback := signFixture(t, leafKey, chain, "ES256", map[string]any{
		"notificationUUID": "uuid-fallback",
		"notificationType": "DID_RENEW",
		"signedDate":       now.UnixMilli(),
		"data": map[string]any{
			"bundleId":              bundle,
			"environment":           "Production",
			"signedTransactionInfo": txnFallback,
			"signedRenewalInfo":     minimalRenewal,
		},
	})
	n, err := provider.VerifyNotification(t.Context(), nil, []byte(fmt.Sprintf(`{"signedPayload":%q}`, outerFallback)), now)
	if err != nil || n.TransactionID != "tx-only-1" || !n.AutoRenews || n.Revoked {
		t.Fatalf("v2 fallback transaction/minimal renewal failed: n=%+v err=%v", n, err)
	}

	// V2 EXPIRED with future expiresDate is ignored (matches TS notificationV2 consistency guard).
	futureExpiredOuter := signFixture(t, leafKey, chain, "ES256", map[string]any{
		"notificationUUID": "uuid-expired-future",
		"notificationType": "EXPIRED",
		"signedDate":       now.UnixMilli(),
		"data": map[string]any{
			"bundleId":              bundle,
			"environment":           "Production",
			"signedTransactionInfo": txnFallback,
		},
	})
	if n, err := provider.VerifyNotification(t.Context(), nil, []byte(fmt.Sprintf(`{"signedPayload":%q}`, futureExpiredOuter)), now); err != nil || n.ID != "" {
		t.Fatalf("v2 EXPIRED with future expiry should be ignored, got n=%+v err=%v", n, err)
	}

	// V2 DID_RENEW with past expiresDate is ignored.
	pastTxn := signFixture(t, leafKey, chain, "ES256", map[string]any{
		"originalTransactionId": "orig-past",
		"productId":             "pro-monthly",
		"bundleId":              bundle,
		"environment":           "Production",
		"expiresDate":           now.Add(-time.Minute).UnixMilli(),
	})
	pastRenewOuter := signFixture(t, leafKey, chain, "ES256", map[string]any{
		"notificationUUID": "uuid-renew-past",
		"notificationType": "DID_RENEW",
		"signedDate":       now.UnixMilli(),
		"data": map[string]any{
			"bundleId":              bundle,
			"environment":           "Production",
			"signedTransactionInfo": pastTxn,
		},
	})
	if n, err := provider.VerifyNotification(t.Context(), nil, []byte(fmt.Sprintf(`{"signedPayload":%q}`, pastRenewOuter)), now); err != nil || n.ID != "" {
		t.Fatalf("v2 DID_RENEW with past expiry should be ignored, got n=%+v err=%v", n, err)
	}
}
