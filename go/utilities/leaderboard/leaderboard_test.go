package leaderboard

import (
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestLeaderboardRankingAndWindows(t *testing.T) {
	now := time.Date(2026, 3, 8, 22, 30, 0, 0, time.FixedZone("go-west", -7*60*60))
	day := time.Date(2026, 3, 9, 0, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		kind       WindowKind
		start, end time.Time
	}{
		{Daily, day, day.AddDate(0, 0, 1)},
		{Weekly, day, day.AddDate(0, 0, 7)},
		{Monthly, day.AddDate(0, 0, -8), day.AddDate(0, 0, 23)},
		{AllTime, time.Time{}, time.Time{}},
	} {
		got, err := ResolveWindow(Window{Kind: tc.kind}, now)
		if err != nil || got != (ResolvedWindow{tc.start, tc.end}) {
			t.Errorf("unexpected UTC bounds for %s: %v", tc.kind, got)
		}
	}
	end := day.Add(time.Hour)
	window := Window{Custom, day, end}
	resolved, err := ResolveWindow(window, now)
	if err != nil || resolved.Contains(day.Add(-time.Millisecond)) || !resolved.Contains(day) || resolved.Contains(end) {
		t.Fatal("custom window does not use inclusive-start, exclusive-end edges")
	}
	scope := "go-crew"
	events := []Event{
		{UserID: "b", Value: 8, When: day.Add(time.Minute)},
		{UserID: "a", Value: 12, When: day},
		{UserID: "a", Value: -4, When: day.Add(2 * time.Minute)},
		{UserID: "c", Value: -2, When: day},
		{UserID: "d", Value: 11, When: day},
		{UserID: "scope", Value: 100, When: day, ScopeKey: &scope},
		{UserID: "too-late", Value: 100, When: end},
	}
	for _, tc := range []struct {
		mode Aggregation
		want []Entry
	}{
		{Sum, []Entry{{"d", 1, 11, false}, {"a", 2, 8, true}, {"b", 2, 8, true}, {"c", 4, -2, false}}},
		{Max, []Entry{{"a", 1, 12, false}, {"d", 2, 11, false}, {"b", 3, 8, false}, {"c", 4, -2, false}}},
		{Count, []Entry{{"a", 1, 2, false}, {"b", 2, 1, true}, {"c", 2, 1, true}, {"d", 2, 1, true}}},
		{Latest, []Entry{{"d", 1, 11, false}, {"b", 2, 8, false}, {"c", 3, -2, false}, {"a", 4, -4, false}}},
	} {
		got, err := Compute(events, Options{Window: window, TieBreak: TieUserID}, tc.mode)
		if err != nil || !reflect.DeepEqual(got, tc.want) {
			t.Errorf("unexpected ranks for %s: %+v", tc.mode, got)
		}
	}
	one := 1
	page, err := Compute(events, Options{Window: window, TieBreak: TieEarliest, Offset: 1, Limit: &one}, Sum)
	if err != nil || !reflect.DeepEqual(page, []Entry{{"a", 2, 8, true}}) {
		t.Fatal("pagination changed ranks or lost tie flags outside the page")
	}
	stable, err := Compute(events, Options{Window: window, Offset: 1, Limit: &one}, Sum)
	if err != nil || stable[0].UserID != "b" {
		t.Fatal("default ties did not preserve input order")
	}
	group, err := Compute(events, Options{Window: window, ScopeKey: &scope}, Sum)
	if err != nil || len(group) != 1 || group[0].UserID != "scope" {
		t.Fatal("scope filtering admitted unscoped events")
	}
	wire, err := json.Marshal(group)
	if err != nil || string(wire) != `[{"user_id":"scope","rank":1,"score":100}]` {
		t.Fatal("untied leaderboard entry did not match the public wire shape")
	}
	negative := -1
	if _, err := Compute(events, Options{Limit: &negative}, Sum); !errors.Is(err, ErrInput) {
		t.Fatal("invalid paging was accepted")
	}
	if _, err := ResolveWindow(Window{Custom, end, day}, now); !errors.Is(err, ErrInput) {
		t.Fatal("reversed range was accepted")
	}
}

func TestSQLiteLeaderboardStore(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-leaderboard.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite leaderboard fixture")
	}
	testStore(t, pool)
}

func TestPostgreSQLLeaderboardStore(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL leaderboard fixture")
	}
	testStore(t, pool)
}

func testStore(t *testing.T, pool database.Pool) {
	t.Helper()
	t.Cleanup(func() { _ = pool.Close() })
	ctx := t.Context()
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("initial leaderboard migration: %v", err)
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	svc, err := New(store, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	a, b := uuid.New(), uuid.New()
	scope := "go-scope"
	const metric = "go-xp"
	for _, tc := range []struct {
		user, metric string
		value        float64
		when         time.Time
		scope        *string
	}{
		{a, metric, 9, time.Time{}, nil},
		{a, metric, 7, now.Add(time.Second), nil},
		{b, metric, 5, now, nil},
		{a, metric, 90, now.AddDate(0, 0, 1), nil},
		{a, metric, 500, now, &scope},
		{b, "go-other", 1000, now, nil},
	} {
		if err := svc.RecordMetric(ctx, tc.user, tc.metric, tc.value, tc.when, tc.scope); err != nil {
			t.Fatalf("could not record leaderboard event: %v", err)
		}
	}
	if err := svc.RecordMetric(ctx, a, metric, math.Inf(1), now, nil); !errors.Is(err, ErrInput) {
		t.Fatal("nonfinite metric value was accepted")
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal("migration could not be reapplied")
	}
	options := Options{Metric: metric, Window: Window{Kind: Daily}}
	board, err := svc.Get(ctx, options, Sum)
	want := []Entry{{a, 1, 16, false}, {b, 2, 5, false}}
	if err != nil || !reflect.DeepEqual(board, want) {
		t.Fatalf("database ranking lost events, bounds or partition: %v, %v", board, err)
	}
	zero := 0
	options.Limit = &zero
	var wg sync.WaitGroup
	for range 6 {
		wg.Go(func() {
			board, err := svc.Rollup(ctx, options, Sum)
			if err != nil || !reflect.DeepEqual(board, want) {
				t.Errorf("concurrent rollup lost ranks: %v, %v", board, err)
			}
		})
	}
	wg.Wait()
	if n, err := store.Count(ctx, rollupsTable, []database.Condition{equal("metric", metric)}); err != nil || n != 2 {
		t.Fatal("repeated unscoped rollup left duplicate rows")
	}
	all, err := svc.Rollup(ctx, Options{Metric: metric, ScopeKey: &scope}, Sum)
	if err != nil || !reflect.DeepEqual(all, []Entry{{a, 1, 500, false}}) {
		t.Fatalf("all-time rollup did not preserve scoped events: %v, %v", all, err)
	}
	if err := svc.DeleteEvents(ctx, metric, &scope); err != nil {
		t.Fatal(err)
	}
	if all, err = svc.Rollup(ctx, Options{Metric: metric, ScopeKey: &scope}, Sum); err != nil || len(all) != 0 {
		t.Fatal("empty recomputation did not clear a stale scoped board")
	}
	if n, err := store.Count(ctx, rollupsTable, []database.Condition{equal("metric", metric)}); err != nil || n != 2 {
		t.Fatal("scoped rollup disturbed the unscoped board")
	}
	if err := svc.DeleteEvents(ctx, metric, nil); err != nil {
		t.Fatal(err)
	}
	if n, err := store.Count(ctx, eventsTable, []database.Condition{equal("metric", "go-other")}); err != nil || n != 1 {
		t.Fatal("metric deletion affected a different metric")
	}
	if n, err := store.Count(ctx, eventsTable, []database.Condition{equal("metric", metric)}); err != nil || n != 0 {
		t.Fatal("metric deletion left rows behind")
	}
}
