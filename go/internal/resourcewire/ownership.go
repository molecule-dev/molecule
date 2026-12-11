package resourcewire

import (
	"context"
	"maps"
	"sync"
)

// OwnerContext identifies the actor and parent of a polymorphic resource.
type OwnerContext struct{ UserID, ResourceType, ResourceID string }

type OwnerResolver func(context.Context, OwnerContext) (bool, error)

// OwnerRegistry keeps resource ownership policies scoped to an application.
type OwnerRegistry struct {
	mu        sync.RWMutex
	resolvers map[string]OwnerResolver
}

func NewOwnerRegistry(resolvers map[string]OwnerResolver) OwnerRegistry {
	return OwnerRegistry{resolvers: maps.Clone(resolvers)}
}

func (registry *OwnerRegistry) Set(resourceType string, resolver OwnerResolver) bool {
	if !ReferenceSegment(resourceType) || resolver == nil {
		return false
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.resolvers == nil {
		registry.resolvers = make(map[string]OwnerResolver)
	}
	registry.resolvers[resourceType] = resolver
	return true
}

func (registry *OwnerRegistry) Get(resourceType string) (OwnerResolver, bool) {
	registry.mu.RLock()
	defer registry.mu.RUnlock()
	resolver, found := registry.resolvers[resourceType]
	return resolver, found
}

func (registry *OwnerRegistry) Remove(resourceType string) bool {
	registry.mu.Lock()
	defer registry.mu.Unlock()
	_, exists := registry.resolvers[resourceType]
	delete(registry.resolvers, resourceType)
	return exists
}

func (registry *OwnerRegistry) Clear() {
	registry.mu.Lock()
	defer registry.mu.Unlock()
	clear(registry.resolvers)
}

func (registry *OwnerRegistry) Authorize(ctx context.Context, owner OwnerContext) bool {
	resolver, _ := registry.Get(owner.ResourceType)
	return Authorized(ctx, resolver, owner)
}

// Authorized uses only the explicitly registered resolver. Resolver failures
// deny access and do not enter the response or request logs.
func Authorized(ctx context.Context, resolver OwnerResolver, owner OwnerContext) (allowed bool) {
	if owner.UserID == "" || resolver == nil || !ReferenceSegment(owner.ResourceType) || !ReferenceSegment(owner.ResourceID) {
		return false
	}
	defer func() {
		if recover() != nil {
			allowed = false
		}
	}()
	resolved, err := resolver(ctx, owner)
	return err == nil && resolved
}
