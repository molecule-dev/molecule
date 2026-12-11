package vendorwire_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestVendorWireCredentialsEndpointAndRedaction(t *testing.T) {
	t.Setenv("TEST_VENDOR_KEY", "go-ambient-key")
	if base, key := vendorwire.ScopedAPIKey("", "https://api.example.test/", "", "TEST_VENDOR_KEY", false); base != "https://api.example.test" || key != "go-ambient-key" {
		t.Fatalf("deployment default did not inherit scoped key: %q %q", base, key)
	}
	if _, key := vendorwire.ScopedAPIKey("https://other.example.test", "https://api.example.test", "", "TEST_VENDOR_KEY", false); key != "" {
		t.Fatalf("other endpoint inherited ambient key: %q", key)
	}
	if _, key := vendorwire.ScopedAPIKey("", "https://api.example.test", "", "TEST_VENDOR_KEY", true); key != "" {
		t.Fatalf("custom transport inherited ambient key: %q", key)
	}

	// Plain HTTP is rejected outside loopback; userinfo/query/fragment rejected.
	if _, err := vendorwire.New("http://remote.example.test", 0, nil); err == nil {
		t.Fatal("non-loopback HTTP endpoint was accepted")
	}
	if _, err := vendorwire.New("https://user:pass@api.example.test", 0, nil); err == nil {
		t.Fatal("endpoint with userinfo was accepted")
	}

	// RedactQueryParameter strips userinfo and redacts query parameter case-insensitively.
	redacted := vendorwire.RedactQueryParameter("https://u:p@api.example.test/v1?API_KEY=secret&keep=1", "api_key")
	if redacted != "https://api.example.test/v1?API_KEY=REDACTED&keep=1" {
		t.Fatalf("unexpected redacted URL: %q", redacted)
	}
	if got := vendorwire.RedactQueryParameter("://bad-url", "key"); got != "REDACTED" {
		t.Fatalf("malformed URL was not redacted: %q", got)
	}

	// RetryAfter parses delta seconds, HTTP dates, and rejects invalid/negative values.
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	if d := vendorwire.RetryAfter("2.2", now); d == nil || *d != 3*time.Second {
		t.Fatalf("unexpected fractional RetryAfter: %v", d)
	}
	if d := vendorwire.RetryAfter("Fri, 11 Dec 2026 12:00:05 GMT", now); d == nil || *d != 5*time.Second {
		t.Fatalf("unexpected HTTP-date RetryAfter: %v", d)
	}
	if d := vendorwire.RetryAfter("-5", now); d != nil {
		t.Fatalf("negative RetryAfter should be nil, got %v", d)
	}
	if d := vendorwire.RetryAfter("not-a-date", now); d != nil {
		t.Fatalf("garbage RetryAfter should be nil, got %v", d)
	}
}

func TestVendorWireRetriesEndpointAndRead(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/fixed":
			if r.URL.Query().Get("token") != "v1" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/retry":
			if attempts.Add(1) < 3 {
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/limited":
			w.WriteHeader(http.StatusTooManyRequests)
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer server.Close()

	// Endpoint preserves path and query parameters.
	ep, err := vendorwire.NewEndpointWithoutRedirects(server.URL+"/fixed?token=v1", time.Second, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp, err := ep.Do(t.Context(), httpclient.Request{Method: http.MethodGet}); err != nil || resp.Status != http.StatusOK {
		t.Fatalf("Endpoint.Do failed: %+v %v", resp, err)
	}

	// DoWithRetry retries configured status codes.
	tr, err := vendorwire.NewWithoutRedirects(server.URL, time.Second, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp, err := tr.DoWithRetry(t.Context(), httpclient.Request{Method: http.MethodGet, URL: "/retry"}, http.StatusServiceUnavailable); err != nil || resp.Status != http.StatusOK || attempts.Load() != 3 {
		t.Fatalf("DoWithRetry failed: resp=%+v err=%v attempts=%d", resp, err, attempts.Load())
	}

	// Read maps 429 to limited sentinel and 500 to upstream sentinel.
	errUpstream := errors.New("upstream")
	errLimited := errors.New("limited")
	if _, _, err := vendorwire.Read[map[string]any](t.Context(), tr, "/limited", url.Values{}, nil, errUpstream, errLimited); !errors.Is(err, errLimited) {
		t.Fatalf("Read did not map 429 to limited sentinel: %v", err)
	}
	if _, _, err := vendorwire.Read[map[string]any](t.Context(), tr, "/fail", url.Values{}, nil, errUpstream, errLimited); !errors.Is(err, errUpstream) {
		t.Fatalf("Read did not map 500 to upstream sentinel: %v", err)
	}
}
