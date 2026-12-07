// Package reputation maintains per-user scores, event history, and badges.
package reputation

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const (
	Category = "reputation"
	scores   = "reputation_scores"
	events   = "reputation_events"
	badges   = "badges"
)

var (
	ErrInput     = errors.New("reputation: invalid user, kind, or event")
	ErrUnknown   = errors.New("reputation: account does not exist")
	ErrOverflow  = errors.New("reputation: score is outside the supported integer range")
	defaultLevel = []int64{0, 100, 500, 1000, 5000}
)

type Score struct {
	UserID    string `json:"userId"`
	Score     int64  `json:"score"`
	Level     int    `json:"level"`
	UpdatedAt string `json:"updatedAt"`
}

type Event struct {
	ID        string         `json:"id"`
	UserID    string         `json:"userId"`
	Kind      string         `json:"kind"`
	Delta     int64          `json:"delta"`
	SourceID  *string        `json:"sourceId"`
	Metadata  map[string]any `json:"metadata"`
	CreatedAt string         `json:"createdAt"`
}

type Badge struct {
	ID        string `json:"id"`
	UserID    string `json:"userId"`
	Kind      string `json:"kind"`
	AwardedAt string `json:"awardedAt"`
}

type Source struct {
	ID       string
	Metadata map[string]any
}

type Config struct {
	Store      database.TransactionalDataStore
	Thresholds []int64
	Clock      func() time.Time
}

type Service struct {
	store      database.TransactionalDataStore
	thresholds []int64
	clock      func() time.Time
}

func New(cfg Config) (*Service, error) {
	if cfg.Store == nil || !slices.IsSorted(cfg.Thresholds) {
		return nil, errors.New("reputation: transactional storage and ascending thresholds are required")
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	thresholds := slices.Clone(cfg.Thresholds)
	return &Service{store: cfg.Store, thresholds: thresholds, clock: cfg.Clock}, nil
}

// Level returns the highest matching threshold index. Nil uses the default curve.
func Level(score int64, thresholds []int64) int {
	if thresholds == nil {
		thresholds = defaultLevel
	}
	level := 0
	for i, threshold := range thresholds {
		if score < threshold {
			break
		}
		level = i
	}
	return level
}

func (s *Service) RecordEvent(ctx context.Context, userID, kind string, delta int64, source Source) (Score, error) {
	if !uuid.Valid(userID) || !validKind(kind) || len(source.ID) > 1024 || delta < math.MinInt32 || delta > math.MaxInt32 {
		return Score{}, ErrInput
	}
	var metadata any
	if source.Metadata != nil {
		encoded, err := json.Marshal(source.Metadata)
		if err != nil || len(encoded) > 64<<10 {
			return Score{}, ErrInput
		}
		metadata = string(encoded)
	}
	var result Score
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lockAccount(ctx, tx, userID); err != nil {
			return err
		}
		where := []database.Condition{equal("userId", userID)}
		row, err := tx.FindOne(ctx, scores, where)
		if err != nil {
			return err
		}
		total := integer(row["score"]) + delta
		if total < math.MinInt32 || total > math.MaxInt32 {
			return ErrOverflow
		}
		now := s.clock().UTC().Truncate(time.Millisecond)
		if previous, err := time.Parse(time.RFC3339Nano, resourcewire.Time(row["updatedAt"])); err == nil && !now.After(previous) {
			now = previous.Add(time.Millisecond)
		}
		var reference any
		if source.ID != "" {
			reference = source.ID
		}
		if _, err := tx.Create(ctx, events, database.Record{"id": uuid.New(), "userId": userID, "kind": kind,
			"delta": delta, "sourceId": reference, "metadata": metadata, "createdAt": now}); err != nil {
			return err
		}
		level := Level(total, s.thresholds)
		patch := database.Record{"score": total, "level": level, "updatedAt": now}
		if row == nil {
			patch["userId"] = userID
			_, err = tx.Create(ctx, scores, patch)
		} else {
			_, err = tx.UpdateMany(ctx, scores, where, patch)
		}
		if err != nil {
			return err
		}
		result = Score{UserID: userID, Score: total, Level: level, UpdatedAt: resourcewire.Time(now)}
		return nil
	})
	return result, err
}

func (s *Service) GetScore(ctx context.Context, userID string) (Score, error) {
	if !uuid.Valid(userID) {
		return Score{}, ErrInput
	}
	row, err := s.store.FindOne(ctx, scores, []database.Condition{equal("userId", userID)})
	if err != nil {
		return Score{}, err
	}
	if row == nil {
		return Score{UserID: userID, UpdatedAt: resourcewire.Time(time.Unix(0, 0).UTC())}, nil
	}
	return Score{UserID: userID, Score: integer(row["score"]), Level: int(integer(row["level"])), UpdatedAt: resourcewire.Time(row["updatedAt"])}, nil
}

func (s *Service) GetEvents(ctx context.Context, userID string, limit int) ([]Event, error) {
	if !uuid.Valid(userID) {
		return nil, ErrInput
	}
	if limit == 0 {
		limit = 50
	}
	limit = min(500, max(1, limit))
	rows, err := s.store.FindMany(ctx, events, database.FindOptions{Where: []database.Condition{equal("userId", userID)},
		Order: chronological("createdAt"), Limit: &limit})
	if err != nil {
		return nil, err
	}
	result := make([]Event, 0, len(rows))
	for _, row := range rows {
		event := Event{ID: resourcewire.ID(row["id"]), UserID: userID, Kind: resourcewire.ID(row["kind"]), Delta: integer(row["delta"]),
			SourceID: resourcewire.OptionalString(row["sourceId"]), CreatedAt: resourcewire.Time(row["createdAt"])}
		switch value := row["metadata"].(type) {
		case map[string]any:
			event.Metadata = value
		case string:
			_ = json.Unmarshal([]byte(value), &event.Metadata)
		case []byte:
			_ = json.Unmarshal(value, &event.Metadata)
		}
		result = append(result, event)
	}
	return result, nil
}

func (s *Service) AwardBadge(ctx context.Context, userID, kind string) (Badge, error) {
	if !uuid.Valid(userID) || !validKind(kind) {
		return Badge{}, ErrInput
	}
	var result Badge
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lockAccount(ctx, tx, userID); err != nil {
			return err
		}
		where := []database.Condition{equal("userId", userID), equal("kind", kind)}
		row, err := resourcewire.ReadOrCreate(ctx, tx, badges, where, database.Record{
			"id": uuid.New(), "userId": userID, "kind": kind, "awardedAt": s.clock().UTC(),
		})
		if err == nil {
			result = fromBadge(row)
		}
		return err
	})
	return result, err
}

func (s *Service) ListBadges(ctx context.Context, userID string) ([]Badge, error) {
	if !uuid.Valid(userID) {
		return nil, ErrInput
	}
	rows, err := s.store.FindMany(ctx, badges, database.FindOptions{
		Where: []database.Condition{equal("userId", userID)}, Order: chronological("awardedAt"),
	})
	if err != nil {
		return nil, err
	}
	result := make([]Badge, len(rows))
	for i, row := range rows {
		result[i] = fromBadge(row)
	}
	return result, nil
}

func (s *Service) RevokeBadge(ctx context.Context, userID, kind string) (bool, error) {
	if !uuid.Valid(userID) || !validKind(kind) {
		return false, ErrInput
	}
	result, err := s.store.DeleteMany(ctx, badges, []database.Condition{equal("userId", userID), equal("kind", kind)})
	return result.Affected > 0, err
}

func lockAccount(ctx context.Context, tx database.DataStore, user string) error {
	locked, err := resourcewire.LockOwner(ctx, tx, user)
	if err == nil && !locked {
		return ErrUnknown
	}
	return err
}

func validKind(value string) bool {
	return strings.TrimSpace(value) != "" && len(utf16.Encode([]rune(value))) <= 64
}

func chronological(column string) []database.Order {
	return []database.Order{{Field: column, Chronological: true, Descending: true}, {Field: "id", Descending: true}}
}

func fromBadge(row database.Record) Badge {
	return Badge{ID: resourcewire.ID(row["id"]), UserID: resourcewire.ID(row["userId"]), Kind: resourcewire.ID(row["kind"]),
		AwardedAt: resourcewire.Time(row["awardedAt"])}
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func integer(value any) int64 {
	switch cast := value.(type) {
	case int64:
		return cast
	case int32:
		return int64(cast)
	case int:
		return int64(cast)
	default:
		return 0
	}
}
