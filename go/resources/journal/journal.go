package journal

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/encryption"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const entries = "journal_entries"
const moodTable = "mood_entries"

type Service struct {
	store      database.TransactionalDataStore
	encryption encryption.Provider
	clock      func() time.Time
}

func New(store database.TransactionalDataStore, protected encryption.Provider, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, encryption: protected, clock: clock}
}

func equal(key string, value any) database.Condition {
	return database.Condition{Field: key, Operator: database.Equal, Value: value}
}

func since(key string, at time.Time) database.Condition {
	return database.Condition{Field: key, Operator: database.AtLeast, Value: at, Chronological: true}
}

func before(key string, at time.Time) database.Condition {
	return database.Condition{Field: key, Operator: database.Less, Value: at, Chronological: true}
}

func owned(ctx context.Context, store database.DataStore, user, id string) (database.Record, error) {
	if !uuid.Valid(user) || !uuid.Valid(id) {
		return nil, ErrNotFound
	}
	row, err := store.FindOne(ctx, entries, []database.Condition{equal("id", id), equal("user_id", user)})
	if row == nil && err == nil {
		err = ErrNotFound
	}
	return row, err
}

func (s *Service) List(ctx context.Context, user string, limit int) ([]Entry, error) {
	if !uuid.Valid(user) {
		return nil, ErrNotFound
	}
	if limit == 0 {
		limit = 100
	}
	return s.page(ctx, s.store, user, min(200, max(1, limit)), 0)
}

func (s *Service) page(ctx context.Context, store database.DataStore, user string, limit, offset int) ([]Entry, error) {
	rows, err := store.FindMany(ctx, entries, database.FindOptions{Where: []database.Condition{equal("user_id", user)},
		Order: []database.Order{{Field: "written_at", Descending: true, Chronological: true}, {Field: "id"}}, Limit: &limit, Offset: offset})
	if err != nil {
		return nil, err
	}
	return s.shapeMany(ctx, store, user, rows)
}

func (s *Service) Read(ctx context.Context, user, id string) (Entry, error) {
	row, err := owned(ctx, s.store, user, id)
	if err != nil {
		return Entry{}, err
	}
	return s.shapeOne(ctx, s.store, user, row)
}

func (s *Service) writeBody(user, body string, columns database.Record) error {
	columns["word_count"] = len(words(body))
	columns["body"], columns["body_encrypted"], columns["body_iv"] = body, nil, nil
	if s.encryption != nil {
		ciphertext, err := s.encryption.Encrypt(body, user)
		if err != nil || ciphertext == "" {
			return ErrEncryption
		}
		columns["body"], columns["body_encrypted"] = nil, ciphertext
	}
	return nil
}

func (s *Service) Create(ctx context.Context, user string, input Input) (Entry, error) {
	if !uuid.Valid(user) {
		return Entry{}, ErrNotFound
	}
	date, err := input.validate(true)
	if err != nil {
		return Entry{}, err
	}
	now := s.clock().UTC()
	if date.IsZero() {
		date = now
	}
	tags := input.Tags.Value
	if tags == nil {
		tags = []string{}
	}
	storedTags, err := resourcewire.JSONText(tags, false)
	if err != nil {
		return Entry{}, err
	}
	id := uuid.New()
	columns := database.Record{"id": id, "user_id": user, "written_at": date, "title": input.Title.Value, "prompt_id": input.Prompt.Value,
		"activity_ids": "[]", "tags": storedTags, "is_private": true, "created_at": now}
	if err := s.writeBody(user, *input.Body.Value, columns); err != nil {
		return Entry{}, err
	}
	var result Entry
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lockOwner(ctx, tx, user); err != nil {
			return err
		}
		var moodID string
		if input.Mood.Value != nil {
			moodID, err = dailyMood(ctx, tx, user, now, *input.Mood.Value)
			if err != nil {
				return err
			}
			columns["mood_id"] = moodID
		}
		row, err := tx.Create(ctx, entries, columns)
		if err != nil {
			return err
		}
		if moodID != "" {
			_, err = tx.UpdateMany(ctx, moodTable, []database.Condition{equal("id", moodID), equal("user_id", user)},
				database.Record{"journal_entry_id": id})
			if err != nil {
				return err
			}
		}
		result, err = s.shapeOne(ctx, tx, user, row.Data)
		return err
	})
	return result, err
}

func lockOwner(ctx context.Context, store database.DataStore, user string) error {
	locked, err := resourcewire.LockOwner(ctx, store, user)
	if err == nil && !locked {
		return ErrNotFound
	}
	return err
}

func (s *Service) Update(ctx context.Context, user, id string, input Input) (Entry, error) {
	if !uuid.Valid(user) || !uuid.Valid(id) {
		return Entry{}, ErrNotFound
	}
	if _, err := input.validate(false); err != nil {
		return Entry{}, err
	}
	var result Entry
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lockOwner(ctx, tx, user); err != nil {
			return err
		}
		current, err := owned(ctx, tx, user, id)
		if err != nil {
			return err
		}
		now := s.clock().UTC()
		values := database.Record{"updated_at": now}
		if input.Title.Set {
			values["title"] = input.Title.Value
		}
		if input.Body.Set {
			if s.encryption == nil && textValue(current, "body_encrypted") != "" {
				return ErrEncryption
			}
			if err := s.writeBody(user, *input.Body.Value, values); err != nil {
				return err
			}
		}
		if input.Tags.Set {
			tags, err := resourcewire.JSONText(input.Tags.Value, false)
			if err != nil {
				return err
			}
			values["tags"] = tags
		}
		if input.Mood.Set {
			moodID, err := updateMood(ctx, tx, user, id, resourcewire.ID(current["mood_id"]), now, *input.Mood.Value)
			if err != nil {
				return err
			}
			values["mood_id"] = moodID
		}
		row, err := tx.UpdateByID(ctx, entries, id, values)
		if err != nil {
			return err
		}
		result, err = s.shapeOne(ctx, tx, user, row.Data)
		return err
	})
	return result, err
}

func (s *Service) Delete(ctx context.Context, user, id string) error {
	if !uuid.Valid(user) || !uuid.Valid(id) {
		return ErrNotFound
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lockOwner(ctx, tx, user); err != nil {
			return err
		}
		deleted, err := tx.DeleteMany(ctx, entries, []database.Condition{equal("id", id), equal("user_id", user)})
		if err == nil && deleted.Affected == 0 {
			return ErrNotFound
		}
		return err
	})
}

func midnight(value time.Time) time.Time {
	date := value.UTC()
	return time.Date(date.Year(), date.Month(), date.Day(), 0, 0, 0, 0, time.UTC)
}

func (s *Service) Streak(ctx context.Context, user string) (int, error) {
	if !uuid.Valid(user) {
		return 0, ErrNotFound
	}
	today := midnight(s.clock())
	rows, err := s.store.FindMany(ctx, entries, database.FindOptions{Select: []string{"written_at"},
		Where: []database.Condition{equal("user_id", user), since("written_at", today.AddDate(0, 0, -364)), before("written_at", today.AddDate(0, 0, 1))}})
	if err != nil {
		return 0, err
	}
	days := make(map[string]bool)
	for _, row := range rows {
		stamp := resourcewire.Time(row["written_at"])
		if len(stamp) >= len(time.DateOnly) {
			days[stamp[:len(time.DateOnly)]] = true
		}
	}
	streak := 0
	for day := range 365 {
		if days[today.AddDate(0, 0, -day).Format(time.DateOnly)] {
			streak++
		} else if day != 0 {
			break
		}
	}
	return streak, nil
}
