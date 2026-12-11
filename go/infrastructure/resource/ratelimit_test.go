package resource_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ratelimit/memory"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
)

type routeLog struct{ warnings int }

func (l *routeLog) Log(_ context.Context, level logger.Level, _ string, _ ...logger.Field) {
	if level == logger.Warn {
		l.warnings++
	}
}

func TestStructuredResourceRateLimit(t *testing.T) {
	registry := new(bond.Registry)
	log := new(routeLog)
	type userKey struct{}
	actor := func(r *http.Request) string {
		id, _ := r.Context().Value(userKey{}).(string)
		return id
	}
	route, err := resource.RateLimitRoute(registry, "go-entries", actor, log)
	if err != nil {
		t.Fatal(err)
	}
	for _, scope := range []string{"go::entries", ":go-entries", "go-entries:", "go: entries"} {
		if _, err := resource.RateLimitRoute(registry, scope, actor, log); err == nil {
			t.Fatal("ambiguous rate-limit scope was accepted")
		}
	}
	handler := route(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	request := func(principal, peer string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/entries", nil)
		r.RemoteAddr = peer
		r = r.WithContext(context.WithValue(r.Context(), userKey{}, principal))
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, r)
		return out
	}
	if request("", "127.0.0.1:10101").Code != 204 || request("", "127.0.0.1:10101").Code != 204 || log.warnings != 1 {
		t.Fatal("missing optional rate limit did not emit one warning and continue")
	}
	provider, err := memory.New(memory.Config{
		Options: ratelimit.Options{Limits: ratelimit.Limits{Max: 1, Window: time.Minute}},
		Clock:   func() time.Time { return time.Unix(1000, 500_000_000) },
	})
	if err != nil || ratelimit.SetProvider(registry, provider) != nil {
		t.Fatal("could not bond the rate-limit fixture")
	}
	if first := request("go-actor", "127.0.0.1:10101"); first.Code != 204 || first.Header().Get("RateLimit-Reset") != "1061" {
		t.Fatal("resource gate did not count the first authenticated request")
	}
	denied := request("go-actor", "127.0.0.2:10202")
	if denied.Code != 429 || denied.Header().Get("RateLimit-Limit") != "1" || denied.Header().Get("Retry-After") != "60" || denied.Body.String() != `{"error":"Too many requests. Please try again later.","errorKey":"rateLimit.error.tooManyRequests"}` {
		t.Fatal("authenticated rate-limit response lost its public status, headers, or error key")
	}
	if request("", "127.0.0.1:10101").Code != 204 || request("", "127.0.0.1:10102").Code != 429 || request("go-second-actor", "127.0.0.1:10103").Code != 204 {
		t.Fatal("rate-limit buckets did not isolate direct peers and authenticated actors")
	}
	nested, err := resource.RateLimitRoute(registry, "go-entries:actor:go-compound", actor, log)
	if err != nil {
		t.Fatal("a documented nested scope was rejected")
	}
	nestedRoute := nested(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	if request("go-compound:actor:go-member", "127.0.0.1:10101").Code != 204 {
		t.Fatal("a scoped principal was denied on its first admission")
	}
	nestedRequest := httptest.NewRequest(http.MethodPost, "/entries", nil)
	nestedRequest = nestedRequest.WithContext(context.WithValue(nestedRequest.Context(), userKey{}, "go-member"))
	out := httptest.NewRecorder()
	nestedRoute.ServeHTTP(out, nestedRequest)
	if out.Code != 204 {
		t.Fatal("a principal with colons consumed a different route scope's admission")
	}
}
