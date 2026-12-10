// Package activityfeed records authenticated application events and read cursors.
package activityfeed

import (
	"context"
	"encoding/json"
	"errors"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const (
	activities       = "activities"
	cursors          = "activity_seen_status"
	maxMetadataBytes = 1 << 20
)

var (
	ErrInput  = errors.New("activity feed: invalid event input")
	ErrCursor = errors.New("activity feed: unknown read position")
	ErrActor  = errors.New("activity feed: authenticated user required")
	latest    = []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id", Descending: true}}
)

type Input struct {
	Action       string         `json:"action"`
	ResourceType string         `json:"resourceType"`
	ResourceID   string         `json:"resourceId"`
	Metadata     map[string]any `json:"metadata"`
}

type Activity struct {
	ID           string         `json:"id"`
	ActorID      string         `json:"actorId"`
	Action       string         `json:"action"`
	ResourceType string         `json:"resourceType"`
	ResourceID   string         `json:"resourceId"`
	Metadata     map[string]any `json:"metadata"`
	CreatedAt    string         `json:"createdAt"`
}

type Filter struct {
	ResourceType string
	ResourceID   string
	Action       string
	Limit        int
	Offset       int
}

type Pagination struct {
	Limit, Offset int
}

type FeedQuery struct {
	Pagination
	ResourceType, Action *string
}

type Page struct {
	Data   []Activity `json:"data"`
	Total  int64      `json:"total"`
	Limit  int        `json:"limit"`
	Offset int        `json:"offset"`
}

type Service struct {
	store database.TransactionalDataStore
	clock func() time.Time
}

func New(store database.TransactionalDataStore, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, clock: clock}
}

func (s *Service) Log(ctx context.Context, actor string, input Input) (Activity, error) {
	if !uuid.Valid(actor) {
		return Activity{}, ErrActor
	}
	for _, value := range []string{input.Action, input.ResourceType, input.ResourceID} {
		if length := utf8.RuneCountInString(value); length == 0 || length > maxFieldLength {
			return Activity{}, ErrInput
		}
	}
	var metadata any
	if input.Metadata != nil {
		raw, err := json.Marshal(input.Metadata)
		if err != nil || len(raw) > maxMetadataBytes {
			return Activity{}, ErrInput
		}
		metadata = string(raw)
	}
	var result Activity
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		now, err := s.createdAt(ctx, tx)
		if err != nil {
			return err
		}
		row, err := tx.Create(ctx, activities, database.Record{"id": uuid.New(), "actorId": actor, "action": input.Action,
			"resourceType": input.ResourceType, "resourceId": input.ResourceID, "metadata": metadata, "createdAt": now})
		if err != nil {
			return err
		}
		result = fromRecord(row.Data)
		return nil
	})
	return result, err
}

func (s *Service) createdAt(ctx context.Context, tx database.DataStore) (time.Time, error) {
	lock, err := tx.UpdateMany(ctx, "activity_feed_lock", []database.Condition{equal("id", activities)}, database.Record{"id": activities})
	if err != nil {
		return time.Time{}, err
	}
	if lock.Affected != 1 {
		return time.Time{}, errors.New("activity feed: event sequence is unavailable")
	}
	now := s.clock().UTC().Truncate(time.Millisecond)
	limit := 1
	rows, err := tx.FindMany(ctx, activities, database.FindOptions{Select: []string{"createdAt"}, Order: latest, Limit: &limit})
	if err == nil && len(rows) != 0 {
		prior, parseErr := time.Parse(time.RFC3339Nano, resourcewire.Time(rows[0]["createdAt"]))
		if parseErr == nil && !now.After(prior) {
			now = prior.Add(time.Millisecond)
		}
	}
	return now, err
}

func (s *Service) List(ctx context.Context, viewer string, filter Filter) (Page, error) {
	var where []database.Condition
	for _, field := range []struct{ name, value string }{{"resourceType", filter.ResourceType}, {"resourceId", filter.ResourceID}, {"action", filter.Action}} {
		if field.value != "" {
			where = append(where, equal(field.name, field.value))
		}
	}
	return s.list(ctx, viewer, Pagination{filter.Limit, filter.Offset}, where)
}

// Feed lists activities across actors. A present empty filter is applied as supplied.
func (s *Service) Feed(ctx context.Context, viewer string, options FeedQuery) (Page, error) {
	var where []database.Condition
	if options.ResourceType != nil {
		where = append(where, equal("resourceType", *options.ResourceType))
	}
	if options.Action != nil {
		where = append(where, equal("action", *options.Action))
	}
	return s.list(ctx, viewer, options.Pagination, where)
}

// Timeline restricts the results to a single resource and requires both identifiers.
func (s *Service) Timeline(ctx context.Context, viewer, resourceType, resourceID string, options Pagination) (Page, error) {
	if resourceType == "" || resourceID == "" {
		return Page{}, ErrInput
	}
	return s.list(ctx, viewer, options, []database.Condition{equal("resourceType", resourceType), equal("resourceId", resourceID)})
}

func (s *Service) list(ctx context.Context, viewer string, options Pagination, where []database.Condition) (Page, error) {
	if !uuid.Valid(viewer) {
		return Page{}, ErrActor
	}
	if options.Limit == 0 {
		options.Limit = 20
	}
	limit := min(500, max(1, options.Limit))
	rows, err := s.store.FindMany(ctx, activities, database.FindOptions{Where: where, Order: latest, Limit: &limit, Offset: max(0, options.Offset)})
	if err != nil {
		return Page{}, err
	}
	total, err := s.store.Count(ctx, activities, where)
	if err != nil {
		return Page{}, err
	}
	page := Page{Data: make([]Activity, len(rows)), Total: total, Limit: limit, Offset: options.Offset}
	for i, row := range rows {
		page.Data[i] = fromRecord(row)
	}
	return page, nil
}

func (s *Service) MarkSeen(ctx context.Context, viewer, id string) error {
	if !uuid.Valid(viewer) {
		return ErrActor
	}
	if !uuid.ValidStored(id) {
		return ErrCursor
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := resourcewire.LockOwner(ctx, tx, viewer)
		if err != nil {
			return err
		}
		if !locked {
			return ErrActor
		}
		target, err := tx.FindByID(ctx, activities, id)
		if err != nil {
			return err
		}
		position := id
		if target != nil {
			position = resourcewire.ID(target["id"])
		}
		cursor, err := tx.FindOne(ctx, cursors, []database.Condition{equal("userId", viewer)})
		if err != nil {
			return err
		}
		if cursor == nil {
			_, err := tx.Create(ctx, cursors, database.Record{"userId": viewer, "lastSeenActivityId": position, "updatedAt": s.clock().UTC()})
			return err
		}
		_, err = tx.UpdateMany(ctx, cursors, []database.Condition{equal("userId", viewer)}, database.Record{"lastSeenActivityId": position, "updatedAt": s.clock().UTC()})
		return err
	})
}

func (s *Service) Unseen(ctx context.Context, viewer string) (int64, error) {
	if !uuid.Valid(viewer) {
		return 0, ErrActor
	}
	cursor, err := s.store.FindOne(ctx, cursors, []database.Condition{equal("userId", viewer)})
	if err != nil {
		return 0, err
	}
	if cursor == nil {
		return s.store.Count(ctx, activities, nil)
	}
	row, err := s.store.FindByID(ctx, activities, resourcewire.ID(cursor["lastSeenActivityId"]))
	if err != nil {
		return 0, err
	}
	if row == nil {
		return s.store.Count(ctx, activities, nil)
	}
	return s.store.Count(ctx, activities, []database.Condition{
		{Field: "createdAt", Operator: database.Greater, Value: row["createdAt"], Chronological: true},
	})
}

func fromRecord(row database.Record) Activity {
	a := Activity{ID: resourcewire.ID(row["id"]), ActorID: resourcewire.ID(row["actorId"]), Action: resourcewire.ID(row["action"]),
		ResourceType: resourcewire.ID(row["resourceType"]), ResourceID: resourcewire.ID(row["resourceId"]), CreatedAt: resourcewire.Time(row["createdAt"])}
	switch data := row["metadata"].(type) {
	case map[string]any:
		a.Metadata = data
	case string:
		_ = json.Unmarshal([]byte(data), &a.Metadata)
	case []byte:
		_ = json.Unmarshal(data, &a.Metadata)
	}
	return a
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
