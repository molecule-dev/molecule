package schema

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/multitenancy"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func newTenant(t *testing.T, provider *Provider, name string) multitenancy.Tenant {
	t.Helper()
	tenant, err := provider.CreateTenant(t.Context(), multitenancy.CreateTenant{Name: name})
	if err != nil {
		t.Fatal(err)
	}
	return tenant
}

func TestTenantRegistryAndScopeContract(t *testing.T) {
	root := t.Context()
	registry := new(bond.Registry)
	if _, err := multitenancy.GetProvider(registry); !errors.Is(err, multitenancy.ErrUnbonded) || multitenancy.HasProvider(registry) {
		t.Fatal("missing registration silently resolved")
	}
	when := time.Date(2026, time.December, 7, 22, 35, 0, 0, time.UTC)
	provider := New(Config{Clock: func() time.Time { return when }})
	if err := multitenancy.SetProvider(registry, provider); err != nil {
		t.Fatal(err)
	}
	active, err := multitenancy.GetProvider(registry)
	if err != nil || active != provider {
		t.Fatal("active registry did not return the configured provider")
	}
	if err := active.SetTenant(root, "go-missing"); !errors.Is(err, multitenancy.ErrOutsideScope) {
		t.Fatal("setting a tenant outside a scope did not fail")
	}
	initial := json.RawMessage(`{"name":"go-safe"}`)
	tenant, err := provider.CreateTenant(root, multitenancy.CreateTenant{
		Name: "go-tenant-1", Metadata: map[string]json.RawMessage{"plan": initial},
	})
	if err != nil || tenant.ID == "" || tenant.Status != multitenancy.Active || !tenant.CreatedAt.Equal(when) || !tenant.UpdatedAt.Equal(when) {
		t.Fatal("created tenant lost lifecycle information")
	}
	second := newTenant(t, provider, "go-tenant-2")
	initial[0] = 'x'
	tenant.Metadata["plan"][1] = 'x'
	tenants, err := active.ListTenants(root)
	if err != nil || len(tenants) != 2 || tenants[0].ID != tenant.ID || tenants[1].ID != second.ID ||
		string(tenants[0].Metadata["plan"]) != `{"name":"go-safe"}` {
		t.Fatal("tenant metadata or insertion order could be mutated by a caller")
	}
	first := multitenancy.WithTenant(root, tenant.ID)
	_, cancel := context.WithCancel(first)
	defer cancel()
	secondScope := multitenancy.WithTenant(root, second.ID)
	if err := active.DeleteTenant(first, second.ID); err != nil {
		t.Fatal(err)
	}
	if id, ok := active.Tenant(first); !ok || id != tenant.ID {
		t.Fatal("deleting an unrelated tenant cleared the active context")
	}
	if err := active.DeleteTenant(first, tenant.ID); err != nil {
		t.Fatal(err)
	}
	if _, ok := active.Tenant(first); ok {
		t.Fatal("deleting this scoped tenant did not clear its context")
	}
	if _, ok := active.Tenant(root); ok {
		t.Fatal("tenant identity escaped into the outer context")
	}
	if id, ok := active.Tenant(secondScope); !ok || id != second.ID {
		t.Fatal("deletion modified a separate caller's request context")
	}
	if err := active.DeleteTenant(root, second.ID); !errors.Is(err, multitenancy.ErrNotFound) {
		t.Fatal("a second delete did not report the missing tenant")
	}
}

func TestTenantHeaderAuthorizationAndErrors(t *testing.T) {
	const header = "X-Go-Organization"
	type principalKey struct{}
	membership := make(map[string][]string)
	provider := New(Config{
		TenantHeader: header, DefaultTenantID: "go-public",
		ResolveAuthorizedTenantIDs: func(r *http.Request) ([]string, error) {
			subject, _ := r.Context().Value(principalKey{}).(string)
			if subject == "go-backend-unavailable" {
				return nil, errors.New("go-private resolver detail")
			}
			return membership[subject], nil
		},
	})
	one := newTenant(t, provider, "go-active")
	two := newTenant(t, provider, "go-suspended")
	membership["go-member"] = []string{one.ID, two.ID, "go-missing"}
	if err := provider.SetStatus(t.Context(), two.ID, multitenancy.Suspended); err != nil {
		t.Fatal(err)
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, err := multitenancy.RequireTenant(r.Context())
		if err != nil {
			t.Error(err)
			return
		}
		_, _ = fmt.Fprint(w, id)
	})
	handler := provider.TenantMiddleware(next)
	for _, test := range []struct {
		subject, tenant string
		status          int
		message         string
	}{
		{"go-member", one.ID, http.StatusOK, one.ID},
		{"go-nonmember", one.ID, http.StatusForbidden, "Not authorized for tenant: " + one.ID},
		{"go-member", two.ID, http.StatusForbidden, "Tenant is not active: " + two.ID},
		{"go-member", "go-missing", http.StatusNotFound, "Tenant not found: go-missing"},
		{"go-backend-unavailable", one.ID, http.StatusInternalServerError, "Tenant authorization failed"},
		{"go-guest", "", http.StatusOK, "go-public"},
	} {
		req := httptest.NewRequest(http.MethodGet, "/go-private", nil)
		if test.tenant != "" {
			req.Header.Set(header, test.tenant)
		}
		req = req.WithContext(context.WithValue(req.Context(), principalKey{}, test.subject))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != test.status {
			t.Fatalf("for %q got HTTP %d, want %d", test.subject, rec.Code, test.status)
		}
		if test.status == http.StatusOK {
			if rec.Body.String() != test.message {
				t.Fatal("the HTTP scope activated a different tenant")
			}
		} else {
			var payload struct {
				Error string `json:"error"`
			}
			if json.NewDecoder(rec.Body).Decode(&payload) != nil || payload.Error != test.message {
				t.Fatalf("HTTP error payload differed for status %d", test.status)
			}
		}
	}
	unconfigured := New(Config{})
	unknown := httptest.NewRequest(http.MethodGet, "/", nil)
	for _, test := range []struct {
		header string
		code   int
	}{{"", http.StatusBadRequest}, {"go-untrusted", http.StatusForbidden}} {
		req := unknown.Clone(t.Context())
		req.Header.Set(DefaultTenantHeader, test.header)
		res := httptest.NewRecorder()
		unconfigured.TenantMiddleware(next).ServeHTTP(res, req)
		if res.Code != test.code {
			t.Fatal("unconfigured middleware accepted an untrusted tenant")
		}
	}
}

func TestConcurrentTenantRequestsRemainScoped(t *testing.T) {
	provider := New(Config{AllowUnauthorizedTenantHeader: true})
	first := newTenant(t, provider, "go-first")
	second := newTenant(t, provider, "go-second")
	started := make(chan struct{}, 2)
	resume := make(chan struct{})
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	handler := provider.TenantMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, _ := provider.Tenant(r.Context())
		if err := provider.SetTenant(r.Context(), id+"-scoped"); err != nil {
			t.Error(err)
		}
		started <- struct{}{}
		select {
		case <-resume:
		case <-r.Context().Done():
		}
		got, _ := provider.Tenant(r.Context())
		_, _ = fmt.Fprint(w, got)
	}))
	var requests sync.WaitGroup
	for _, id := range []string{first.ID, second.ID} {
		requests.Go(func() {
			req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/", nil)
			req.Header.Set(DefaultTenantHeader, id)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || rec.Body.String() != id+"-scoped" {
				t.Errorf("one request read another request's tenant")
			}
		})
	}
	for range 2 {
		select {
		case <-started:
		case <-ctx.Done():
			t.Error("overlapping requests never entered their separate scopes")
		}
	}
	close(resume)
	requests.Wait()
	if _, ok := provider.Tenant(ctx); ok {
		t.Fatal("tenant escaped into the shared request parent")
	}
}
