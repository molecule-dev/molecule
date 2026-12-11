package billingroutes_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/payments/capture"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/middleware/billingroutes"
)

func TestBillingRoutesLocalCaptureLoopbackAndExternalStrictness(t *testing.T) {
	t.Setenv("NODE_ENV", "development")

	monthly := int64(1500)
	tiers, err := billingroutes.DefineTiers(
		billingroutes.Tier{ID: "free", Name: "Free"},
		billingroutes.Tier{ID: "pro", Name: "Pro", StripePriceID: "price_pro_monthly", PriceMonthly: &monthly},
	)
	if err != nil {
		t.Fatal(err)
	}

	newCaptureHandler := func(t *testing.T, redirectCfg payments.RedirectConfig, allowLocal bool) (http.Handler, *capture.Provider) {
		t.Helper()
		var redirects payments.Redirects
		if redirectCfg != (payments.RedirectConfig{}) {
			var err error
			redirects, err = payments.NewRedirects(redirectCfg)
			if err != nil {
				t.Fatal(err)
			}
		}
		capProvider, err := capture.New(capture.Config{Redirects: redirects})
		if err != nil {
			t.Fatal(err)
		}
		h, err := billingroutes.New(billingroutes.Config{
			Tiers:              tiers,
			ProviderName:       "stripe",
			Redirects:          redirects,
			AllowLocalCheckout: allowLocal,
			ResolveUser:        func(*http.Request) string { return "u-capture-1" },
			Provider: &billingroutes.Provider{
				UpdateSubscription: func(ctx context.Context, user, price string) (billingroutes.SubscriptionUpdate, error) {
					hosted, err := capProvider.CreateCheckout(ctx, payments.Checkout{
						PriceID:     price,
						ReferenceID: user,
						Quantity:    1,
					})
					return billingroutes.SubscriptionUpdate{CheckoutURL: hosted.URL}, err
				},
				Portal: func(ctx context.Context, user, returnURL string) (string, error) {
					snap := capProvider.Snapshot()
					if len(snap.Customers) == 0 {
						return "", capture.ErrNotFound
					}
					session, err := capProvider.Portal(ctx, snap.Customers[0].ID, returnURL)
					return session.URL, err
				},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		return h, capProvider
	}

	// 1. Local-dev capture checkout with http://localhost:3000 succeeds.
	localhostHandler, _ := newCaptureHandler(t, payments.RedirectConfig{LocalDevelopment: true}, false)
	rec := httptest.NewRecorder()
	localhostHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/checkout", strings.NewReader(`{"priceId":"price_pro_monthly"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("localhost capture checkout failed: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		CheckoutURL string `json:"checkoutUrl"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || !strings.HasPrefix(out.CheckoutURL, "http://localhost:3000/plan-updated?") || !strings.Contains(out.CheckoutURL, "sessionId=cs_capture_") {
		t.Fatalf("unexpected localhost capture checkout URL: %q (%v)", out.CheckoutURL, err)
	}

	// Portal on the same local-dev loopback origin also succeeds.
	rec = httptest.NewRecorder()
	localhostHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/portal", strings.NewReader(`{"returnPath":"/billing"}`)))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"url":"http://localhost:3000/billing"`) {
		t.Fatalf("localhost capture portal failed: %d %s", rec.Code, rec.Body.String())
	}

	// 2. Local-dev capture checkout with http://127.0.0.1:4173 succeeds.
	ipHandler, _ := newCaptureHandler(t, payments.RedirectConfig{AppOrigin: "http://127.0.0.1:4173"}, false)
	rec = httptest.NewRecorder()
	ipHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/checkout", strings.NewReader(`{"priceId":"price_pro_monthly"}`)))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"checkoutUrl":"http://127.0.0.1:4173/plan-updated?`) {
		t.Fatalf("127.0.0.1 capture checkout failed: %d %s", rec.Code, rec.Body.String())
	}

	// 3. Explicit AllowLocalCheckout permits loopback URLs even without Redirects, but still rejects non-loopback HTTP.
	for _, tc := range []struct {
		name       string
		target     string
		wantStatus int
	}{
		{"localhost-http", "http://localhost:5173/plan-updated?sessionId=cs_1", http.StatusOK},
		{"ipv4-loopback-http", "http://127.0.0.1:5173/plan-updated?sessionId=cs_1", http.StatusOK},
		{"ipv6-loopback-http", "http://[::1]:5173/plan-updated?sessionId=cs_1", http.StatusOK},
		{"non-loopback-http-rejected", "http://evil.example/plan-updated", http.StatusBadGateway},
		{"javascript-scheme-rejected", "javascript:alert(1)", http.StatusBadGateway},
	} {
		t.Run("AllowLocalCheckout/"+tc.name, func(t *testing.T) {
			h, err := billingroutes.New(billingroutes.Config{
				Tiers:              tiers,
				AllowLocalCheckout: true,
				ResolveUser:        func(*http.Request) string { return "u-1" },
				Provider: &billingroutes.Provider{
					UpdateSubscription: func(context.Context, string, string) (billingroutes.SubscriptionUpdate, error) {
						return billingroutes.SubscriptionUpdate{CheckoutURL: tc.target}, nil
					},
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/checkout", strings.NewReader(`{"priceId":"price_pro_monthly"}`)))
			if w.Code != tc.wantStatus {
				t.Fatalf("%s: got %d (%s), want %d", tc.name, w.Code, w.Body.String(), tc.wantStatus)
			}
		})
	}

	// 4. External payment provider keeps strict HTTPS + non-loopback validation.
	extRedirects, err := payments.NewRedirects(payments.RedirectConfig{AppOrigin: "https://app.example.test"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name       string
		target     string
		wantStatus int
	}{
		{"valid-https", "https://checkout.stripe.com/c/pay/cs_live_1", http.StatusOK},
		{"http-external", "http://checkout.stripe.com/c/pay/cs_live_1", http.StatusBadGateway},
		{"http-localhost", "http://localhost:3000/plan-updated", http.StatusBadGateway},
		{"http-127", "http://127.0.0.1:3000/plan-updated", http.StatusBadGateway},
		{"https-localhost", "https://localhost:3000/plan-updated", http.StatusBadGateway},
		{"https-127", "https://127.0.0.1:3000/plan-updated", http.StatusBadGateway},
		{"https-userinfo", "https://user:pass@checkout.stripe.com/c/pay", http.StatusBadGateway},
	} {
		t.Run("ExternalProvider/"+tc.name, func(t *testing.T) {
			h, err := billingroutes.New(billingroutes.Config{
				Tiers:       tiers,
				Redirects:   extRedirects,
				ResolveUser: func(*http.Request) string { return "u-1" },
				Provider: &billingroutes.Provider{
					UpdateSubscription: func(context.Context, string, string) (billingroutes.SubscriptionUpdate, error) {
						return billingroutes.SubscriptionUpdate{CheckoutURL: tc.target}, nil
					},
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/checkout", strings.NewReader(`{"priceId":"price_pro_monthly"}`)))
			if w.Code != tc.wantStatus {
				t.Fatalf("%s: got %d (%s), want %d", tc.name, w.Code, w.Body.String(), tc.wantStatus)
			}
		})
	}

	// 5. Mismatched loopback port without AllowLocalCheckout is rejected even in dev.
	localRedirects, err := payments.NewRedirects(payments.RedirectConfig{LocalDevelopment: true})
	if err != nil {
		t.Fatal(err)
	}
	mismatchHandler, err := billingroutes.New(billingroutes.Config{
		Tiers:       tiers,
		Redirects:   localRedirects,
		ResolveUser: func(*http.Request) string { return "u-1" },
		Provider: &billingroutes.Provider{
			UpdateSubscription: func(context.Context, string, string) (billingroutes.SubscriptionUpdate, error) {
				return billingroutes.SubscriptionUpdate{CheckoutURL: "http://localhost:9999/hijack"}, nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	mismatchHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/checkout", strings.NewReader(`{"priceId":"price_pro_monthly"}`)))
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("mismatched loopback port was accepted: %d %s", rec.Code, rec.Body.String())
	}

	// 6. NODE_ENV=production rejects loopback HTTP even when AllowLocalCheckout or loopback Redirects is set.
	t.Run("ProductionRejectsLoopback", func(t *testing.T) {
		t.Setenv("NODE_ENV", "production")
		prodHandler, err := billingroutes.New(billingroutes.Config{
			Tiers:              tiers,
			Redirects:          localRedirects,
			AllowLocalCheckout: true,
			ResolveUser:        func(*http.Request) string { return "u-1" },
			Provider: &billingroutes.Provider{
				UpdateSubscription: func(context.Context, string, string) (billingroutes.SubscriptionUpdate, error) {
					return billingroutes.SubscriptionUpdate{CheckoutURL: "http://localhost:3000/plan-updated?sessionId=cs_1"}, nil
				},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		prodHandler.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/checkout", strings.NewReader(`{"priceId":"price_pro_monthly"}`)))
		if w.Code != http.StatusBadGateway {
			t.Fatalf("production accepted loopback checkout URL: %d %s", w.Code, w.Body.String())
		}
	})
}
