// Package resource provides structured HTTP handlers and app-scoped resource access rules.
package resource

import (
	"context"
	"maps"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

type Action string

const (
	Read     Action = "read"
	Create   Action = "create"
	Moderate Action = "moderate"
)

type AccessRequest struct {
	ResourceType string
	ResourceID   string
	ViewerID     string
	Action       Action
}

// AccessPolicy may use the supplied store so authorization and mutation can
// share the same transaction. An empty viewer denotes an anonymous read.
type AccessPolicy func(context.Context, database.DataStore, AccessRequest) (bool, error)

// CanonicalPolicy authorizes a request and resolves its parent to a stable ID.
type CanonicalPolicy func(context.Context, database.DataStore, AccessRequest) (string, error)

type Access struct {
	policies  map[string]AccessPolicy
	canonical map[string]CanonicalPolicy
}

func NewAccess(policies map[string]AccessPolicy) Access {
	return Access{policies: maps.Clone(policies)}
}

// WithCanonicalPolicies sets resource policies that accept aliases. Attached
// records then retain the stable parent ID when an alias changes.
func (a Access) WithCanonicalPolicies(policies map[string]CanonicalPolicy) Access {
	a.canonical = maps.Clone(policies)
	return a
}

// Allows denies unregistered parents and treats policy errors as denial.
func (a Access) Allows(ctx context.Context, store database.DataStore, request AccessRequest) bool {
	_, allowed := a.Authorize(ctx, store, request)
	return allowed
}

// AllowsStored checks a persisted reference without resolving it to a new
// parent if a different object has since claimed the reference as an alias.
func (a Access) AllowsStored(ctx context.Context, store database.DataStore, request AccessRequest) bool {
	scope, allowed := a.Authorize(ctx, store, request)
	return allowed && scope.ResourceID == request.ResourceID
}

// Authorize returns the parent scope permitted for this action.
func (a Access) Authorize(ctx context.Context, store database.DataStore, request AccessRequest) (scope AccessRequest, allowed bool) {
	if !resourcewire.ReferenceSegment(request.ResourceType) || !resourcewire.ReferenceSegment(request.ResourceID) ||
		request.Action != Read && request.Action != Create && (request.Action != Moderate || request.ViewerID == "") {
		return AccessRequest{}, false
	}
	if ctx.Err() != nil {
		return AccessRequest{}, false
	}
	defer func() {
		if recover() != nil {
			scope, allowed = AccessRequest{}, false
		}
	}()
	policy, known := a.policies[request.ResourceType]
	if !known {
		if canonical := a.canonical[request.ResourceType]; canonical != nil {
			id, err := canonical(ctx, store, request)
			if err != nil || !resourcewire.ReferenceSegment(id) {
				return AccessRequest{}, false
			}
			request.ResourceID = id
			return request, true
		}
		policy = a.policies["*"]
	}
	if policy == nil {
		return AccessRequest{}, false
	}
	ok, err := policy(ctx, store, request)
	if !ok || err != nil {
		return AccessRequest{}, false
	}
	return request, true
}

// Public permits reads and authenticated creation for a deliberately public parent.
// The app can wrap this policy with an existence check when it owns the parent.
func Public(_ context.Context, _ database.DataStore, request AccessRequest) (bool, error) {
	return request.Action == Read || request.Action == Create && request.ViewerID != "", nil
}
