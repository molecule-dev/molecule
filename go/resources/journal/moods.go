package journal

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func dailyMood(ctx context.Context, tx database.DataStore, user string, now time.Time, mood Mood) (string, error) {
	start := midnight(now)
	one := 1
	rows, err := tx.FindMany(ctx, moodTable, database.FindOptions{Select: []string{"id"}, Limit: &one,
		Where: []database.Condition{equal("user_id", user), since("recorded_at", start), before("recorded_at", start.AddDate(0, 0, 1))},
		Order: []database.Order{{Field: "recorded_at", Descending: true, Chronological: true}, {Field: "id"}}})
	if err != nil {
		return "", err
	}
	var current string
	if len(rows) != 0 {
		current = resourcewire.ID(rows[0]["id"])
	}
	return updateMood(ctx, tx, user, "", current, now, mood)
}

func updateMood(ctx context.Context, tx database.DataStore, user, entryID, current string, now time.Time, mood Mood) (string, error) {
	values := database.Record{"score": mood.Score(), "label": mood}
	if current != "" {
		mutation, err := tx.UpdateMany(ctx, moodTable, []database.Condition{equal("id", current), equal("user_id", user)}, values)
		if err != nil || mutation.Affected != 0 {
			return current, err
		}
	}
	id := uuid.New()
	values["id"], values["user_id"], values["activities"], values["recorded_at"], values["created_at"] = id, user, "[]", now, now
	if entryID != "" {
		values["journal_entry_id"] = entryID
	}
	_, err := tx.Create(ctx, moodTable, values)
	return id, err
}

func numeric(value any) int {
	switch n := value.(type) {
	case int:
		return n
	case int16:
		return int(n)
	case int32:
		return int(n)
	case int64:
		return int(n)
	default:
		return 0
	}
}

func textValue(row database.Record, column string) string {
	value, _ := row[column].(string)
	return value
}

func stringsValue(value any) []string {
	items, _ := resourcewire.DecodeJSON[[]string](value)
	if items == nil {
		return []string{}
	}
	return items
}

func (s *Service) body(row database.Record, user string) (string, error) {
	plain := resourcewire.OptionalString(row["body"])
	if protected := textValue(row, "body_encrypted"); protected != "" {
		if s.encryption != nil {
			if value, err := s.encryption.Decrypt(protected, user); err == nil {
				return value, nil
			}
		}
		// Previously stored rows may contain their original plaintext fallback.
		if plain == nil {
			return "", ErrEncryption
		}
	}
	if plain != nil {
		return *plain, nil
	}
	return "", nil
}

// DecryptIfNeeded returns the body of a stored entry owned by the caller.
// Older entries can retain a plaintext fallback alongside their encrypted body.
func (s *Service) DecryptIfNeeded(user string, row database.Record) (string, error) {
	if !rowOwner(row, user) {
		return "", ErrNotFound
	}
	return s.body(row, user)
}

// ShapeEntry renders a stored journal row with a caller-supplied plaintext body.
// A linked mood is read only from the same owner's records.
func (s *Service) ShapeEntry(ctx context.Context, user string, row database.Record, body string) (Entry, error) {
	if !rowOwner(row, user) {
		return Entry{}, ErrNotFound
	}
	mood := Neutral
	if id := resourcewire.ID(row["mood_id"]); id != "" {
		value, err := s.store.FindOne(ctx, moodTable, []database.Condition{equal("id", id), equal("user_id", user)})
		if err != nil {
			return Entry{}, err
		}
		if value != nil {
			mood = MoodByScore(numeric(value["score"]))
		}
	}
	return shapeEntry(row, body, mood), nil
}

func rowOwner(row database.Record, user string) bool {
	return uuid.Valid(user) && resourcewire.ID(row["user_id"]) == user && uuid.Valid(resourcewire.ID(row["id"]))
}

func shapeEntry(row database.Record, body string, mood Mood) Entry {
	return Entry{ID: resourcewire.ID(row["id"]), Date: resourcewire.Time(row["written_at"]), Title: textValue(row, "title"),
		Body: body, Preview: preview(body), Mood: mood, Tags: stringsValue(row["tags"]), WordCount: numeric(row["word_count"]),
		AISummary: resourcewire.OptionalString(row["ai_summary"]), AIThemes: stringsValue(row["ai_themes"]), Prompt: resourcewire.OptionalID(row["prompt_id"])}
}

func (s *Service) shapeOne(ctx context.Context, store database.DataStore, user string, row database.Record) (Entry, error) {
	result, err := s.shapeMany(ctx, store, user, []database.Record{row})
	if err != nil {
		return Entry{}, err
	}
	return result[0], nil
}

func (s *Service) shapeMany(ctx context.Context, store database.DataStore, user string, rows []database.Record) ([]Entry, error) {
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		if id := resourcewire.ID(row["mood_id"]); id != "" {
			ids = append(ids, id)
		}
	}
	scores := make(map[string]Mood)
	if len(ids) != 0 {
		moods, err := store.FindMany(ctx, moodTable, database.FindOptions{Select: []string{"id", "score"},
			Where: []database.Condition{equal("user_id", user), {Field: "id", Operator: database.In, Value: ids}}})
		if err != nil {
			return nil, err
		}
		for _, mood := range moods {
			scores[resourcewire.ID(mood["id"])] = MoodByScore(numeric(mood["score"]))
		}
	}
	result := make([]Entry, 0, len(rows))
	for _, row := range rows {
		body, err := s.body(row, user)
		if err != nil {
			return nil, err
		}
		mood := scores[resourcewire.ID(row["mood_id"])]
		if mood == "" {
			mood = Neutral
		}
		result = append(result, shapeEntry(row, body, mood))
	}
	return result, nil
}
