// Package follow implements public polymorphic followers and private following lists.
package follow

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "follows"

// Relationship describes a user following a canonical target identifier.
type Relationship struct {
	ID         string `json:"id"`
	FollowerID string `json:"followerId"`
	TargetType string `json:"targetType"`
	TargetID   string `json:"targetId"`
	CreatedAt  string `json:"createdAt"`
	UpdatedAt  string `json:"updatedAt"`
}

// Page is the shared followers and following list envelope.
type Page struct {
	Data   []Relationship `json:"data"`
	Total  int64          `json:"total"`
	Limit  int            `json:"limit"`
	Offset int            `json:"offset"`
}

// Service implements follow operations through the application data store.
type Service struct {
	store database.DataStore
	clock func() time.Time
}

func New(store database.DataStore, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, clock: clock}
}

func (s *Service) Follow(ctx context.Context, viewer, kind, id string) (Relationship, error) {
	if viewer == "" || !resourcewire.ReferenceSegment(kind) || !resourcewire.ReferenceSegment(id) {
		return Relationship{}, errors.New("follow: invalid follower or target")
	}
	now := s.clock().UTC()
	item, err := resourcewire.ReadOrCreate(ctx, s.store, table, reference(viewer, kind, id), database.Record{
		"id": uuid.New(), "followerId": viewer, "targetType": kind, "targetId": id, "createdAt": now, "updatedAt": now,
	})
	if err != nil {
		return Relationship{}, err
	}
	return decode(item)
}

func (s *Service) Unfollow(ctx context.Context, viewer, kind, id string) error {
	_, err := s.store.DeleteMany(ctx, table, reference(viewer, kind, id))
	return err
}

func (s *Service) IsFollowing(ctx context.Context, viewer, kind, id string) (bool, error) {
	if viewer == "" {
		return false, nil
	}
	row, err := s.store.FindOne(ctx, table, reference(viewer, kind, id))
	return row != nil, err
}

func (s *Service) FollowedIDs(ctx context.Context, viewer, kind string, ids []string) (map[string]struct{}, error) {
	result := make(map[string]struct{})
	if viewer == "" || len(ids) == 0 {
		return result, nil
	}
	uniqueSet := make(map[string]struct{}, len(ids))
	unique := make([]string, 0, len(ids))
	for _, id := range ids {
		if _, present := uniqueSet[id]; !present {
			uniqueSet[id] = struct{}{}
			unique = append(unique, id)
		}
	}
	// Use bounded parameter lists for databases with a low bind-variable cap.
	for batch := range slices.Chunk(unique, 500) {
		rows, err := s.store.FindMany(ctx, table, database.FindOptions{Where: []database.Condition{
			equal("followerId", viewer), equal("targetType", kind), {Field: "targetId", Operator: database.In, Value: batch},
		}, Select: []string{"targetId"}})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			if id, ok := row["targetId"].(string); ok {
				result[id] = struct{}{}
			}
		}
	}
	return result, nil
}

func (s *Service) Followers(ctx context.Context, kind, id string, limit, offset int) (Page, error) {
	return s.page(ctx, target(kind, id), limit, offset)
}

func (s *Service) Following(ctx context.Context, viewer string, limit, offset int) (Page, error) {
	return s.page(ctx, []database.Condition{equal("followerId", viewer)}, limit, offset)
}

func (s *Service) FollowerCount(ctx context.Context, kind, id string) (int64, error) {
	return s.store.Count(ctx, table, target(kind, id))
}

func (s *Service) FollowingCount(ctx context.Context, viewer string) (int64, error) {
	return s.store.Count(ctx, table, []database.Condition{equal("followerId", viewer)})
}

func (s *Service) page(ctx context.Context, where []database.Condition, limit, offset int) (Page, error) {
	if limit == 0 {
		limit = 20
	}
	limit, offset = min(max(1, limit), 500), max(0, offset)
	rows, err := s.store.FindMany(ctx, table, database.FindOptions{
		Where: where, Order: []database.Order{{Field: "createdAt", Descending: true}, {Field: "id"}}, Limit: &limit, Offset: offset,
	})
	if err != nil {
		return Page{}, err
	}
	results := make([]Relationship, 0, len(rows))
	for _, row := range rows {
		item, err := decode(row)
		if err != nil {
			return Page{}, err
		}
		results = append(results, item)
	}
	total, err := s.store.Count(ctx, table, where)
	return Page{Data: results, Total: total, Limit: limit, Offset: offset}, err
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func target(kind, id string) []database.Condition {
	return []database.Condition{equal("targetType", kind), equal("targetId", id)}
}

func reference(viewer, kind, id string) []database.Condition {
	return append(target(kind, id), equal("followerId", viewer))
}

func decode(row database.Record) (Relationship, error) {
	id, follower := resourcewire.ID(row["id"]), resourcewire.ID(row["followerId"])
	if id == "" || follower == "" {
		return Relationship{}, errors.New("follow: invalid persisted relationship")
	}
	item := Relationship{ID: id, FollowerID: follower, CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
	item.TargetType, _ = row["targetType"].(string)
	item.TargetID, _ = row["targetId"].(string)
	return item, nil
}
