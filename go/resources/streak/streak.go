// Package streak tracks rolling activity periods and server-authorized freezes.
package streak

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/attribute"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const (
	Category         = "streak"
	resolverCategory = "streak-config"
	table            = "streaks"
)

var ErrInput = errors.New("streak: invalid user, activity, or rules")

type Rules struct {
	Window    time.Duration
	FreezeCap int
}

type ConfigResolver func(ctx context.Context, userID, activity string) (Rules, error)

// SetConfigResolver configures trusted reset windows and freeze allowances for an app.
func SetConfigResolver(registry *bond.Registry, resolver ConfigResolver) error {
	return bond.Replace(registry, resolverCategory, resolver)
}

func GetConfigResolver(registry *bond.Registry) (ConfigResolver, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[ConfigResolver](registry, resolverCategory)
}

func ClearConfigResolver(registry *bond.Registry) bool {
	return registry != nil && registry.Remove(resolverCategory)
}

func ResolveConfig(ctx context.Context, registry *bond.Registry, user, activity string) Rules {
	resolver, _ := GetConfigResolver(registry)
	return Resolve(ctx, resolver, user, activity)
}

type State struct {
	UserID       string     `json:"user_id"`
	Activity     string     `json:"activity_kind"`
	Current      int        `json:"current_streak"`
	Longest      int        `json:"longest_streak"`
	LastActivity *time.Time `json:"last_activity_date"`
	FreezesUsed  int        `json:"freezes_used"`
}

func (state State) MarshalJSON() ([]byte, error) {
	type fields State
	return json.Marshal(struct {
		fields
		LastActivity *string `json:"last_activity_date"`
	}{fields(state), resourcewire.OptionalTime(state.activityValue())})
}

func (state State) activityValue() any {
	if state.LastActivity == nil {
		return nil
	}
	return *state.LastActivity
}

type Result struct {
	State          State `json:"state"`
	FreezeConsumed bool  `json:"freezeConsumed"`
	Reset          bool  `json:"reset"`
}

func InitialState(user, activity string, when time.Time) State {
	when = when.UTC().Truncate(time.Millisecond)
	return State{UserID: user, Activity: activity, Current: 1, Longest: 1, LastActivity: &when}
}

func Compute(previous State, rules Rules, when time.Time) Result {
	when = when.UTC().Truncate(time.Millisecond)
	if previous.LastActivity == nil {
		return Result{State: InitialState(previous.UserID, previous.Activity, when)}
	}
	next := previous
	if when.Before(*next.LastActivity) {
		return Result{State: next}
	}
	delta := when.Sub(*next.LastActivity)
	next.LastActivity = &when
	window := rules.window()
	if delta < window {
		return Result{State: next}
	}
	gap := delta >= 2*window
	if gap && next.FreezesUsed >= rules.FreezeCap {
		next.Current, next.FreezesUsed = 1, 0
		return Result{State: next, Reset: true}
	}
	if next.Current < math.MaxInt32 {
		next.Current++
	}
	next.Longest = max(next.Longest, next.Current)
	if gap {
		next.FreezesUsed++
	}
	return Result{State: next, FreezeConsumed: gap}
}

func ConsumeFreeze(previous State, rules Rules) Result {
	consumed := previous.FreezesUsed < rules.FreezeCap
	if consumed {
		previous.FreezesUsed++
	}
	return Result{State: previous, FreezeConsumed: consumed}
}

func IsStale(state State, rules Rules, now time.Time) bool {
	return state.LastActivity != nil && now.Sub(*state.LastActivity) >= 2*rules.window()
}

func (rules Rules) window() time.Duration {
	if rules.Window < time.Millisecond || rules.Window > math.MaxInt64/2 {
		return 24 * time.Hour
	}
	return rules.Window
}

func (rules Rules) valid() bool {
	return (rules.Window == 0 || rules.Window == rules.window()) && rules.FreezeCap >= 0 && rules.FreezeCap <= math.MaxInt32
}

type Service struct {
	store database.TransactionalDataStore
	clock func() time.Time
}

func New(store database.TransactionalDataStore, clock func() time.Time) (*Service, error) {
	if store == nil {
		return nil, errors.New("streak: transactional storage is required")
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, clock}, nil
}

// Resolve defaults to a 24-hour window with no freezes when server configuration fails.
func Resolve(ctx context.Context, resolver ConfigResolver, user, activity string) (resolved Rules) {
	defer func() {
		if recover() != nil {
			resolved = Rules{}
		}
	}()
	if resolver != nil {
		if rules, err := resolver(ctx, user, activity); err == nil && rules.valid() {
			return rules
		}
	}
	return Rules{}
}

func (s *Service) Get(ctx context.Context, user, activity string) (State, error) {
	if !valid(user, activity, Rules{}) {
		return State{}, ErrInput
	}
	row, err := find(ctx, s.store, user, activity)
	return stateFromRow(row, user, activity), err
}

func (s *Service) Record(ctx context.Context, user, activity string, rules Rules, when time.Time) (Result, error) {
	if !valid(user, activity, rules) {
		return Result{}, ErrInput
	}
	if when.IsZero() {
		when = s.clock()
	}
	var result Result
	err := s.write(ctx, user, activity, func(ctx context.Context, tx database.DataStore, row database.Record, state State) error {
		result = Compute(state, rules, when)
		if state.LastActivity != nil && !when.UTC().Truncate(time.Millisecond).After(*state.LastActivity) {
			return nil
		}
		next := result.State
		changes := database.Record{"current_streak": next.Current, "longest_streak": next.Longest, "last_activity_date": next.activityValue(),
			"freezes_used": next.FreezesUsed, "updatedAt": s.clock().UTC().Truncate(time.Millisecond)}
		var err error
		if row == nil {
			changes["id"], changes["user_id"], changes["activity_kind"], changes["createdAt"] = uuid.New(), user, activity, changes["updatedAt"]
			_, err = tx.Create(ctx, table, changes)
		} else {
			_, err = tx.UpdateByID(ctx, table, resourcewire.ID(row["id"]), changes)
		}
		return err
	})
	return result, err
}

func (s *Service) Freeze(ctx context.Context, user, activity string, rules Rules) (Result, error) {
	if !valid(user, activity, rules) {
		return Result{}, ErrInput
	}
	var result Result
	err := s.write(ctx, user, activity, func(ctx context.Context, tx database.DataStore, row database.Record, state State) error {
		result.State = state
		if row == nil {
			return nil
		}
		result = ConsumeFreeze(state, rules)
		if !result.FreezeConsumed {
			return nil
		}
		_, err := tx.UpdateByID(ctx, table, resourcewire.ID(row["id"]), database.Record{"freezes_used": result.State.FreezesUsed})
		return err
	})
	return result, err
}

func (s *Service) Audit(ctx context.Context, user, activity string, rules Rules, now time.Time) (bool, error) {
	if !valid(user, activity, rules) {
		return false, ErrInput
	}
	if now.IsZero() {
		now = s.clock()
	}
	var changed bool
	err := s.write(ctx, user, activity, func(ctx context.Context, tx database.DataStore, row database.Record, state State) error {
		if !IsStale(state, rules, now) {
			return nil
		}
		_, err := tx.UpdateByID(ctx, table, resourcewire.ID(row["id"]), database.Record{"current_streak": 0, "freezes_used": 0})
		changed = err == nil
		return err
	})
	return changed && err == nil, err
}

type update func(context.Context, database.DataStore, database.Record, State) error

func (s *Service) write(ctx context.Context, user, activity string, next update) error {
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := resourcewire.LockOwner(ctx, tx, user)
		if err != nil {
			return err
		}
		if !locked {
			return ErrInput
		}
		row, err := find(ctx, tx, user, activity)
		if err != nil {
			return err
		}
		return next(ctx, tx, row, stateFromRow(row, user, activity))
	})
}

func find(ctx context.Context, store database.DataStore, user, activity string) (database.Record, error) {
	return store.FindOne(ctx, table, []database.Condition{{Field: "user_id", Operator: database.Equal, Value: user},
		{Field: "activity_kind", Operator: database.Equal, Value: activity}})
}

func stateFromRow(row database.Record, user, activity string) State {
	state := State{UserID: user, Activity: activity}
	current, _ := attribute.Number(row["current_streak"])
	longest, _ := attribute.Number(row["longest_streak"])
	freezes, _ := attribute.Number(row["freezes_used"])
	state.Current, state.Longest, state.FreezesUsed = int(current), int(longest), int(freezes)
	if seen, err := time.Parse(time.RFC3339Nano, resourcewire.Time(row["last_activity_date"])); err == nil {
		state.LastActivity = &seen
	}
	return state
}

func valid(user, activity string, rules Rules) bool {
	return uuid.Valid(user) && activity != "" && utf8.ValidString(activity) && utf8.RuneCountInString(activity) <= 64 &&
		!strings.ContainsRune(activity, 0) && rules.valid()
}
