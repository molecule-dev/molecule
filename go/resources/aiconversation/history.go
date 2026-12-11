package aiconversation

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "conversations"

type Service struct {
	store     database.TransactionalDataStore
	provider  ai.Provider
	models    []string
	analytics analytics.Tracker
	clock     func() time.Time
}

func New(store database.TransactionalDataStore, provider ai.Provider, models []string, tracker analytics.Tracker, clock func() time.Time) (*Service, error) {
	if store == nil {
		return nil, errors.New("conversation: transactional store required")
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, provider, slices.Clone(models), tracker, clock}, nil
}

func eq(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func scope(user, project string) []database.Condition {
	return []database.Condition{eq("id", project), eq("userId", user)}
}

func (s *Service) Authorize(ctx context.Context, user, project string) error {
	if !uuid.Valid(user) || !uuid.Valid(project) {
		return ErrForbidden
	}
	row, err := s.store.FindOne(ctx, "projects", scope(user, project))
	if err != nil || row == nil {
		return ErrForbidden
	}
	return nil
}

func (s *Service) edit(ctx context.Context, user, project string, fn func(context.Context, database.DataStore) error) error {
	if !uuid.Valid(user) || !uuid.Valid(project) {
		return ErrForbidden
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		lock, err := tx.UpdateMany(ctx, "projects", scope(user, project), database.Record{"id": project})
		if err != nil {
			return err
		}
		if lock.Affected != 1 {
			return ErrForbidden
		}
		return fn(ctx, tx)
	})
}

func fromRow(row database.Record) Conversation {
	// Old conversation rows can contain strings or JSON with an outdated shape.
	// Keep those projects readable without changing the stored fields on read.
	messages, err := resourcewire.DecodeJSON[[]Message](row["messages"])
	if err != nil || messages == nil {
		messages = []Message{}
	}
	state, err := resourcewire.DecodeJSON[Context](row["aiContext"])
	if err != nil {
		state = Context{}
	}
	return Conversation{ID: resourcewire.ID(row["id"]), ProjectID: resourcewire.ID(row["projectId"]), Messages: messages, Context: state,
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func lookup(ctx context.Context, store database.DataStore, project, id string) (Conversation, error) {
	where := []database.Condition{eq("projectId", project)}
	if id != "" {
		if !uuid.Valid(id) {
			return Conversation{}, ErrNotFound
		}
		where = append(where, eq("id", id))
	}
	limit := 1
	rows, err := store.FindMany(ctx, table, database.FindOptions{Where: where, Limit: &limit,
		Order: []database.Order{{Field: "createdAt", Chronological: true}, {Field: "id"}}})
	if err != nil {
		return Conversation{}, err
	}
	if len(rows) == 0 {
		return Conversation{}, ErrNotFound
	}
	return fromRow(rows[0]), nil
}

func (s *Service) Read(ctx context.Context, user, project string) (Conversation, error) {
	if err := s.Authorize(ctx, user, project); err != nil {
		return Conversation{}, err
	}
	return lookup(ctx, s.store, project, "")
}

func (s *Service) History(ctx context.Context, user, project string) ([]Message, error) {
	value, err := s.Read(ctx, user, project)
	if errors.Is(err, ErrNotFound) {
		return []Message{}, nil
	}
	return value.Messages, err
}

func (s *Service) UpdateContext(ctx context.Context, user, project string, next *Context) (Conversation, error) {
	if err := s.Authorize(ctx, user, project); err != nil {
		return Conversation{}, err
	}
	var result Conversation
	err := s.edit(ctx, user, project, func(ctx context.Context, tx database.DataStore) error {
		value, err := lookup(ctx, tx, project, "")
		if err != nil {
			return err
		}
		now := s.clock().UTC()
		changed := database.Record{"updatedAt": now}
		if next != nil {
			state, err := json.Marshal(next)
			if err != nil {
				return err
			}
			changed["aiContext"] = string(state)
			value.Context = *next
		}
		if _, err := tx.UpdateByID(ctx, table, value.ID, changed); err != nil {
			return err
		}
		value.UpdatedAt = resourcewire.Time(now)
		result = value
		return nil
	})
	if err == nil {
		s.track(ctx, "conversation.context_updated", project, result.ID, nil)
	}
	return result, err
}

func (s *Service) Clear(ctx context.Context, user, project, id string) error {
	if err := s.Authorize(ctx, user, project); err != nil {
		return err
	}
	var removed string
	err := s.edit(ctx, user, project, func(ctx context.Context, tx database.DataStore) error {
		where := []database.Condition{eq("projectId", project)}
		if id != "" {
			if !uuid.Valid(id) {
				return nil
			}
			where = append(where, eq("id", id))
		}
		limit := 2
		found, err := tx.FindMany(ctx, table, database.FindOptions{Where: where, Select: []string{"id"}, Limit: &limit})
		if err != nil || len(found) == 0 {
			return err
		}
		if len(found) > 1 {
			return ErrIDRequired
		}
		removed = resourcewire.ID(found[0]["id"])
		_, err = tx.DeleteMany(ctx, table, []database.Condition{eq("id", removed), eq("projectId", project)})
		return err
	})
	if err == nil && removed != "" {
		s.track(ctx, "conversation.cleared", project, removed, nil)
	}
	return err
}

func (s *Service) track(ctx context.Context, name, project, conversation string, properties analytics.Properties) {
	if s.analytics == nil {
		return
	}
	if properties == nil {
		properties = make(analytics.Properties)
	}
	properties["projectId"], properties["conversationId"] = project, conversation
	bounded, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	_ = s.analytics.Track(bounded, analytics.Event{Name: name, Properties: properties})
}
