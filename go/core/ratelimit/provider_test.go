package ratelimit_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ratelimit/memory"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestRateLimitProviderAndMiddlewareContract(t *testing.T) {
	var registry, unrelated bond.Registry
	const key = "go-peer"
	if _, err := ratelimit.Check(t.Context(), &registry, key); !errors.Is(err, ratelimit.ErrUnbonded) {
		t.Fatalf("missing rate limit provider returned the wrong error: %v", err)
	}
	clock := time.Unix(1800000000, 125000000).UTC()
	provider, err := memory.New(memory.Config{Clock: func() time.Time { return clock }})
	if err != nil {
		t.Fatal(err)
	}
	if err := ratelimit.SetProvider(&registry, provider); err != nil || !ratelimit.HasProvider(&registry) || ratelimit.HasProvider(&unrelated) {
		t.Fatalf("rate limit provider was not isolated per registry: %v", err)
	}
	limits := ratelimit.Options{Limits: ratelimit.Limits{Max: 2, Window: time.Minute}, KeyPrefix: "go-global-"}
	if err := ratelimit.Configure(&registry, limits); err != nil {
		t.Fatal(err)
	}
	if before, err := ratelimit.Check(t.Context(), &registry, key); err != nil || before.Total != 2 || before.Remaining != 2 {
		t.Fatalf("read-only rate limit check did not honor configuration: %v", err)
	}
	if decision, err := ratelimit.Consume(t.Context(), &registry, key, 2, ratelimit.Override{}); err != nil || !decision.Allowed || decision.Remaining != 0 {
		t.Fatalf("configured rate limit budget was not consumed: %v", err)
	}
	if err := ratelimit.Refund(t.Context(), &registry, key, 1); err != nil {
		t.Fatal(err)
	}
	if remaining, err := ratelimit.GetRemaining(t.Context(), &registry, key); err != nil || remaining != 1 {
		t.Fatalf("refund did not restore the requested token: %v", err)
	}
	if err := ratelimit.Reset(t.Context(), &registry, key); err != nil {
		t.Fatal(err)
	}
	maximum := int64(1)
	middleware, err := ratelimit.CreateMiddleware(&registry, ratelimit.MiddlewareOptions{
		Override: ratelimit.Override{Max: &maximum}, KeyPrefix: "go-http-", SkipSuccessfulRequests: true,
		Key: func(*http.Request) string { return key },
	})
	if err != nil {
		t.Fatal(err)
	}
	status := http.StatusNoContent
	handler := middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
	deliver := func(expected int) *httptest.ResponseRecorder {
		t.Helper()
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/go-fixture", nil))
		if response.Code != expected || response.Header().Get("RateLimit-Limit") != "1" {
			t.Fatalf("rate limited route returned %d or wrong limit, want %d", response.Code, expected)
		}
		return response
	}
	deliver(http.StatusNoContent)
	status = http.StatusBadRequest
	deliver(http.StatusBadRequest)
	if denied := deliver(http.StatusTooManyRequests); denied.Header().Get("Retry-After") != "60" || denied.Header().Get("RateLimit-Remaining") != "0" {
		t.Fatal("limited request lost its retry interval or remaining budget")
	}
	if result, err := ratelimit.Check(t.Context(), &registry, key); err != nil || result.Total != 2 || result.Remaining != 2 {
		t.Fatalf("per-route rate limit mutated unrelated provider configuration: %v", err)
	}
}
