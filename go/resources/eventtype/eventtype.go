package eventtype

import (
	"context"
	"errors"
	"maps"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const events = "event_types"

var columns = []string{"id", "owner_id", "name", "slug", "description", "duration_minutes", "location_kind", "location_value",
	"buffer_before_minutes", "buffer_after_minutes", "min_notice_minutes", "max_per_day", "requires_confirmation", "color", "is_active",
	"position", "created_at", "updated_at"}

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

func field(name string, value any) database.Condition {
	return database.Condition{Field: name, Operator: database.Equal, Value: value}
}

func scope(owner, id string) []database.Condition {
	return []database.Condition{field("owner_id", owner), field("id", id)}
}

func list(ctx context.Context, store database.DataStore, where []database.Condition, limit *int) ([]Event, error) {
	rows, err := store.FindMany(ctx, events, database.FindOptions{Where: where, Limit: limit, Select: columns, AsText: []string{"location_value"},
		Order: []database.Order{{Field: "position"}, {Field: "created_at", Chronological: true}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Event, 0, len(rows))
	for _, row := range rows {
		entry, err := fromRow(row)
		if err != nil {
			return nil, err
		}
		result = append(result, entry)
	}
	return result, nil
}

func one(ctx context.Context, store database.DataStore, where []database.Condition) (Event, error) {
	limit := 1
	rows, err := list(ctx, store, where, &limit)
	if err != nil {
		return Event{}, err
	}
	if len(rows) == 0 {
		return Event{}, ErrNotFound
	}
	return rows[0], nil
}

func (s *Service) List(ctx context.Context, owner string, includeInactive bool) ([]Event, error) {
	if !uuid.Valid(owner) {
		return nil, ErrInput
	}
	where := []database.Condition{field("owner_id", owner)}
	if !includeInactive {
		where = append(where, field("is_active", true))
	}
	return list(ctx, s.store, where, nil)
}

func (s *Service) Read(ctx context.Context, owner, id string) (Event, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return Event{}, ErrNotFound
	}
	return one(ctx, s.store, scope(owner, id))
}

func (s *Service) BySlug(ctx context.Context, slug string) (Event, error) {
	if !validSlug(slug) {
		return Event{}, ErrNotFound
	}
	return one(ctx, s.store, []database.Condition{field("slug", slug), field("is_active", true)})
}

func (s *Service) Create(ctx context.Context, owner string, input Input) (Event, error) {
	values, err := input.values(true)
	if err != nil || !uuid.Valid(owner) {
		return Event{}, ErrInput
	}
	now, id := s.clock().UTC(), uuid.New()
	row := database.Record{"id": id, "owner_id": owner, "duration_minutes": 30, "location_kind": Video, "min_notice_minutes": 240,
		"buffer_before_minutes": 0, "buffer_after_minutes": 0, "requires_confirmation": false, "is_active": true, "position": 0,
		"created_at": now, "updated_at": now}
	maps.Copy(row, values)
	var result Event
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := tx.Create(ctx, events, row); err != nil {
			return conflict(err)
		}
		var err error
		result, err = one(ctx, tx, scope(owner, id))
		return err
	})
	return result, err
}

func (s *Service) Update(ctx context.Context, owner, id string, input Input) (Event, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return Event{}, ErrNotFound
	}
	values, err := input.values(false)
	if err != nil {
		return Event{}, err
	}
	values["updated_at"] = s.clock().UTC()
	where := scope(owner, id)
	var result Event
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		updated, err := tx.UpdateMany(ctx, events, where, values)
		if err != nil {
			return conflict(err)
		}
		if updated.Affected != 1 {
			return ErrNotFound
		}
		result, err = one(ctx, tx, where)
		return err
	})
	return result, err
}

func (s *Service) Delete(ctx context.Context, owner, id string) error {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return ErrNotFound
	}
	deleted, err := s.store.DeleteMany(ctx, events, scope(owner, id))
	if err != nil {
		return err
	}
	if deleted.Affected != 1 {
		return ErrNotFound
	}
	return nil
}

func conflict(err error) error {
	var violation *database.UniqueViolation
	if errors.As(err, &violation) {
		return ErrSlug
	}
	return err
}

func (s *Service) Availability(ctx context.Context, slug, date string) (Availability, error) {
	if !validSlug(slug) {
		return Availability{}, ErrNotFound
	}
	if _, err := time.Parse(time.DateOnly, date); err != nil {
		return Availability{}, ErrInput
	}
	var result Availability
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		event, err := one(ctx, tx, []database.Condition{field("slug", slug), field("is_active", true)})
		if err != nil {
			return err
		}
		rules, err := listRules(ctx, tx, event.OwnerID)
		if err != nil {
			return err
		}
		result.DurationMinutes = event.DurationMinutes
		result.Slots, err = GenerateSlots(date, event.DurationMinutes, event.BufferBeforeMinutes, event.BufferAfterMinutes, rules)
		return err
	})
	return result, err
}
