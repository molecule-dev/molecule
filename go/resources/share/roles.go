package share

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
)

func expired(value any, now time.Time) bool {
	switch date := value.(type) {
	case nil:
		return false
	case time.Time:
		return !date.After(now)
	case string:
		expiry, err := time.Parse(time.RFC3339Nano, date)
		return err != nil || !expiry.After(now)
	default:
		return true
	}
}

func (s *Service) PrincipalRole(ctx context.Context, ref Ref, principal Principal) (Role, error) {
	if !ref.valid() {
		return "", ErrRef
	}
	if !principal.valid() {
		return "", ErrInput
	}
	row, err := s.store.FindOne(ctx, grants, append(ref.scope(), eq("principalType", principal.Type), eq("principalId", principal.ID)))
	if err != nil || row == nil || expired(row["expiresAt"], s.clock()) {
		return "", err
	}
	role := Role(asText(row, "role"))
	if rank(role) == 0 {
		return "", nil
	}
	return role, nil
}

// RoleForActor resolves server-provided memberships for the authenticated actor.
func (s *Service) RoleForActor(ctx context.Context, ref Ref, actor string) (Role, error) {
	var teams []string
	if actor != "" && s.teams != nil {
		var err error
		teams, err = s.teams(ctx, actor)
		if err != nil {
			return "", err
		}
	}
	return s.EffectiveRole(ctx, ref, actor, teams)
}

// EffectiveRole accepts only team IDs established by trusted application code.
func (s *Service) EffectiveRole(ctx context.Context, ref Ref, actor string, teams []string) (Role, error) {
	if !ref.valid() {
		return "", ErrRef
	}
	if len(teams) > 1000 || actor != "" && !validReference(actor) {
		return "", ErrInput
	}
	ids := []string{"*"}
	if actor != "" {
		ids = append(ids, actor)
	}
	membership := make(map[string]bool, len(teams))
	for _, team := range teams {
		if !validReference(team) {
			return "", ErrInput
		}
		if !membership[team] {
			membership[team] = true
			ids = append(ids, team)
		}
	}
	where := append(ref.scope(), database.Condition{Field: "principalId", Operator: database.In, Value: ids})
	rows, err := s.store.FindMany(ctx, grants, database.FindOptions{Where: where})
	if err != nil {
		return "", err
	}
	now := s.clock()
	var best Role
	for _, row := range rows {
		principal := Principal{Type: PrincipalType(asText(row, "principalType")), ID: asText(row, "principalId")}
		role := Role(asText(row, "role"))
		isCandidate := principal.Type == User && principal.ID == actor || principal.Type == Team && membership[principal.ID] ||
			principal.Type == Public && principal.ID == "*"
		if isCandidate && !expired(row["expiresAt"], now) && CompareRoles(role, best) > 0 {
			best = role
		}
	}
	return best, nil
}

func (s *Service) RequireRole(ctx context.Context, ref Ref, required Role, actor string, teams []string) error {
	ok, err := s.CanAccess(ctx, ref, required, actor, teams)
	if err == nil && !ok {
		return ErrForbidden
	}
	return err
}

// CanAccess reports whether the actor's strongest active role meets the required role.
func (s *Service) CanAccess(ctx context.Context, ref Ref, required Role, actor string, teams []string) (bool, error) {
	actual, err := s.EffectiveRole(ctx, ref, actor, teams)
	return RoleSatisfies(actual, required), err
}

func (s *Service) ListGrantsForUser(ctx context.Context, actor string) ([]Grant, error) {
	if !validReference(actor) {
		return nil, ErrInput
	}
	where := []database.Condition{eq("principalType", User), eq("principalId", actor)}
	rows, err := s.store.FindMany(ctx, grants, database.FindOptions{Where: where,
		Order: []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Grant, 0, len(rows))
	now := s.clock()
	for _, row := range rows {
		if !expired(row["expiresAt"], now) && rank(Role(asText(row, "role"))) != 0 {
			result = append(result, grantFromRow(row))
		}
	}
	return result, nil
}
