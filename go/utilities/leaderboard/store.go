package leaderboard

import (
	"context"
	_ "embed"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/attribute"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const (
	eventsTable  = "leaderboard_events"
	rollupsTable = "leaderboard_rollups"
	lockTable    = "leaderboard_rollup_lock"
)

//go:embed schema.sql
var schema string

// Migrate prepares a SQLite or PostgreSQL store, including stores with existing
// TypeScript leaderboard data. Its lock row serializes replacement of rollups.
func Migrate(ctx context.Context, pool database.Pool) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Close()
	for _, statement := range strings.Split(schema, ";") {
		if statement = strings.TrimSpace(statement); statement != "" {
			if _, err := tx.Exec(ctx, statement); err != nil {
				return err
			}
		}
	}
	return tx.Commit(ctx)
}

type Service struct {
	store database.TransactionalDataStore
	clock func() time.Time
}

func New(store database.TransactionalDataStore, clock func() time.Time) (*Service, error) {
	if store == nil {
		return nil, errors.New("leaderboard: transactional storage is required")
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, clock}, nil
}

func (s *Service) RecordMetric(ctx context.Context, userID, metric string, value float64, when time.Time, scope *string) error {
	if !uuid.Valid(userID) || !validPartition(metric, scope) || !finite(value) {
		return ErrInput
	}
	if when.IsZero() {
		when = s.clock()
	}
	_, err := s.store.Create(ctx, eventsTable, database.Record{"id": uuid.New(), "user_id": userID,
		"metric": metric, "value": value, "scope_key": scopeValue(scope), "occurred_at": when.UTC()})
	return err
}

func (s *Service) Get(ctx context.Context, options Options, aggregation Aggregation) ([]Entry, error) {
	window, err := s.resolve(options)
	if err != nil {
		return nil, err
	}
	return readBoard(ctx, s.store, options, window, aggregation)
}

// Rollup replaces all ranks in a board in one transaction. Limit and Offset
// are query-only settings and have no effect on a rollup.
func (s *Service) Rollup(ctx context.Context, options Options, aggregation Aggregation) ([]Entry, error) {
	window, err := s.resolve(options)
	if err != nil {
		return nil, err
	}
	options.Limit, options.Offset = nil, 0
	kind := options.Window.Kind
	start, end := window.Start, window.End
	if start.IsZero() {
		kind = AllTime
		start, end = time.Unix(0, 0).UTC(), time.UnixMilli(8640000000000000).UTC()
	}
	var ranked []Entry
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := tx.UpdateMany(ctx, lockTable, []database.Condition{equal("id", 1)}, database.Record{"owner": uuid.New()})
		if err != nil {
			return err
		}
		if locked.Affected != 1 {
			return errors.New("leaderboard: rollup lock missing, run the schema migration")
		}
		ranked, err = readBoard(ctx, tx, options, window, aggregation)
		if err != nil {
			return err
		}
		where := []database.Condition{equal("metric", options.Metric), equal("window_kind", string(kind)),
			{Field: "window_start", Operator: database.Equal, Value: start, Chronological: true}, scopeCondition(options.ScopeKey)}
		if _, err := tx.DeleteMany(ctx, rollupsTable, where); err != nil {
			return err
		}
		for _, entry := range ranked {
			_, err = tx.Create(ctx, rollupsTable, database.Record{"id": uuid.New(), "metric": options.Metric, "window_kind": string(kind),
				"window_start": start, "window_end": end, "scope_key": scopeValue(options.ScopeKey),
				"user_id": entry.UserID, "score": entry.Score, "rank": entry.Rank})
			if err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return ranked, nil
}

// DeleteEvents deletes all partitions of the named metric when scope is nil.
// A non-nil empty scope refers to that exact partition.
func (s *Service) DeleteEvents(ctx context.Context, metric string, scope *string) error {
	if !validPartition(metric, scope) {
		return ErrInput
	}
	where := []database.Condition{equal("metric", metric)}
	if scope != nil {
		where = append(where, scopeCondition(scope))
	}
	_, err := s.store.DeleteMany(ctx, eventsTable, where)
	return err
}

func (s *Service) resolve(options Options) (ResolvedWindow, error) {
	if !validPartition(options.Metric, options.ScopeKey) {
		return ResolvedWindow{}, ErrInput
	}
	if options.Now.IsZero() {
		options.Now = s.clock()
	}
	return ResolveWindow(options.Window, options.Now)
}

func readBoard(ctx context.Context, store database.DataStore, options Options, window ResolvedWindow, aggregation Aggregation) ([]Entry, error) {
	where := []database.Condition{equal("metric", options.Metric), scopeCondition(options.ScopeKey)}
	if !window.Start.IsZero() {
		where = append(where, database.Condition{Field: "occurred_at", Operator: database.AtLeast, Value: window.Start, Chronological: true})
	}
	if !window.End.IsZero() {
		where = append(where, database.Condition{Field: "occurred_at", Operator: database.Less, Value: window.End, Chronological: true})
	}
	rows, err := store.FindMany(ctx, eventsTable, database.FindOptions{Where: where,
		Select: []string{"user_id", "value", "occurred_at"},
		Order:  []database.Order{{Field: "occurred_at", Chronological: true}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	events := make([]Event, 0, len(rows))
	for _, row := range rows {
		value, ok := attribute.Number(row["value"])
		when, validTime := eventTime(row["occurred_at"])
		if !validTime || !ok {
			return nil, errors.New("leaderboard: stored metric row is invalid")
		}
		events = append(events, Event{UserID: resourcewire.ID(row["user_id"]), Value: value, When: when, ScopeKey: options.ScopeKey})
	}
	return compute(events, options, window, aggregation)
}

func eventTime(value any) (time.Time, bool) {
	switch when := value.(type) {
	case time.Time:
		return when.UTC(), !when.IsZero()
	case *time.Time:
		if when != nil {
			return when.UTC(), !when.IsZero()
		}
		return time.Time{}, false
	case string:
		parsed, err := time.Parse(time.RFC3339Nano, when)
		return parsed.UTC(), err == nil && !parsed.IsZero()
	default:
		return time.Time{}, false
	}
}

func validPartition(metric string, scope *string) bool {
	return metric != "" && validText(metric, 64) && (scope == nil || validText(*scope, 128))
}

func validText(value string, limit int) bool {
	return utf8.ValidString(value) && utf8.RuneCountInString(value) <= limit && !strings.ContainsRune(value, 0)
}

func scopeValue(scope *string) any {
	if scope == nil {
		return nil
	}
	return *scope
}

func scopeCondition(scope *string) database.Condition {
	if scope == nil {
		return database.Condition{Field: "scope_key", Operator: database.IsNull}
	}
	return equal("scope_key", *scope)
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
