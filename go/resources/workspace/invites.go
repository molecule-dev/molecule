package workspace

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const DefaultInviteTTL = 7 * 24 * time.Hour

func GenerateInviteToken() string {
	bytes := make([]byte, 32)
	_, _ = rand.Read(bytes)
	return hex.EncodeToString(bytes)
}

func (s *Service) InviteMember(ctx context.Context, actor, id, email string, intended Role) (Invite, error) {
	if intended == "" {
		intended = Member
	}
	if !ValidRole(intended) || !validEmail(email) {
		return Invite{}, ErrInput
	}
	var out Invite
	err := s.mutable(ctx, actor, id, Admin, func(ctx context.Context, tx database.DataStore, caller Role) error {
		if !RoleAtLeast(caller, intended) {
			return ErrGrant
		}
		now := s.clock().UTC()
		scope := append(pending(now), equal("workspaceId", id), database.Condition{Field: "email", Operator: database.EqualFold, Value: email})
		limit := 1
		matches, err := tx.FindMany(ctx, invitations, database.FindOptions{Where: scope, Limit: &limit,
			Order: []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id"}}})
		if err != nil {
			return err
		}
		if len(matches) != 0 {
			existing := matches[0]
			if !RoleAtLeast(caller, Role(text(existing["role"]))) {
				return ErrGrant
			}
			out = inviteRow(existing)
			return nil
		}
		created, err := tx.Create(ctx, invitations, database.Record{"id": uuid.New(), "workspaceId": id, "email": email,
			"role": string(intended), "token": GenerateInviteToken(), "createdAt": now, "expiresAt": now.Add(DefaultInviteTTL)})
		out = inviteRow(created.Data)
		return err
	})
	return out, err
}

func (s *Service) AcceptInvite(ctx context.Context, actor, token string) (Membership, error) {
	if !uuid.Valid(actor) {
		return Membership{}, ErrAuth
	}
	if !textLength(token, 128) {
		return Membership{}, ErrInvite
	}
	var out Membership
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		now := s.clock().UTC()
		current, err := tx.FindOne(ctx, invitations, append(pending(now), equal("token", token)))
		if err != nil {
			return err
		}
		invite := inviteRow(current)
		if current == nil || !ValidRole(invite.Role) {
			return ErrInvite
		}
		locked, err := lockActive(ctx, tx, invite.WorkspaceID)
		if err != nil {
			return err
		}
		if !locked {
			return ErrInvite
		}
		accountLocked, err := resourcewire.LockOwner(ctx, tx, actor)
		if err != nil {
			return err
		}
		if !accountLocked {
			return ErrInvite
		}
		account, err := tx.FindByID(ctx, "users", actor)
		if err != nil {
			return err
		}
		if account == nil || !strings.EqualFold(strings.TrimSpace(text(account["email"])), strings.TrimSpace(invite.Email)) {
			return ErrInvite
		}
		now = s.clock().UTC()
		if _, err := tx.UpdateByID(ctx, table, invite.WorkspaceID, database.Record{"updatedAt": now}); err != nil {
			return err
		}
		claimed, err := tx.UpdateMany(ctx, invitations, append(pending(now), equal("id", invite.ID)), database.Record{"acceptedAt": now})
		if err != nil {
			return err
		}
		if claimed.Affected != 1 {
			return ErrInvite
		}
		existing, err := tx.FindOne(ctx, memberships, membershipID(invite.WorkspaceID, actor))
		if err != nil {
			return err
		}
		if existing != nil {
			out = membershipRow(existing)
			return nil
		}
		created, err := tx.Create(ctx, memberships, database.Record{"workspaceId": invite.WorkspaceID, "userId": actor,
			"role": string(invite.Role), "joinedAt": now})
		out = membershipRow(created.Data)
		return err
	})
	return out, err
}

func (s *Service) ListInvites(ctx context.Context, actor, id string) ([]Invite, error) {
	out := []Invite{}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		caller, err := memberRole(ctx, tx, actor, id, Admin)
		if err != nil {
			return err
		}
		rows, err := tx.FindMany(ctx, invitations, database.FindOptions{Where: append(pending(s.clock().UTC()), equal("workspaceId", id)),
			Order: []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id"}}})
		if err != nil {
			return err
		}
		for _, row := range rows {
			entry := inviteRow(row)
			if RoleAtLeast(caller, entry.Role) {
				out = append(out, entry)
			}
		}
		return nil
	})
	return out, err
}

func (s *Service) RevokeInvite(ctx context.Context, actor, id, inviteID string) error {
	if !uuid.ValidStored(inviteID) {
		return ErrInput
	}
	return s.mutable(ctx, actor, id, Admin, func(ctx context.Context, tx database.DataStore, caller Role) error {
		scope := []database.Condition{equal("workspaceId", id), equal("id", inviteID)}
		target, err := tx.FindOne(ctx, invitations, scope)
		if err != nil || target == nil {
			return err
		}
		if !RoleAtLeast(caller, Role(text(target["role"]))) {
			return ErrGrant
		}
		_, err = tx.DeleteMany(ctx, invitations, scope)
		return err
	})
}

func pending(now time.Time) []database.Condition {
	return []database.Condition{null("acceptedAt"), {Field: "expiresAt", Operator: database.Greater, Value: now, Chronological: true}}
}

func validEmail(raw string) bool {
	return workspaceEmail.MatchString(raw) && textLength(raw, 255)
}

var workspaceEmail = regexp.MustCompile(`^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+\-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$`)

func inviteRow(row database.Record) Invite {
	return Invite{ID: resourcewire.ID(row["id"]), WorkspaceID: resourcewire.ID(row["workspaceId"]), Email: text(row["email"]),
		Role: Role(text(row["role"])), Token: text(row["token"]), CreatedAt: resourcewire.Time(row["createdAt"]),
		ExpiresAt: resourcewire.Time(row["expiresAt"]), AcceptedAt: resourcewire.OptionalTime(row["acceptedAt"])}
}
