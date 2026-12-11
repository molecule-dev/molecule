package eventtype

import (
	"context"
	"strconv"
	"time"
	_ "time/tzdata" // Validate time zones in deployments with no OS time zone files.

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const rulesTable = "availability_rules"

func (rule RuleInput) validBounds() bool {
	return rule.DayOfWeek >= 0 && rule.DayOfWeek <= 6 && rule.StartMinute >= 0 && rule.StartMinute <= 1439 &&
		rule.EndMinute > rule.StartMinute && rule.EndMinute <= 1440
}

func (rule RuleInput) valid() bool {
	if !rule.validBounds() || rule.Timezone == "" || len(rule.Timezone) > 80 || rule.Timezone == "Local" {
		return false
	}
	_, err := time.LoadLocation(rule.Timezone)
	return err == nil
}

func listRules(ctx context.Context, store database.DataStore, owner string) ([]Rule, error) {
	rows, err := store.FindMany(ctx, rulesTable, database.FindOptions{Where: []database.Condition{field("user_id", owner)},
		Order: []database.Order{{Field: "day_of_week"}, {Field: "start_minute"}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Rule, 0, len(rows))
	for _, row := range rows {
		result = append(result, ruleFromRow(row))
	}
	return result, nil
}

func (s *Service) Rules(ctx context.Context, owner string) ([]Rule, error) {
	if !uuid.Valid(owner) {
		return nil, ErrInput
	}
	return listRules(ctx, s.store, owner)
}

func (s *Service) SetRules(ctx context.Context, owner string, rules []RuleInput) ([]Rule, error) {
	if !uuid.Valid(owner) || len(rules) > 1000 {
		return nil, ErrInput
	}
	for _, rule := range rules {
		if !rule.valid() {
			return nil, ErrInput
		}
	}
	var result []Rule
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := resourcewire.LockOwner(ctx, tx, owner)
		if err != nil {
			return err
		}
		if !locked {
			return ErrNotFound
		}
		if _, err = tx.DeleteMany(ctx, rulesTable, []database.Condition{field("user_id", owner)}); err != nil {
			return err
		}
		for _, rule := range rules {
			_, err := tx.Create(ctx, rulesTable, database.Record{"id": uuid.New(), "user_id": owner, "day_of_week": rule.DayOfWeek,
				"start_minute": rule.StartMinute, "end_minute": rule.EndMinute, "timezone": rule.Timezone, "created_at": s.clock().UTC()})
			if err != nil {
				return err
			}
		}
		result, err = listRules(ctx, tx, owner)
		return err
	})
	return result, err
}

// GenerateSlots follows the public route's UTC date and minute-offset contract.
func GenerateSlots(date string, duration, before, after int, rules []Rule) ([]Slot, error) {
	if duration <= 0 || before < 0 || after < 0 {
		return nil, ErrInput
	}
	result := []Slot{}
	if duration > 1440 || before > 1440 || after > 1440 || !datePattern.MatchString(date) {
		return result, nil
	}
	year, _ := strconv.Atoi(date[:4])
	month, _ := strconv.Atoi(date[5:7])
	dayOfMonth, _ := strconv.Atoi(date[8:10])
	if month < 1 || month > 12 || dayOfMonth < 1 || dayOfMonth > 31 {
		return result, nil
	}
	day := time.Date(year, time.Month(month), dayOfMonth, 0, 0, 0, 0, time.UTC)
	minutes := duration + before + after
	for _, rule := range rules {
		if !rule.validBounds() || rule.DayOfWeek != int(day.Weekday()) {
			continue
		}
		for cursor := rule.StartMinute; cursor+minutes <= rule.EndMinute; cursor += minutes {
			start := day.Add(time.Duration(cursor) * time.Minute)
			end := start.Add(time.Duration(duration) * time.Minute)
			result = append(result, Slot{Start: resourcewire.Time(start), End: resourcewire.Time(end), Available: true})
		}
	}
	return result, nil
}
