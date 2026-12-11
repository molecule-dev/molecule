package meeting

import (
	"context"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func (s *Service) ListActions(ctx context.Context, owner, id string) ([]ActionItem, error) {
	result := []ActionItem{}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := lookup(ctx, tx, owner, id); err != nil {
			return err
		}
		rows, err := tx.FindMany(ctx, actions, database.FindOptions{Where: []database.Condition{field("meeting_id", strings.ToLower(id))},
			Order: []database.Order{{Field: "created_at", Chronological: true}, {Field: "id"}}})
		if err != nil {
			return err
		}
		for _, row := range rows {
			result = append(result, actionFromRow(row))
		}
		return nil
	})
	return result, err
}

func (s *Service) CreateAction(ctx context.Context, owner, id string, input ActionUpdate) (ActionItem, error) {
	input.IsCompleted = resourcewire.Optional[*bool]{}
	values, err := input.values()
	if err != nil || values["description"] == nil {
		return ActionItem{}, ErrInput
	}
	var result ActionItem
	err = s.withLockedMeeting(ctx, owner, id, func(ctx context.Context, tx database.DataStore, _ database.Record) error {
		now := s.clock().UTC()
		values["id"], values["meeting_id"], values["is_completed"] = uuid.New(), strings.ToLower(id), false
		values["created_at"], values["updated_at"] = now, now
		row, err := tx.Create(ctx, actions, values)
		if err != nil {
			return err
		}
		result = actionFromRow(row.Data)
		return nil
	})
	return result, err
}

func (s *Service) UpdateAction(ctx context.Context, owner, id, actionID string, input ActionUpdate) (ActionItem, error) {
	if !uuid.Valid(actionID) {
		return ActionItem{}, ErrItem
	}
	actionID = strings.ToLower(actionID)
	values, err := input.values()
	if err != nil {
		return ActionItem{}, err
	}
	var result ActionItem
	err = s.withLockedMeeting(ctx, owner, id, func(ctx context.Context, tx database.DataStore, _ database.Record) error {
		where := []database.Condition{field("meeting_id", strings.ToLower(id)), field("id", actionID)}
		values["updated_at"] = s.clock().UTC()
		row, err := tx.UpdateMany(ctx, actions, where, values)
		if err != nil {
			return err
		}
		if row.Affected != 1 {
			return ErrItem
		}
		updated, err := tx.FindOne(ctx, actions, where)
		if err != nil {
			return err
		}
		if updated == nil {
			return ErrItem
		}
		result = actionFromRow(updated)
		return nil
	})
	return result, err
}

func (s *Service) DeleteAction(ctx context.Context, owner, id, actionID string) error {
	if !uuid.Valid(actionID) {
		return ErrItem
	}
	actionID = strings.ToLower(actionID)
	return s.withLockedMeeting(ctx, owner, id, func(ctx context.Context, tx database.DataStore, _ database.Record) error {
		row, err := tx.DeleteMany(ctx, actions, []database.Condition{field("meeting_id", strings.ToLower(id)), field("id", actionID)})
		if err != nil {
			return err
		}
		if row.Affected != 1 {
			return ErrItem
		}
		return nil
	})
}

func (input ActionUpdate) values() (database.Record, error) {
	values := database.Record{}
	if input.Description.Set {
		if input.Description.Value == nil || !nonempty(*input.Description.Value, 2000) {
			return nil, ErrInput
		}
		values["description"] = *input.Description.Value
	}
	if input.Assignee.Set {
		if input.Assignee.Value != nil {
			if !bounded(*input.Assignee.Value, 255) {
				return nil, ErrInput
			}
			values["assignee"] = *input.Assignee.Value
		} else {
			values["assignee"] = nil
		}
	}
	if input.SourceExcerpt.Set {
		if input.SourceExcerpt.Value != nil {
			if !bounded(*input.SourceExcerpt.Value, 2<<20) {
				return nil, ErrInput
			}
			values["source_excerpt"] = *input.SourceExcerpt.Value
		} else {
			values["source_excerpt"] = nil
		}
	}
	if input.DueDate.Set {
		if input.DueDate.Value == nil {
			values["due_date"] = nil
		} else {
			date, err := parseDateTime(*input.DueDate.Value)
			if err != nil {
				return nil, err
			}
			values["due_date"] = date.Format(time.DateOnly)
		}
	}
	if input.IsCompleted.Set {
		if input.IsCompleted.Value == nil {
			return nil, ErrInput
		}
		values["is_completed"] = *input.IsCompleted.Value
	}
	return values, nil
}
