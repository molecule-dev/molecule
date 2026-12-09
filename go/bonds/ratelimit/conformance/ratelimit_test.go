package conformance_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ratelimit/memory"
	"github.com/molecule-dev/molecule/go/bonds/ratelimit/redis"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestMemoryAdmissionAndRefund(t *testing.T) {
	now := time.Now().Truncate(time.Millisecond)
	limiter, err := memory.New(memory.Config{Options: ratelimit.Options{Limits: ratelimit.Limits{Window: time.Second, Max: 3}}, Capacity: 2,
		Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if state, err := limiter.Check(ctx, "go-one"); err != nil || !state.Allowed || state.Remaining != 3 {
		t.Fatal("reading a new bucket consumed a token")
	}
	first := consume(t, limiter, "go-one", 2)
	second := consume(t, limiter, "go-one", 1)
	if !first.Allowed || !second.Allowed || second.Remaining != 0 || !second.ResetAt.Equal(now.Add(time.Second)) {
		t.Fatal("fixed-window accounting produced an unexpected allowance")
	}
	if denied := consume(t, limiter, "go-one", 1); denied.Allowed || denied.RetryAfter != 1 {
		t.Fatal("saturated bucket was allowed")
	}
	if err := limiter.Refund(ctx, "go-one", 1); err != nil {
		t.Fatal(err)
	}
	if err := second.Refund(ctx); err != nil {
		t.Fatal(err)
	}
	if remaining, err := limiter.GetRemaining(ctx, "go-one"); err != nil || remaining != 1 {
		t.Fatal("a specific refund credited another admission")
	}
	later := consume(t, limiter, "go-two", 1)
	if !later.Allowed || consume(t, limiter, "go-three", 1).Allowed {
		t.Fatal("memory bucket cap did not protect active limits")
	}
	now = now.Add(time.Second)
	if current := consume(t, limiter, "go-one", 3); !current.Allowed || current.Remaining != 0 {
		t.Fatal("expired buckets did not release capacity")
	}
	if err := first.Refund(ctx); err != nil {
		t.Fatal(err)
	}
	if remaining, err := limiter.GetRemaining(ctx, "go-one"); err != nil || remaining != 0 {
		t.Fatal("old refund credited a new window")
	}
	higher := int64(4)
	decision, err := limiter.Consume(ctx, "go-one", 1, ratelimit.Override{Max: &higher})
	if err != nil || !decision.Allowed || decision.Total != 4 {
		t.Fatal("per-call limit override was ignored")
	}
	if state, err := limiter.Check(ctx, "go-one"); err != nil || state.Allowed || state.Total != 3 {
		t.Fatal("per-call override changed the provider defaults")
	}
	if _, err := limiter.Consume(ctx, "go-one", 0, ratelimit.Override{}); err == nil {
		t.Fatal("nonpositive admission cost was accepted")
	}
}

func TestMemoryWindowReconfigurationAndRefund(t *testing.T) {
	now := time.Unix(1796760000, 0)
	ctx := t.Context()
	options := ratelimit.Options{Limits: ratelimit.Limits{Window: time.Second, Max: 3}, KeyPrefix: "go-rates"}
	limiter, err := memory.New(memory.Config{Options: options, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	if admission := consume(t, limiter, "go-configured", 2); !admission.Allowed {
		t.Fatal("the initial admission did not consume its budget")
	}
	now = now.Add(1500 * time.Millisecond)
	longer := options
	longer.Window = 3 * time.Second
	if err := limiter.Configure(longer); err != nil {
		t.Fatal(err)
	}
	if got, err := limiter.GetRemaining(ctx, "go-configured"); err != nil || got != 1 {
		t.Fatal("extending the configured window forgot admissions it now covers")
	}
	invalid := longer
	invalid.Max = -1
	if err := limiter.Configure(invalid); err == nil {
		t.Fatal("the limiter accepted a negative threshold")
	}
	if got, err := limiter.Check(ctx, "go-configured"); err != nil || got.Total != 3 || !got.ResetAt.Equal(now.Add(1500*time.Millisecond)) {
		t.Fatal("failed reconfiguration changed the effective window")
	}
	if err := limiter.Configure(options); err != nil {
		t.Fatal(err)
	}
	override := ratelimit.Override{Window: 3 * time.Second}
	first, err := limiter.Consume(ctx, "go-refund-window", 2, override)
	if err != nil || !first.Allowed {
		t.Fatal("per-call window override was refused")
	}
	now = now.Add(1500 * time.Millisecond)
	if err := limiter.Refund(ctx, "go-refund-window", 1); err != nil {
		t.Fatal(err)
	}
	if next, err := limiter.Consume(ctx, "go-refund-window", 1, override); err != nil || !next.Allowed || next.Remaining != 0 {
		t.Fatal("a direct refund extended the default window or credited another admission")
	}
	if err := first.Refund(ctx); err != nil {
		t.Fatal(err)
	}
	if next, err := limiter.Consume(ctx, "go-refund-window", 1, override); err != nil || !next.Allowed || next.Remaining != 1 {
		t.Fatal("the admission's own refund did not retain its separately configured deadline")
	}
}

func TestRateLimitHTTPProtocol(t *testing.T) {
	limiter, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	maximum := int64(1)
	wrap, err := ratelimit.Middleware(limiter, ratelimit.MiddlewareOptions{
		Override: ratelimit.Override{Max: &maximum}, SkipFailedRequests: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	handler := wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go-rejected" {
			w.WriteHeader(422)
			return
		}
		w.WriteHeader(201)
	}))
	request := func(path, spoofed string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("X-Forwarded-For", spoofed)
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, r)
		return result
	}
	if response := request("/go-rejected", "127.0.0.1"); response.Code != 422 {
		t.Fatal("rate-limit middleware changed a failed response")
	}
	if response := request("/go-success", "127.0.0.2"); response.Code != 201 || response.Header().Get("RateLimit-Limit") != "1" ||
		response.Header().Get("RateLimit-Remaining") != "0" || response.Header().Get("RateLimit-Reset") == "" {
		t.Fatal("failed requests were not refunded or headers did not match")
	}
	if response := request("/go-success", "127.0.0.3"); response.Code != 429 ||
		response.Body.String() != `{"error":"Too many requests. Please try again later."}` || response.Header().Get("Retry-After") == "" {
		t.Fatal("HTTP denial shape changed or spoofed forwarding bypassed the limit")
	}
}

func TestRedisSlidingWindowLive(t *testing.T) {
	raw := os.Getenv("REDIS_URL")
	if raw == "" {
		t.Skip("set REDIS_URL for the live Redis contract")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	options := ratelimit.Options{Limits: ratelimit.Limits{Window: 5 * time.Second, Max: 20}}
	namespace := "go-ratelimit-" + uuid.New()
	first, err := redis.Open(ctx, redis.Config{URL: raw, Namespace: namespace, Options: options})
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	second, err := redis.Open(ctx, redis.Config{URL: raw, Namespace: namespace, Options: options})
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	defer first.Reset(ctx, "go-concurrent")
	defer first.Reset(ctx, "go-refund")
	defer first.Reset(ctx, "go-expiry")

	var wg sync.WaitGroup
	var allowed atomic.Int32
	for i := range 100 {
		wg.Go(func() {
			provider := first
			if i%2 == 0 {
				provider = second
			}
			result, err := provider.Consume(ctx, "go-concurrent", 1, ratelimit.Override{})
			if err != nil || result.Degraded {
				t.Error("Redis refused to process an atomic admission")
			}
			if result.Allowed {
				allowed.Add(1)
			}
		})
	}
	wg.Wait()
	if allowed.Load() != 20 {
		t.Fatalf("concurrent providers admitted %d requests, want 20", allowed.Load())
	}
	two := consume(t, first, "go-refund", 2)
	one := consume(t, second, "go-refund", 1)
	if err := errors.Join(two.Refund(ctx), two.Refund(ctx)); err != nil {
		t.Fatal("redis admission refund failed")
	}
	if remaining, err := first.GetRemaining(ctx, "go-refund"); err != nil || remaining != 19 {
		t.Fatal("idempotent refund did not preserve the other request's token")
	}
	if err := one.Refund(ctx); err != nil {
		t.Fatal(err)
	}
	if err := first.Configure(ratelimit.Options{Limits: ratelimit.Limits{Window: 70 * time.Millisecond, Max: 1}}); err != nil {
		t.Fatal(err)
	}
	previous := consume(t, first, "go-expiry", 1)
	var current ratelimit.Result
	for range 50 {
		current = consume(t, first, "go-expiry", 1)
		if current.Allowed {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !previous.Allowed || !current.Allowed || current.ResetAt.Before(previous.ResetAt) {
		t.Fatal("Redis did not expire an old bucket")
	}
	if err := previous.Refund(ctx); err != nil {
		t.Fatal(err)
	}
	if remaining, err := first.GetRemaining(ctx, "go-expiry"); err != nil || remaining != 0 {
		t.Fatal("previous-window refund removed a later Redis token")
	}

	for _, mode := range []bool{false, true} {
		var observed atomic.Bool
		unavailable, err := redis.Open(ctx, redis.Config{URL: raw, Namespace: namespace, FailOpen: mode,
			Observe: func(operation string, err error) { observed.Store(operation == "consume" && err != nil) },
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := unavailable.Close(); err != nil {
			t.Fatal(err)
		}
		result, err := unavailable.Consume(ctx, "go-outage", 1, ratelimit.Override{})
		if err != nil || !result.Degraded || result.Allowed != mode || !observed.Load() {
			t.Fatal("Redis apply failure policy did not match the configured mode")
		}
	}
}

func TestRedisFailurePoliciesLive(t *testing.T) {
	raw := os.Getenv("REDIS_URL")
	if raw == "" {
		t.Skip("set REDIS_URL for the live Redis contract")
	}
	for _, test := range []struct {
		name, environment string
		mode              redis.FailMode
		allowed           bool
	}{
		{"default-closed", "", "", false},
		{"environment-open", "open", "", true},
		{"explicit-closed", "open", redis.ModeClosed, false},
		{"invalid-environment", "go-invalid", "", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("REDIS_RATE_LIMIT_FAIL_MODE", test.environment)
			ctx := t.Context()
			var operations []string
			provider, err := redis.Open(ctx, redis.Config{URL: raw, Namespace: "go-policy-" + uuid.New(), FailMode: test.mode,
				Observe: func(operation string, err error) {
					if err == nil || err.Error() != "rate limit redis: backend operation failed" {
						t.Error("the degradation observer received raw connection details")
					}
					operations = append(operations, operation)
				}})
			if err != nil {
				t.Fatal(err)
			}
			if err := provider.Close(); err != nil {
				t.Fatal(err)
			}
			state, err := provider.Check(ctx, "go-check")
			if err != nil || !state.Degraded || state.Allowed != test.allowed {
				t.Fatal("read-only inspection did not apply the configured failure policy")
			}
			state, err = provider.Consume(ctx, "go-consume", 1, ratelimit.Override{})
			if err != nil || !state.Degraded || state.Allowed != test.allowed {
				t.Fatal("atomic admission did not apply the configured failure policy")
			}
			remaining, err := provider.GetRemaining(ctx, "go-remaining")
			if err != nil || (remaining > 0) != test.allowed {
				t.Fatal("remaining capacity disagreed with the current failure policy")
			}
			if err := provider.Refund(ctx, "go-refund", 1); err != nil {
				t.Fatal("a failed direct refund should leave the token charged without failing the request")
			}
			if err := provider.Reset(ctx, "go-reset"); err == nil {
				t.Fatal("a failed explicit reset was reported as successful")
			}
			if !slices.Equal(operations, []string{"check", "consume", "getRemaining", "refund", "reset"}) {
				t.Fatalf("failure telemetry did not identify each failed operation: %v", operations)
			}
		})
	}
}

func TestRedisConfigurationDoesNotExposeCredentials(t *testing.T) {
	config := redis.Config{URL: "redis://127.0.0.1:1", Password: "go-synthetic-password"}
	// A failed connection would make construction fail if this API probed early.
	provider, err := redis.New(config)
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	encoded, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	for _, rendered := range []string{string(encoded), fmt.Sprintf("%+v %#v", config, config), fmt.Sprintf("%+v %#v", provider, provider)} {
		if strings.Contains(rendered, config.URL) || strings.Contains(rendered, config.Password) {
			t.Fatal("Redis settings exposed private credentials or connection details")
		}
	}
}

func consume(t *testing.T, provider ratelimit.Provider, key string, cost int64) ratelimit.Result {
	t.Helper()
	result, err := provider.Consume(t.Context(), key, cost, ratelimit.Override{})
	if err != nil || result.Degraded {
		t.Fatal("could not consume an admission")
	}
	return result
}
