package entitlements

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestPlanCacheExpiryAndInvalidation(t *testing.T) {
	start := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	var timeNano atomic.Int64
	timeNano.Store(start.UnixNano())
	now := func() time.Time { return time.Unix(0, timeNano.Load()) }
	var loads atomic.Int32
	expires := start.Add(time.Minute)
	cache, err := NewPlanCache(func(_ context.Context, user string) (StoredPlan, bool, error) {
		loads.Add(1)
		if user == "go-bad" {
			return StoredPlan{}, false, errors.New("test backend unavailable")
		}
		return StoredPlan{PlanKey: "go-paid", ExpiresAt: expires, Anonymous: user == "go-anonymous"}, true, nil
	}, CacheConfig{Capacity: 2, Clock: now})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if value, err := cache.Resolve(t.Context(), "go-user"); err != nil || value.PlanKey != "go-paid" || !value.ExpiresAt.Equal(expires) {
			t.Fatal("plan did not report its effective key and stored expiry")
		}
	}
	if loads.Load() != 1 {
		t.Fatal("warm reads reloaded unexpired entitlement")
	}
	timeNano.Store(expires.UnixNano())
	if state, err := cache.Resolve(t.Context(), "go-user"); err != nil || state.PlanKey != "" || !state.ExpiresAt.Equal(expires) {
		t.Fatal("plan remained elevated past expiry inside the cache window")
	}
	if state, err := cache.Resolve(t.Context(), "go-anonymous"); err != nil || state.PlanKey != "anonymous" || !state.ExpiresAt.IsZero() {
		t.Fatal("the anonymous tier was not resolved separately")
	}
	if _, err := cache.Resolve(t.Context(), "go-bad"); err == nil || cache.Size() != 2 {
		t.Fatal("a backend failure was cached or treated as active")
	}
	cache.Invalidate("go-user")
	if cache.Size() != 1 {
		t.Fatal("user cache invalidation affected an unrelated account")
	}
	timeNano.Store(start.Add(time.Hour).UnixNano())
	cache.Sweep()
	if cache.Size() != 0 {
		t.Fatal("expired state survived the sweep")
	}
}

func TestPlanCacheInvalidationDuringLoad(t *testing.T) {
	var invocation atomic.Int32
	started, resume := make(chan struct{}), make(chan struct{})
	cache, err := NewPlanCache(func(_ context.Context, _ string) (StoredPlan, bool, error) {
		if invocation.Add(1) == 1 {
			close(started)
			<-resume
			return StoredPlan{PlanKey: "go-stale"}, true, nil
		}
		return StoredPlan{}, true, nil
	}, CacheConfig{})
	if err != nil {
		t.Fatal(err)
	}
	result := make(chan PlanState, 1)
	go func() {
		value, err := cache.Resolve(t.Context(), "go-buyer")
		if err != nil {
			t.Error("the updated tier could not be resolved")
		}
		result <- value
	}()
	<-started
	cache.Invalidate("go-buyer")
	close(resume)
	if got := <-result; got.PlanKey != "" || invocation.Load() != 2 {
		t.Fatal("a stale in-flight read repopulated a revoked tier")
	}
}

func TestEntitlementGates(t *testing.T) {
	type limits map[string]int64
	free := Tier[limits]{Category: "free", Name: "Free", Limits: limits{"go-items": 2}}
	premium := Tier[limits]{PlanKey: "go-paid", Category: "pro", Name: "Pro", Limits: limits{"go-items": 4}}
	registry, err := DefineTiers(Config[limits]{Tiers: []Tier[limits]{free, premium}, CategoryOrder: []string{"free", "pro"}, CloneLimits: maps.Clone[limits]})
	if err != nil {
		t.Fatal(err)
	}
	free.Limits["go-items"] = Unlimited
	copy := registry.Find("unrecognized")
	copy.Limits["go-items"] = Unlimited
	if registry.Default().Limits["go-items"] != 2 || registry.All()[1].PlanKey != "go-paid" {
		t.Fatal("registry leaked mutable limits or lost the declared tier ordering")
	}
	if _, err := DefineTiers(Config[limits]{Tiers: []Tier[limits]{free, premium}, CategoryOrder: []string{"free"}}); err == nil {
		t.Fatal("an undefined tier category was accepted")
	}
	cache, err := NewPlanCache(func(_ context.Context, user string) (StoredPlan, bool, error) {
		if user == "go-paid-user" {
			return StoredPlan{PlanKey: "go-paid"}, true, nil
		}
		return StoredPlan{}, true, nil
	}, CacheConfig{})
	if err != nil {
		t.Fatal(err)
	}
	var application, independent bond.Registry
	subject := func(r *http.Request) string { return r.Header.Get("X-Go-Test-Subject") }
	if _, err = NewBoundGate[limits](&application, subject); !errors.Is(err, ErrProvider) {
		t.Fatal("missing typed entitlement provider was not reported")
	}
	if err = SetProvider(&application, registry); err != nil || !HasProvider[limits](&application) || HasProvider[int](&application) || HasProvider[limits](&independent) {
		t.Fatal("entitlement limits did not stay scoped to their application and type")
	}
	if _, err = NewBoundGate[limits](&application, subject); !errors.Is(err, ErrPlanCache) {
		t.Fatal("missing plan cache was not reported")
	}
	if err = SetPlanCache(&application, cache); err != nil {
		t.Fatal(err)
	}
	gate, err := NewBoundGate[limits](&application, subject)
	if err != nil {
		t.Fatal(err)
	}
	message := "go-custom-upgrade"
	payload, err := BuildLimitError(registry, LimitErrorOptions[limits]{LimitType: "go-items", Category: "free", CurrentLimit: 2, RetryAfter: 3,
		ResolveUpgradedLimit: func(value limits) int64 { return value["go-items"] }, Message: &message})
	if err != nil || payload.Error != message || payload.RetryAfter != 3 || payload.UpgradedLimit == nil || *payload.UpgradedLimit != 4 || payload.UpgradeTier == nil || *payload.UpgradeTier != "pro" {
		t.Fatal("public limit error lost its configured message, retry, or upgrade details")
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	call := func(handler http.Handler, user string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/go-entitled", nil)
		r.Header.Set("X-Go-Test-Subject", user)
		handler.ServeHTTP(w, r)
		return w
	}
	minimum, err := gate.RequireAtLeast("pro")
	if err != nil {
		t.Fatal(err)
	}
	categories, err := gate.RequireCategory("pro")
	if err != nil {
		t.Fatal(err)
	}
	for _, middleware := range []func(http.Handler) http.Handler{minimum, categories} {
		h := middleware(next)
		if call(h, "").Code != 401 || call(h, "go-free-user").Code != 403 || call(h, "go-paid-user").Code != 204 {
			t.Fatal("tier gate did not enforce authentication and category")
		}
	}
	var uses atomic.Int64
	quota, err := gate.EnforceLimit(Limit[limits]{Type: "go-items", Status: 429, Get: func(limits limits) int64 { return limits["go-items"] },
		Admit: func(_ *http.Request, _ string, limit int64) (Admission, error) {
			for {
				current := uses.Load()
				if current >= limit {
					return Admission{RetryAfter: 30}, nil
				}
				if uses.CompareAndSwap(current, current+1) {
					return Admission{Allowed: true}, nil
				}
			}
		}})
	if err != nil {
		t.Fatal(err)
	}
	limited := quota(next)
	var wg sync.WaitGroup
	var allowed atomic.Int32
	for range 8 {
		wg.Go(func() {
			result := call(limited, "go-free-user")
			if result.Code == 204 {
				allowed.Add(1)
				return
			}
			var details LimitError
			if result.Code != 429 || json.Unmarshal(result.Body.Bytes(), &details) != nil || result.Header().Get("Retry-After") != "30" ||
				details.UpgradeTier == nil || *details.UpgradeTier != "pro" || details.UpgradedLimit == nil || *details.UpgradedLimit != 4 {
				t.Error("limited requests did not return the configured upgrade prompt")
			}
		})
	}
	wg.Wait()
	if allowed.Load() != 2 || uses.Load() != 2 {
		t.Fatal("parallel requests exceeded the tier's reserved usage cap")
	}
}
