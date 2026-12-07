// Package resource provides app-scoped rules for polymorphic resource access.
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

type Access struct{ policies map[string]AccessPolicy }

func NewAccess(policies map[string]AccessPolicy) Access {
	return Access{policies: maps.Clone(policies)}
}

// Allows denies unregistered parents and treats policy errors as denial.
func (a Access) Allows(ctx context.Context, store database.DataStore, request AccessRequest) (allowed bool) {
	if !resourcewire.ReferenceSegment(request.ResourceType) || !resourcewire.ReferenceSegment(request.ResourceID) ||
		request.Action != Read && request.Action != Create && (request.Action != Moderate || request.ViewerID == "") {
		return false
	}
	policy, known := a.policies[request.ResourceType]
	if !known {
		policy = a.policies["*"]
	}
	if policy == nil || ctx.Err() != nil {
		return false
	}
	defer func() {
		if recover() != nil {
			allowed = false
		}
	}()
	ok, err := policy(ctx, store, request)
	return ok && err == nil
}

// Public permits reads and authenticated creation for a deliberately public parent.
// The app can wrap this policy with an existence check when it owns the parent.
func Public(_ context.Context, _ database.DataStore, request AccessRequest) (bool, error) {
	return request.Action == Read || request.Action == Create && request.ViewerID != "", nil
}
