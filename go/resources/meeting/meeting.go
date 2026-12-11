package meeting

import (
	"context"
	"math"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const meetings = "meetings"
const actions = "meeting_action_items"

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

func (s *Service) List(ctx context.Context, owner string, status Status, page, limit int) (Page, error) {
	if !uuid.Valid(owner) || page < 1 || limit < 0 || limit > 1000 || limit > 0 && page-1 > math.MaxInt/limit {
		return Page{}, ErrInput
	}
	owner = strings.ToLower(owner)
	if status != "" && !status.Valid() {
		return Page{Data: []Meeting{}}, nil
	}
	where := []database.Condition{field("owner_id", owner)}
	if status != "" {
		where = append(where, field("status", status))
	}
	result := Page{Data: []Meeting{}}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		rows, err := tx.FindMany(ctx, meetings, database.FindOptions{Where: where, Limit: &limit, Offset: (page - 1) * limit,
			Order: []database.Order{{Field: "scheduled_at", Descending: true, Chronological: true, NullsFirst: true}, {Field: "id"}}})
		if err != nil {
			return err
		}
		for _, row := range rows {
			item, err := fromRow(row)
			if err != nil {
				return err
			}
			result.Data = append(result.Data, item)
		}
		result.Total, err = tx.Count(ctx, meetings, where)
		return err
	})
	return result, err
}

func lookup(ctx context.Context, store database.DataStore, owner, id string) (database.Record, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return nil, ErrNotFound
	}
	owner, id = strings.ToLower(owner), strings.ToLower(id)
	row, err := store.FindOne(ctx, meetings, scope(owner, id))
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, ErrNotFound
	}
	return row, nil
}

func (s *Service) Read(ctx context.Context, owner, id string) (Meeting, error) {
	row, err := lookup(ctx, s.store, owner, id)
	if err != nil {
		return Meeting{}, err
	}
	return fromRow(row)
}

func (s *Service) Create(ctx context.Context, owner string, input Create) (Meeting, error) {
	if !uuid.Valid(owner) || !nonempty(input.Title, 255) || input.Description != nil && !bounded(*input.Description, 2000) {
		return Meeting{}, ErrInput
	}
	owner = strings.ToLower(owner)
	scheduled, err := timestamp(input.ScheduledAt)
	if err != nil {
		return Meeting{}, err
	}
	attendees, err := attendeesJSON(input.Attendees)
	if err != nil {
		return Meeting{}, err
	}
	status := Completed
	var scheduledVal any
	if scheduled != nil {
		status = Scheduled
		scheduledVal = *scheduled
	}
	var descVal any
	if input.Description != nil {
		descVal = *input.Description
	}
	now := s.clock().UTC()
	row, err := s.store.Create(ctx, meetings, database.Record{"id": uuid.New(), "owner_id": owner, "title": input.Title,
		"description": descVal, "status": status, "scheduled_at": scheduledVal, "duration_seconds": 0, "attendees": attendees,
		"created_at": now, "updated_at": now})
	if err != nil {
		return Meeting{}, err
	}
	return fromRow(row.Data)
}

func (s *Service) Update(ctx context.Context, owner, id string, input Update) (Meeting, error) {
	values, err := input.values()
	if err != nil {
		return Meeting{}, err
	}
	var result Meeting
	err = s.withLockedMeeting(ctx, owner, id, func(ctx context.Context, tx database.DataStore, row database.Record) error {
		if err := setDuration(row, values); err != nil {
			return err
		}
		values["updated_at"] = s.clock().UTC()
		updated, err := tx.UpdateByID(ctx, meetings, strings.ToLower(id), values)
		if err != nil {
			return err
		}
		result, err = fromRow(updated.Data)
		return err
	})
	return result, err
}

func (s *Service) withLockedMeeting(ctx context.Context, owner, id string, operation func(context.Context, database.DataStore, database.Record) error) error {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return ErrNotFound
	}
	owner, id = strings.ToLower(owner), strings.ToLower(id)
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := tx.UpdateMany(ctx, meetings, scope(owner, id), database.Record{"id": id})
		if err != nil {
			return err
		}
		if locked.Affected != 1 {
			return ErrNotFound
		}
		row, err := lookup(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		return operation(ctx, tx, row)
	})
}

func (s *Service) Delete(ctx context.Context, owner, id string) error {
	return s.withLockedMeeting(ctx, owner, id, func(ctx context.Context, tx database.DataStore, _ database.Record) error {
		meetingID := strings.ToLower(id)
		if _, err := tx.DeleteMany(ctx, actions, []database.Condition{field("meeting_id", meetingID)}); err != nil {
			return err
		}
		_, err := tx.DeleteByID(ctx, meetings, meetingID)
		return err
	})
}
