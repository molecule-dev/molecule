// Package schema implements the request context and registry contract for tenants.
package schema

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/multitenancy"
)

const DefaultTenantHeader = "x-tenant-id"

// Resolver returns memberships for the request's authenticated principal.
type Resolver func(*http.Request) ([]string, error)

type Config struct {
	TenantHeader string
	// DefaultTenantID selects a server-configured tenant when no header is sent.
	DefaultTenantID            string
	ResolveAuthorizedTenantIDs Resolver
	// AllowUnauthorizedTenantHeader requires a membership check upstream.
	AllowUnauthorizedTenantHeader bool
	OnError                       func(http.ResponseWriter, *http.Request, error)
	Clock                         func() time.Time
}

type Provider struct {
	mu     sync.RWMutex
	state  map[string]multitenancy.Tenant
	order  []string
	config Config
}

var _ multitenancy.Provider = (*Provider)(nil)

func New(config Config) *Provider {
	if config.TenantHeader == "" {
		config.TenantHeader = DefaultTenantHeader
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	return &Provider{state: make(map[string]multitenancy.Tenant), config: config}
}

func (*Provider) SetTenant(ctx context.Context, tenantID string) error {
	return multitenancy.SetTenant(ctx, tenantID)
}

func (*Provider) Tenant(ctx context.Context) (string, bool) {
	return multitenancy.TenantFromContext(ctx)
}

func cloneMetadata(metadata map[string]json.RawMessage) map[string]json.RawMessage {
	if metadata == nil {
		return nil
	}
	snapshot := make(map[string]json.RawMessage, len(metadata))
	for key, value := range metadata {
		snapshot[key] = bytes.Clone(value)
	}
	return snapshot
}

func (p *Provider) CreateTenant(ctx context.Context, input multitenancy.CreateTenant) (multitenancy.Tenant, error) {
	if err := ctx.Err(); err != nil {
		return multitenancy.Tenant{}, err
	}
	metadata := cloneMetadata(input.Metadata)
	for _, value := range metadata {
		if !json.Valid(value) {
			return multitenancy.Tenant{}, fmt.Errorf("multi-tenancy: invalid JSON metadata")
		}
	}
	now := p.config.Clock().UTC()
	p.mu.Lock()
	defer p.mu.Unlock()
	id := strings.ToLower(rand.Text())
	for {
		if _, exists := p.state[id]; !exists {
			break
		}
		id = strings.ToLower(rand.Text())
	}
	tenant := multitenancy.Tenant{
		ID: id, Name: input.Name, Status: multitenancy.Active, Metadata: metadata, CreatedAt: now, UpdatedAt: now,
	}
	p.state[id] = tenant
	p.order = append(p.order, id)
	tenant.Metadata = cloneMetadata(metadata)
	return tenant, nil
}

func (p *Provider) DeleteTenant(ctx context.Context, tenantID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, exists := p.state[tenantID]; !exists {
		return fmt.Errorf("%w: %s", multitenancy.ErrNotFound, tenantID)
	}
	delete(p.state, tenantID)
	index := slices.Index(p.order, tenantID)
	p.order = slices.Delete(p.order, index, index+1)
	multitenancy.ClearTenantIf(ctx, tenantID)
	return nil
}

func (p *Provider) ListTenants(ctx context.Context) ([]multitenancy.Tenant, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	list := make([]multitenancy.Tenant, 0, len(p.order))
	for _, id := range p.order {
		tenant := p.state[id]
		tenant.Metadata = cloneMetadata(tenant.Metadata)
		list = append(list, tenant)
	}
	return list, nil
}

func (p *Provider) SetStatus(ctx context.Context, id string, status multitenancy.Status) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	switch status {
	case multitenancy.Active, multitenancy.Suspended, multitenancy.Pending, multitenancy.Deleted:
	default:
		return fmt.Errorf("multi-tenancy: invalid tenant status")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	tenant, ok := p.state[id]
	if !ok {
		return fmt.Errorf("%w: %s", multitenancy.ErrNotFound, id)
	}
	tenant.Status, tenant.UpdatedAt = status, p.config.Clock().UTC()
	p.state[id] = tenant
	return nil
}

func (p *Provider) lookup(id string) (multitenancy.Tenant, bool) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	tenant, ok := p.state[id]
	return tenant, ok
}
