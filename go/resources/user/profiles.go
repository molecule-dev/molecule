// Package user provides the public records and account operations for the user resource.
package user

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

const Table = "users"

const (
	MaxBioLength    = 1000
	MaxAvatarLength = 256 * 1024
)

type PublicProfile struct {
	ID       string  `json:"id"`
	Username *string `json:"username"`
	Name     *string `json:"name"`
	Bio      *string `json:"bio"`
	Avatar   *string `json:"avatar"`
}

type ProfileStore interface {
	FindMany(context.Context, string, database.FindOptions) ([]database.Record, error)
}

// GetPublicProfiles projects public fields for all unique IDs in one query.
// An empty table name selects users. The lookup keeps no state between calls.
func GetPublicProfiles(ctx context.Context, store ProfileStore, userIDs []string, table string) (map[string]*PublicProfile, error) {
	profiles := make(map[string]*PublicProfile)
	if len(userIDs) == 0 {
		return profiles, nil
	}
	if store == nil {
		return nil, errors.New("user: public profile store is required")
	}
	if table == "" {
		table = Table
	}
	ids := make([]string, 0, len(userIDs))
	seen := make(map[string]struct{}, len(userIDs))
	for _, id := range userIDs {
		if _, present := seen[id]; !present {
			ids = append(ids, id)
			seen[id] = struct{}{}
		}
	}
	rows, err := store.FindMany(ctx, table, database.FindOptions{Select: []string{"id", "username", "name", "bio", "avatar"},
		Where: []database.Condition{{Field: "id", Operator: database.In, Value: ids}}})
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		profile := publicProfile(row)
		profiles[profile.ID] = &profile
	}
	return profiles, nil
}

func publicProfile(row database.Record) PublicProfile {
	return PublicProfile{ID: resourcewire.ID(row["id"]), Username: resourcewire.OptionalString(row["username"]), Name: resourcewire.OptionalString(row["name"]),
		Bio: resourcewire.OptionalString(row["bio"]), Avatar: resourcewire.OptionalString(row["avatar"])}
}
