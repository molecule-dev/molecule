package versionhistory

import (
	"context"

	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

const (
	PermissionAction   = "manage"
	PermissionResource = "versionHistory"
	AdminPermission    = PermissionResource + ":" + PermissionAction
)

// Access scopes version reads and writes to the current authenticated actor.
type Access struct {
	service  *Service
	actor    string
	provider permissions.Provider
}

// ForActor uses parent ownership unless the supplied provider grants version administration.
func (s *Service) ForActor(actor string, provider permissions.Provider) Access {
	return Access{service: s, actor: actor, provider: provider}
}

func IsAdmin(ctx context.Context, provider permissions.Provider, actor string) bool {
	return permissions.UserAllowed(ctx, provider, actor, PermissionAction, PermissionResource)
}

func (access Access) ForResource(ctx context.Context, resourceType, id string) (*Resource, error) {
	if access.service == nil {
		return nil, ErrNotFound
	}
	return access.service.forResource(ctx, OwnerContext{UserID: access.actor, ResourceType: resourceType, ResourceID: id}, access.provider)
}

func (r *Resource) authorized(ctx context.Context) bool {
	if r == nil || r.service == nil || r.parent.UserID == "" || !resourcewire.ReferenceSegment(r.parent.ResourceType) ||
		!resourcewire.ReferenceSegment(r.parent.ResourceID) {
		return false
	}
	return IsAdmin(ctx, r.provider, r.parent.UserID) || r.service.owners.Authorize(ctx, r.parent)
}
