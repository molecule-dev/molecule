package workspace

import (
	"context"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func (s *Service) ListMembers(ctx context.Context, actor, id string) ([]Membership, error) {
	out := []Membership{}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := memberRole(ctx, tx, actor, id, Member); err != nil {
			return err
		}
		workspace, err := tx.FindOne(ctx, table, activeID(id))
		if err != nil {
			return err
		}
		if workspace == nil {
			return ErrNotFound
		}
		rows, err := tx.FindMany(ctx, memberships, database.FindOptions{Where: []database.Condition{equal("workspaceId", id)},
			Order: []database.Order{{Field: "joinedAt", Chronological: true}, {Field: "userId"}}})
		if err != nil {
			return err
		}
		for _, row := range rows {
			out = append(out, membershipRow(row))
		}
		return nil
	})
	return out, err
}

func (s *Service) UpdateMemberRole(ctx context.Context, actor, id, target string, role Role) (Membership, error) {
	if !ValidRole(role) || !uuid.Valid(target) {
		return Membership{}, ErrInput
	}
	var out Membership
	err := s.mutable(ctx, actor, id, Admin, func(ctx context.Context, tx database.DataStore, caller Role) error {
		if !RoleAtLeast(caller, role) {
			return ErrGrant
		}
		scope := membershipID(id, target)
		current, err := tx.FindOne(ctx, memberships, scope)
		if err != nil {
			return err
		}
		if current == nil {
			return ErrNotMember
		}
		value := membershipRow(current)
		if !RoleAtLeast(caller, value.Role) {
			return ErrRole
		}
		if role != Owner {
			if err := keepOwner(ctx, tx, id, value.Role); err != nil {
				return err
			}
		}
		now := s.clock().UTC()
		if _, err := tx.UpdateMany(ctx, memberships, scope, database.Record{"role": string(role), "joinedAt": now}); err != nil {
			return err
		}
		value.Role, value.JoinedAt = role, resourcewire.Time(now)
		out = value
		return nil
	})
	return out, err
}

func (s *Service) RemoveMember(ctx context.Context, actor, id, target string) error {
	if !uuid.Valid(target) {
		return ErrInput
	}
	minimum := Admin
	if actor == target {
		minimum = Member
	}
	return s.mutable(ctx, actor, id, minimum, func(ctx context.Context, tx database.DataStore, caller Role) error {
		scope := membershipID(id, target)
		current, err := tx.FindOne(ctx, memberships, scope)
		if err != nil || current == nil {
			return err
		}
		role := Role(text(current["role"]))
		if !RoleAtLeast(caller, role) {
			return ErrRole
		}
		if err := keepOwner(ctx, tx, id, role); err != nil {
			return err
		}
		_, err = tx.DeleteMany(ctx, memberships, scope)
		return err
	})
}

func keepOwner(ctx context.Context, tx database.DataStore, id string, role Role) error {
	if role != Owner {
		return nil
	}
	count, err := tx.Count(ctx, memberships, []database.Condition{equal("workspaceId", id), equal("role", string(Owner))})
	if err != nil {
		return err
	}
	if count < 2 {
		return ErrLastOwner
	}
	return nil
}

func membershipRow(row database.Record) Membership {
	return Membership{WorkspaceID: resourcewire.ID(row["workspaceId"]), UserID: resourcewire.ID(row["userId"]), Role: Role(text(row["role"])),
		JoinedAt: resourcewire.Time(row["joinedAt"])}
}
