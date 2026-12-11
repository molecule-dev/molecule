package schema

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"

	"github.com/molecule-dev/molecule/go/core/multitenancy"
)

func fail(w http.ResponseWriter, code int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(struct {
		Error string `json:"error"`
	}{message})
}

func (p *Provider) TenantMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		config := p.config
		values := r.Header.Values(config.TenantHeader)
		if len(values) > 1 {
			fail(w, http.StatusBadRequest, "Multiple tenant header values")
			return
		}
		id := r.Header.Get(config.TenantHeader)
		if id == "" {
			if config.DefaultTenantID == "" {
				fail(w, http.StatusBadRequest, "Missing required header: "+config.TenantHeader)
				return
			}
			next.ServeHTTP(w, r.WithContext(multitenancy.WithTenant(r.Context(), config.DefaultTenantID)))
			return
		}
		if config.ResolveAuthorizedTenantIDs == nil {
			if !config.AllowUnauthorizedTenantHeader {
				fail(w, http.StatusForbidden, fmt.Sprintf("Tenant header '%s' cannot be honored: no tenant authorization is configured.", config.TenantHeader))
				return
			}
		} else {
			authorized, err := config.ResolveAuthorizedTenantIDs(r)
			if err != nil {
				if config.OnError != nil {
					config.OnError(w, r, err)
				} else {
					fail(w, http.StatusInternalServerError, "Tenant authorization failed")
				}
				return
			}
			if !slices.Contains(authorized, id) {
				fail(w, http.StatusForbidden, "Not authorized for tenant: "+id)
				return
			}
		}
		tenant, exists := p.lookup(id)
		if !exists {
			fail(w, http.StatusNotFound, "Tenant not found: "+id)
			return
		}
		if tenant.Status != multitenancy.Active {
			fail(w, http.StatusForbidden, "Tenant is not active: "+id)
			return
		}
		next.ServeHTTP(w, r.WithContext(multitenancy.WithTenant(r.Context(), id)))
	})
}
