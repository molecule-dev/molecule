package app

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/streak"
)

func TestSQLiteStreakHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-streak.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite streak fixture")
	}
	streakHTTP(t, pool)
}

func TestPostgreSQLStreakHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL streak fixture")
	}
	streakHTTP(t, pool)
}

func streakHTTP(t *testing.T, pool database.Pool) {
	t.Helper()
	now := time.Now().UTC().Truncate(time.Millisecond)
	const activity = "go-lesson"
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceStreak}, Clock: func() time.Time { return now },
		StreakRules: func(_ context.Context, _, kind string) (streak.Rules, error) {
			if kind == activity {
				return streak.Rules{Window: 12 * time.Hour, FreezeCap: 1}, nil
			}
			return streak.Rules{FreezeCap: 999}, errors.New("test resolver unavailable")
		}})
	token, user := f.signup("go-streak-owner")
	otherToken, other := f.signup("go-streak-neighbor")
	base := "/api/streaks/" + activity
	f.call(401, "GET", base, "", "")
	f.call(401, "POST", base, "", "")
	f.call(401, "POST", base+"/freeze", "", "")
	read := func(uri, credential string) streak.State {
		t.Helper()
		var state streak.State
		if json.Unmarshal(f.call(200, "GET", uri, credential, "").Body.Bytes(), &state) != nil {
			t.Fatal("invalid streak state response")
		}
		return state
	}
	if got := read(base, token); got.UserID != user || got.Activity != activity || got.Current != 0 || got.Longest != 0 || got.LastActivity != nil {
		t.Fatal("unstarted activity did not return its neutral state")
	}
	update := func(uri, credential, body string) streak.Result {
		t.Helper()
		var state streak.Result
		response := f.call(200, "POST", uri, credential, body)
		if json.Unmarshal(response.Body.Bytes(), &state) != nil {
			t.Fatal("invalid streak update response")
		}
		return state
	}
	if got := update(base+"/freeze", token, `{"freezes_per_period":999}`); got.FreezeConsumed || got.State.Current != 0 {
		t.Fatal("first freeze created a streak before an associated activity")
	}
	formed := `{"user_id":"` + other + `","when":"2099-12-07T04:30:00Z","current_streak":99,"longest_streak":99,"freezes_per_period":99}`
	if got := update(base, token, formed); got.State.Current != 1 || got.State.Longest != 1 || got.State.UserID != user || !got.State.LastActivity.Equal(now) {
		t.Fatal("caller-controlled streak counters, timestamp, or user reached storage")
	}
	if got := update(base, token, formed); got.State.Current != 1 {
		t.Fatal("same-period record doubled the streak")
	}
	if got := read(base, otherToken); got.UserID != other || got.Current != 0 {
		t.Fatal("another user received the active account's streak")
	}
	if got := read("/api/streaks/go-other", token); got.Current != 0 || got.Activity != "go-other" {
		t.Fatal("activity scopes shared their counters")
	}
	update("/api/streaks/go-resolver-failure", token, "")
	if got := update("/api/streaks/go-resolver-failure/freeze", token, formed); got.FreezeConsumed || got.State.FreezesUsed != 0 {
		t.Fatal("failed config resolver did not default to no freezes")
	}
	if w := f.call(400, "GET", "/api/streaks/"+strings.Repeat("a", 65), token, ""); !strings.Contains(w.Body.String(), "streak.error.missingActivityKind") {
		t.Fatal("long activity name did not receive the public validation error")
	}
	service, ok := bond.Get[*streak.Service](f.runtime.Registry(), streak.Category)
	if !ok {
		t.Fatal("streak service did not register its trusted application API")
	}
	rules := streak.Rules{Window: 12 * time.Hour, FreezeCap: 1}
	later := now.Add(12 * time.Hour)
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() {
			if _, err := service.Record(t.Context(), user, activity, rules, later); err != nil {
				t.Error("concurrent streak activity write failed")
			}
		})
	}
	wg.Wait()
	if got := read(base, token); got.Current != 2 || got.Longest != 2 {
		t.Fatal("concurrent events in one period incremented the streak more than once")
	}
	var consumed atomic.Int32
	for range 10 {
		wg.Go(func() {
			result, err := service.Freeze(t.Context(), user, activity, rules)
			if err != nil {
				t.Error("concurrent freeze failed")
			}
			if result.FreezeConsumed {
				consumed.Add(1)
			}
		})
	}
	wg.Wait()
	if consumed.Load() != 1 {
		t.Fatal("concurrent requests consumed above the server-configured freeze cap")
	}
	if changed, err := service.Audit(t.Context(), user, activity, rules, later.Add(24*time.Hour)); !changed || err != nil {
		t.Fatal("stale streak audit did not reset the row")
	}
	if got := read(base, token); got.Current != 0 || got.Longest != 2 || got.FreezesUsed != 0 || !got.LastActivity.Equal(later) {
		t.Fatal("stale audit reset lost historical highs or the activity timestamp")
	}
	registry := f.runtime.Registry()
	if _, ok := streak.GetConfigResolver(registry); !ok || !streak.ClearConfigResolver(registry) || streak.ClearConfigResolver(registry) {
		t.Fatal("streak configuration could not be removed exactly once")
	}
	if got := update(base+"/freeze", token, ""); got.FreezeConsumed {
		t.Fatal("cleared resolver continued granting freezes")
	}
	if err := streak.SetConfigResolver(registry, func(_ context.Context, id, kind string) (streak.Rules, error) {
		if id != user || kind != activity {
			return streak.Rules{}, errors.New("unexpected request scope")
		}
		return rules, nil
	}); err != nil {
		t.Fatal("could not replace this application's streak resolver")
	}
	if got := update(base+"/freeze", token, ""); !got.FreezeConsumed || got.State.FreezesUsed != 1 {
		t.Fatal("HTTP freeze did not resolve the authenticated account's new server rules")
	}
	if err := streak.SetConfigResolver(registry, func(context.Context, string, string) (streak.Rules, error) {
		panic("go-fixture resolver failure")
	}); err != nil {
		t.Fatal("could not install failing streak resolver")
	}
	if got := update(base+"/freeze", token, ""); got.FreezeConsumed || got.State.FreezesUsed != 1 {
		t.Fatal("resolver failure changed the caller's persisted freeze state")
	}
}
