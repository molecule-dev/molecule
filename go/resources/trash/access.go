package trash

import (
	"context"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const (
	PermissionAction   = "manage"
	PermissionResource = "trash"
	AdminPermission    = PermissionResource + ":" + PermissionAction
)

// Access represents one application-verified actor and its trash permissions.
// Its zero value does not authorize reads or mutations.
type Access struct {
	service  *Service
	actor    string
	provider permissions.Provider
}

// ForActor uses owner scope unless the supplied permission provider grants trash administration.
func (s *Service) ForActor(actor string, provider permissions.Provider) Access {
	return Access{service: s, actor: actor, provider: provider}
}

func IsAdmin(ctx context.Context, provider permissions.Provider, actor string) bool {
	return uuid.Valid(actor) && permissions.UserAllowed(ctx, provider, actor, PermissionAction, PermissionResource)
}

func (access Access) owner(ctx context.Context, requested string) (string, error) {
	if access.service == nil || !uuid.Valid(access.actor) {
		return "", ErrNotFound
	}
	if !IsAdmin(ctx, access.provider, access.actor) {
		return access.actor, nil
	}
	if requested != "" && !uuid.Valid(requested) {
		return "", ErrNotFound
	}
	return requested, nil
}

func (access Access) List(ctx context.Context, user string, options Options) (Page, error) {
	owner, err := access.owner(ctx, user)
	if err != nil {
		return Page{}, err
	}
	return access.service.list(ctx, owner, options)
}

func (access Access) Count(ctx context.Context, user string, options Options) (int64, error) {
	owner, err := access.owner(ctx, user)
	if err != nil {
		return 0, err
	}
	return access.service.count(ctx, owner, options)
}

func (access Access) itemScope(ctx context.Context, id string) ([]database.Condition, error) {
	if !uuid.Valid(id) {
		return nil, ErrNotFound
	}
	owner, err := access.owner(ctx, "")
	if err != nil {
		return nil, err
	}
	return scope(owner, id), nil
}

func (access Access) Read(ctx context.Context, id string) (TrashedItem, error) {
	where, err := access.itemScope(ctx, id)
	if err != nil {
		return TrashedItem{}, err
	}
	return first(ctx, access.service.store, where)
}

func (access Access) Restore(ctx context.Context, id string) (TrashedItem, error) {
	where, err := access.itemScope(ctx, id)
	if err != nil {
		return TrashedItem{}, err
	}
	return access.service.restore(ctx, access.actor, where)
}

func (access Access) Purge(ctx context.Context, id string) (TrashedItem, error) {
	where, err := access.itemScope(ctx, id)
	if err != nil {
		return TrashedItem{}, err
	}
	return access.service.purge(ctx, where)
}
