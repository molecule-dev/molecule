package share

import (
	"context"
	"math"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const grants = "resource-shares"
const links = "resource-share-links"

// TeamResolver supplies memberships from trusted application identity state.
type TeamResolver func(context.Context, string) ([]string, error)

type Service struct {
	store database.TransactionalDataStore
	admin resource.Access
	teams TeamResolver
	clock func() time.Time
}

func New(store database.TransactionalDataStore, admin resource.Access, teams TeamResolver, clock func() time.Time) (*Service, error) {
	if store == nil {
		return nil, ErrInput
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, admin, teams, clock}, nil
}

// Editor holds an application-authorized resource reference and requesting user.
type Editor struct {
	service *Service
	actor   string
	ref     Ref
}

func eq(key string, value any) database.Condition {
	return database.Condition{Field: key, Operator: database.Equal, Value: value}
}

func (r Ref) scope() []database.Condition {
	return []database.Condition{eq("resourceType", r.Type), eq("resourceId", r.ID)}
}

func (s *Service) AuthorizeEditor(ctx context.Context, actor string, ref Ref) (*Editor, error) {
	if !ref.valid() {
		return nil, ErrRef
	}
	editor := &Editor{s, actor, ref}
	if !editor.allowed(ctx, s.store) {
		return nil, ErrForbidden
	}
	return editor, nil
}

func (e *Editor) allowed(ctx context.Context, store database.DataStore) bool {
	return e != nil && e.service != nil && uuid.Valid(e.actor) && e.service.admin.AllowsStored(ctx, store,
		resource.AccessRequest{ResourceType: e.ref.Type, ResourceID: e.ref.ID, ViewerID: e.actor, Action: resource.Moderate})
}

func (e *Editor) write(ctx context.Context, fn func(context.Context, database.DataStore) error) error {
	if e == nil || e.service == nil {
		return ErrForbidden
	}
	return e.service.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if !e.allowed(ctx, tx) {
			return ErrForbidden
		}
		if err := resourcewire.LockShard(ctx, tx, LockTable, e.ref.Type+"\x00"+e.ref.ID); err != nil {
			return err
		}
		if !e.allowed(ctx, tx) {
			return ErrForbidden
		}
		return fn(ctx, tx)
	})
}

func asText(row database.Record, column string) string {
	value, _ := row[column].(string)
	return value
}

func grantFromRow(row database.Record) Grant {
	return Grant{ID: resourcewire.ID(row["id"]), ResourceType: asText(row, "resourceType"), ResourceID: asText(row, "resourceId"),
		PrincipalType: PrincipalType(asText(row, "principalType")), PrincipalID: asText(row, "principalId"), Role: Role(asText(row, "role")),
		GrantedBy: resourcewire.OptionalID(row["grantedBy"]), ExpiresAt: resourcewire.OptionalTime(row["expiresAt"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func (e *Editor) Grant(ctx context.Context, input GrantInput) (Grant, error) {
	if !input.Principal.valid() || rank(input.Role) == 0 || !validExpiry(input.ExpiresAt) {
		return Grant{}, ErrInput
	}
	var result Grant
	err := e.write(ctx, func(ctx context.Context, tx database.DataStore) error {
		where := append(e.ref.scope(), eq("principalType", input.Principal.Type), eq("principalId", input.Principal.ID))
		current, err := tx.FindOne(ctx, grants, where)
		if err != nil {
			return err
		}
		now := e.service.clock().UTC()
		next := database.Record{"role": input.Role, "expiresAt": input.ExpiresAt, "updatedAt": now}
		var row database.Mutation
		if current != nil {
			row, err = tx.UpdateByID(ctx, grants, resourcewire.ID(current["id"]), next)
		} else {
			next["id"], next["resourceType"], next["resourceId"] = uuid.New(), e.ref.Type, e.ref.ID
			next["principalType"], next["principalId"], next["grantedBy"], next["createdAt"] = input.Principal.Type, input.Principal.ID, e.actor, now
			row, err = tx.Create(ctx, grants, next)
		}
		if err == nil {
			result = grantFromRow(row.Data)
		}
		return err
	})
	return result, err
}

func (e *Editor) read(ctx context.Context, store database.DataStore, id string) (Grant, error) {
	if !uuid.ValidStored(id) {
		return Grant{}, ErrNotFound
	}
	row, err := store.FindOne(ctx, grants, append(e.ref.scope(), eq("id", id)))
	if err == nil && row == nil {
		err = ErrNotFound
	}
	return grantFromRow(row), err
}

func (e *Editor) ReadGrant(ctx context.Context, id string) (Grant, error) {
	if e == nil || e.service == nil || !e.allowed(ctx, e.service.store) {
		return Grant{}, ErrForbidden
	}
	return e.read(ctx, e.service.store, id)
}

func (e *Editor) UpdateGrant(ctx context.Context, id string, input UpdateGrant) (Grant, error) {
	values := make(database.Record)
	if input.Role != nil {
		if rank(*input.Role) == 0 {
			return Grant{}, ErrInput
		}
		values["role"] = *input.Role
	}
	if input.ExpiresAt.Set {
		if !validExpiry(input.ExpiresAt.Value) {
			return Grant{}, ErrInput
		}
		values["expiresAt"] = input.ExpiresAt.Value
	}
	var result Grant
	err := e.write(ctx, func(ctx context.Context, tx database.DataStore) error {
		existing, err := e.read(ctx, tx, id)
		if err != nil {
			return err
		}
		if len(values) == 0 {
			result = existing
			return nil
		}
		values["updatedAt"] = e.service.clock().UTC()
		row, err := tx.UpdateByID(ctx, grants, id, values)
		if err == nil {
			result = grantFromRow(row.Data)
		}
		return err
	})
	return result, err
}

func (e *Editor) RevokeGrant(ctx context.Context, id string) error {
	if !uuid.ValidStored(id) {
		return ErrNotFound
	}
	return e.revoke(ctx, eq("id", id))
}

func (e *Editor) RevokePrincipal(ctx context.Context, principal Principal) error {
	if !principal.valid() {
		return ErrInput
	}
	return e.revoke(ctx, eq("principalType", principal.Type), eq("principalId", principal.ID))
}

func (e *Editor) revoke(ctx context.Context, where ...database.Condition) error {
	return e.write(ctx, func(ctx context.Context, tx database.DataStore) error {
		_, err := tx.DeleteMany(ctx, grants, append(e.ref.scope(), where...))
		return err
	})
}

func (e *Editor) ListGrants(ctx context.Context, query ShareQuery) (Page, error) {
	if e == nil || e.service == nil || !e.allowed(ctx, e.service.store) {
		return Page{}, ErrForbidden
	}
	if query.Limit == 0 {
		query.Limit = 50
	}
	result := Page{Data: []Grant{}, Limit: min(500, max(1, query.Limit)), Offset: min(math.MaxInt32, max(0, query.Offset))}
	where := e.ref.scope()
	if validPrincipalType(query.PrincipalType) {
		where = append(where, eq("principalType", query.PrincipalType))
	}
	var err error
	result.Total, err = e.service.store.Count(ctx, grants, where)
	if err != nil || result.Offset >= result.Total {
		return result, err
	}
	limit := int(result.Limit)
	rows, err := e.service.store.FindMany(ctx, grants, database.FindOptions{Where: where, Limit: &limit, Offset: int(result.Offset),
		Order: []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id"}}})
	if err != nil {
		return Page{}, err
	}
	for _, row := range rows {
		result.Data = append(result.Data, grantFromRow(row))
	}
	return result, nil
}
