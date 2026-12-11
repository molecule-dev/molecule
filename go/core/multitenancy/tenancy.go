// Package multitenancy defines request-scoped tenant identity and lifecycle bonds.
package multitenancy

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "multi-tenancy"

var (
	ErrUnbonded     = errors.New("multi-tenancy provider is not configured")
	ErrOutsideScope = errors.New("multi-tenancy: set tenant outside of a tenant request scope")
	ErrMissing      = errors.New("multi-tenancy: no tenant in scope")
	ErrNotFound     = errors.New("tenant not found")
)

type Status string

const (
	Active    Status = "active"
	Suspended Status = "suspended"
	Pending   Status = "pending"
	Deleted   Status = "deleted"
)

type Tenant struct {
	ID        string                     `json:"id"`
	Name      string                     `json:"name"`
	Status    Status                     `json:"status"`
	Metadata  map[string]json.RawMessage `json:"metadata,omitempty"`
	CreatedAt time.Time                  `json:"createdAt"`
	UpdatedAt time.Time                  `json:"updatedAt"`
}

type CreateTenant struct {
	Name     string
	Metadata map[string]json.RawMessage
}

type Config struct {
	DefaultTenantID string
	StrictMode      bool
}

type Provider interface {
	SetTenant(context.Context, string) error
	Tenant(context.Context) (string, bool)
	CreateTenant(context.Context, CreateTenant) (Tenant, error)
	DeleteTenant(context.Context, string) error
	ListTenants(context.Context) ([]Tenant, error)
	TenantMiddleware(http.Handler) http.Handler
}

type scopeKey struct{}

type scope struct {
	mu sync.RWMutex
	id string
}

// WithTenant establishes a separate scope for a request or background job.
func WithTenant(ctx context.Context, tenantID string) context.Context {
	return context.WithValue(ctx, scopeKey{}, &scope{id: tenantID})
}

func TenantFromContext(ctx context.Context) (string, bool) {
	s, ok := ctx.Value(scopeKey{}).(*scope)
	if !ok {
		return "", false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.id, s.id != ""
}

func RequireTenant(ctx context.Context) (string, error) {
	if id, ok := TenantFromContext(ctx); ok {
		return id, nil
	}
	return "", ErrMissing
}

func SetTenant(ctx context.Context, id string) error {
	s, ok := ctx.Value(scopeKey{}).(*scope)
	if !ok {
		return ErrOutsideScope
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.id = id
	return nil
}

func ClearTenantIf(ctx context.Context, id string) {
	if s, ok := ctx.Value(scopeKey{}).(*scope); ok {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.id == id {
			s.id = ""
		}
	}
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func HasProvider(registry *bond.Registry) bool {
	if registry == nil {
		return false
	}
	_, ok := bond.Get[Provider](registry, Category)
	return ok
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}
