// Package workspace manages scoped workspace membership and enrollment.
package workspace

import (
	"context"
	"errors"
	"regexp"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/slug"
)

const table, memberships, invitations = "workspaces", "workspace_members", "workspace_invites"

type Role string

const (
	Member Role = "member"
	Admin  Role = "admin"
	Owner  Role = "owner"
)

var (
	ErrInput      = errors.New("workspace: invalid request")
	ErrAuth       = errors.New("workspace: authentication required")
	ErrNotMember  = errors.New("workspace: caller is not a member")
	ErrRole       = errors.New("workspace: insufficient role")
	ErrGrant      = errors.New("workspace: cannot grant a higher role")
	ErrLastOwner  = errors.New("workspace: cannot remove or demote the last owner")
	ErrNotFound   = errors.New("workspace: active workspace not found")
	ErrSlugTaken  = errors.New("workspace: slug already in use")
	ErrInvite     = errors.New("workspace: invalid or expired invite")
	workspaceSlug = regexp.MustCompile(`^[a-z0-9-]+$`)
)

type Workspace struct {
	ID        string  `json:"id"`
	OwnerID   string  `json:"ownerId"`
	Name      string  `json:"name"`
	Slug      string  `json:"slug"`
	CreatedAt string  `json:"createdAt"`
	UpdatedAt string  `json:"updatedAt"`
	DeletedAt *string `json:"deletedAt"`
}

type Membership struct {
	WorkspaceID string `json:"workspaceId"`
	UserID      string `json:"userId"`
	Role        Role   `json:"role"`
	JoinedAt    string `json:"joinedAt"`
}

type Invite struct {
	ID          string  `json:"id"`
	WorkspaceID string  `json:"workspaceId"`
	Email       string  `json:"email"`
	Role        Role    `json:"role"`
	Token       string  `json:"token"`
	ExpiresAt   string  `json:"expiresAt"`
	CreatedAt   string  `json:"createdAt"`
	AcceptedAt  *string `json:"acceptedAt"`
}

type Input struct {
	Name *string `json:"name"`
	Slug *string `json:"slug"`
}

type Page struct {
	Data   []Workspace `json:"data"`
	Total  int64       `json:"total"`
	Limit  int         `json:"limit"`
	Offset int         `json:"offset"`
}

type Service struct {
	store database.TransactionalDataStore
	clock func() time.Time
}

func New(store database.TransactionalDataStore, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, clock}
}

func Slugify(text string) string { return slug.Slugify(text, slug.Options{MaxLength: 255}) }

func ValidRole(role Role) bool { return strength(role) > 0 }

func RoleAtLeast(actual, required Role) bool {
	return strength(required) > 0 && strength(actual) >= strength(required)
}

func strength(role Role) int {
	switch role {
	case Member:
		return 1
	case Admin:
		return 2
	case Owner:
		return 3
	default:
		return 0
	}
}

func (s *Service) Create(ctx context.Context, actor string, input Input) (Workspace, error) {
	if !uuid.Valid(actor) {
		return Workspace{}, ErrAuth
	}
	if input.Name == nil || !valid(input) {
		return Workspace{}, ErrInput
	}
	for range 4 {
		var out Workspace
		err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
			if err := lockSlug(ctx, tx); err != nil {
				return err
			}
			var key string
			if input.Slug != nil {
				key = *input.Slug
			} else {
				var err error
				key, err = slug.UniqueInTable(ctx, tx, table, "slug", *input.Name, "", slug.UniqueOptions{Options: slug.Options{MaxLength: 255}})
				if err != nil {
					return err
				}
			}
			id, now := uuid.New(), s.clock().UTC()
			created, err := tx.Create(ctx, table, database.Record{"id": id, "ownerId": actor, "name": *input.Name, "slug": key, "createdAt": now, "updatedAt": now})
			if err != nil {
				return err
			}
			if _, err := tx.Create(ctx, memberships, database.Record{"workspaceId": id, "userId": actor, "role": string(Owner), "joinedAt": now}); err != nil {
				return err
			}
			out = workspaceRow(created.Data)
			return nil
		})
		var conflict *database.UniqueViolation
		if !errors.As(err, &conflict) {
			return out, err
		}
		if input.Slug != nil {
			return Workspace{}, ErrSlugTaken
		}
	}
	return Workspace{}, errors.New("workspace: concurrent slug allocation could not complete")
}

func (s *Service) Read(ctx context.Context, actor, id string) (Workspace, error) {
	var out Workspace
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := memberRole(ctx, tx, actor, id, Member); err != nil {
			return err
		}
		row, err := tx.FindOne(ctx, table, activeID(id))
		if err == nil && row == nil {
			return ErrNotFound
		}
		out = workspaceRow(row)
		return err
	})
	return out, err
}

func (s *Service) Update(ctx context.Context, actor, id string, input Input) (Workspace, error) {
	if !valid(input) {
		return Workspace{}, ErrInput
	}
	var out Workspace
	err := s.mutable(ctx, actor, id, Admin, func(ctx context.Context, tx database.DataStore, _ Role) error {
		values := database.Record{}
		if input.Name != nil {
			values["name"] = *input.Name
		}
		if input.Slug != nil {
			if err := lockSlug(ctx, tx); err != nil {
				return err
			}
			values["slug"] = *input.Slug
		}
		result, err := tx.UpdateByID(ctx, table, id, values)
		var conflict *database.UniqueViolation
		if input.Slug != nil && errors.As(err, &conflict) {
			return ErrSlugTaken
		}
		out = workspaceRow(result.Data)
		return err
	})
	return out, err
}

func lockSlug(ctx context.Context, store database.DataStore) error {
	locker, supported := store.(database.TransactionKeyLocker)
	if !supported {
		return nil
	}
	// Use the same lock as the TypeScript workspace bond during a mixed rollout.
	_, err := locker.LockKey(ctx, "molecule-workspaces:slug")
	return err
}

func (s *Service) Delete(ctx context.Context, actor, id string) error {
	return s.mutable(ctx, actor, id, Owner, func(ctx context.Context, tx database.DataStore, _ Role) error {
		now := s.clock().UTC()
		if _, err := tx.UpdateByID(ctx, table, id, database.Record{"deletedAt": now}); err != nil {
			return err
		}
		scope := []database.Condition{equal("workspaceId", id)}
		if _, err := tx.DeleteMany(ctx, memberships, scope); err != nil {
			return err
		}
		_, err := tx.DeleteMany(ctx, invitations, scope)
		return err
	})
}

func (s *Service) List(ctx context.Context, actor string, limit, offset int) (Page, error) {
	if !uuid.Valid(actor) {
		return Page{}, ErrAuth
	}
	if limit == 0 {
		limit = 20
	}
	limit, offset = min(max(1, limit), 500), max(0, offset)
	out := Page{Data: []Workspace{}, Limit: limit, Offset: offset}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		links, err := tx.FindMany(ctx, memberships, database.FindOptions{Select: []string{"workspaceId"}, Where: []database.Condition{equal("userId", actor)}})
		if err != nil || len(links) == 0 {
			return err
		}
		ids := make([]string, 0, len(links))
		for _, record := range links {
			ids = append(ids, resourcewire.ID(record["workspaceId"]))
		}
		scope := []database.Condition{{Field: "id", Operator: database.In, Value: ids}, null("deletedAt")}
		rows, err := tx.FindMany(ctx, table, database.FindOptions{Where: scope, Limit: &limit, Offset: offset,
			Order: []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id"}}})
		if err != nil {
			return err
		}
		for _, row := range rows {
			out.Data = append(out.Data, workspaceRow(row))
		}
		out.Total, err = tx.Count(ctx, table, scope)
		return err
	})
	return out, err
}

func (s *Service) mutable(ctx context.Context, actor, id string, minimum Role, action func(context.Context, database.DataStore, Role) error) error {
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := memberRole(ctx, tx, actor, id, minimum); err != nil {
			return err
		}
		locked, err := lockActive(ctx, tx, id)
		if err != nil {
			return err
		}
		if !locked {
			return ErrNotFound
		}
		// A concurrent mutation may have changed the role before the lock was acquired.
		caller, err := memberRole(ctx, tx, actor, id, minimum)
		if err != nil {
			return err
		}
		return action(ctx, tx, caller)
	})
}

func lockActive(ctx context.Context, tx database.DataStore, id string) (bool, error) {
	result, err := tx.UpdateMany(ctx, table, activeID(id), database.Record{"id": id})
	return result.Affected == 1, err
}

func memberRole(ctx context.Context, tx database.DataStore, actor, id string, minimum Role) (Role, error) {
	if !uuid.Valid(actor) {
		return "", ErrAuth
	}
	if !uuid.ValidStored(id) {
		return "", ErrNotMember
	}
	row, err := tx.FindOne(ctx, memberships, membershipID(id, actor))
	if err != nil {
		return "", err
	}
	if row == nil {
		return "", ErrNotMember
	}
	role := Role(text(row["role"]))
	if !RoleAtLeast(role, minimum) {
		return "", ErrRole
	}
	return role, nil
}

func workspaceRow(row database.Record) Workspace {
	return Workspace{ID: resourcewire.ID(row["id"]), OwnerID: resourcewire.ID(row["ownerId"]), Name: text(row["name"]), Slug: text(row["slug"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"]), DeletedAt: resourcewire.OptionalTime(row["deletedAt"])}
}

func valid(input Input) bool {
	return (input.Name == nil || textLength(*input.Name, 255)) &&
		(input.Slug == nil || textLength(*input.Slug, 255) && workspaceSlug.MatchString(*input.Slug))
}

func textLength(value string, max int) bool {
	return value != "" && utf8.RuneCountInString(value) <= max
}

func text(value any) string {
	str, _ := value.(string)
	return str
}

func activeID(id string) []database.Condition {
	return []database.Condition{equal("id", id), null("deletedAt")}
}

func membershipID(id, user string) []database.Condition {
	return []database.Condition{equal("workspaceId", id), equal("userId", user)}
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func null(field string) database.Condition {
	return database.Condition{Field: field, Operator: database.IsNull}
}
