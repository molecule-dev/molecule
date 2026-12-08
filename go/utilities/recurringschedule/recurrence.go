// Package recurringschedule expands bounded UTC recurrence rules.
package recurringschedule

import (
	"errors"
	"iter"
	"slices"
	"time"
)

// Frequency is the calendar step of a recurring schedule.
type Frequency string

const (
	Daily   Frequency = "DAILY"
	Weekly  Frequency = "WEEKLY"
	Monthly Frequency = "MONTHLY"
	Yearly  Frequency = "YEARLY"

	defaultMaxOccurrences = 1000
)

// Rule describes a recurring schedule. Count zero leaves it unbounded.
type Rule struct {
	Frequency       Frequency
	Start           time.Time
	Until           *time.Time
	Interval, Count int
	Days            []time.Weekday
	MonthDays       []int
	Months          []time.Month
}

// Window has an inclusive start and exclusive end.
type Window struct {
	Start time.Time `json:"start"`
	End   time.Time `json:"end"`
}

// Options caps returned occurrences. A nil limit selects the default.
type Options struct {
	MaxOccurrences *int `json:"maxOccurrences,omitempty"`
}

// Validate checks a rule before beginning iteration.
func Validate(rule Rule) error {
	switch rule.Frequency {
	case Daily, Weekly, Monthly, Yearly:
	default:
		return errors.New("recurrence: invalid frequency")
	}
	if rule.Start.IsZero() || rule.Interval < 0 || rule.Count < 0 || rule.Interval > 1_000_000 || rule.Until != nil && rule.Until.IsZero() {
		return errors.New("recurrence: invalid bounds, interval, or count")
	}
	if err := distinct(rule.Days, func(value time.Weekday) bool { return value >= time.Sunday && value <= time.Saturday }); err != nil {
		return err
	}
	if err := distinct(rule.MonthDays, func(value int) bool { return value != 0 && value >= -31 && value <= 31 }); err != nil {
		return err
	}
	return distinct(rule.Months, func(value time.Month) bool { return value >= time.January && value <= time.December })
}

func distinct[T comparable](values []T, valid func(T) bool) error {
	seen := make(map[T]bool, len(values))
	for _, value := range values {
		if !valid(value) || seen[value] {
			return errors.New("recurrence: duplicate or invalid filter value")
		}
		seen[value] = true
	}
	return nil
}

// Next finds the first occurrence at or after after, when one remains.
func Next(rule Rule, after time.Time) (time.Time, bool, error) {
	return NextWithOptions(rule, after, Options{})
}

// NextWithOptions allows callers to disable generation with a zero result cap.
func NextWithOptions(rule Rule, after time.Time, options Options) (time.Time, bool, error) {
	if err := Validate(rule); err != nil {
		return time.Time{}, false, err
	}
	if options.MaxOccurrences != nil && *options.MaxOccurrences < 1 {
		return time.Time{}, false, nil
	}
	if after.IsZero() {
		after = rule.Start
	}
	for occurrence := range occurrences(rule) {
		if !occurrence.Before(after) {
			return occurrence, true, nil
		}
	}
	return time.Time{}, false, nil
}

// Expand lists occurrences in a half-open date range. A zero limit selects 1000.
func Expand(rule Rule, window Window, limit int) ([]time.Time, error) {
	if limit == 0 {
		return ExpandWithOptions(rule, window, Options{})
	}
	return ExpandWithOptions(rule, window, Options{MaxOccurrences: &limit})
}

// ExpandWithOptions accepts an explicit result cap. A zero cap returns no
// occurrences, and advancing from the seed does not consume positive caps.
func ExpandWithOptions(rule Rule, window Window, options Options) ([]time.Time, error) {
	if err := Validate(rule); err != nil {
		return nil, err
	}
	limit := defaultMaxOccurrences
	if options.MaxOccurrences != nil {
		limit = *options.MaxOccurrences
	}
	if window.Start.IsZero() || window.End.IsZero() || limit < 0 {
		return nil, errors.New("recurrence: invalid window or limit")
	}
	result := make([]time.Time, 0)
	if limit == 0 || !window.End.After(window.Start) {
		return result, nil
	}
	for occurrence := range occurrences(rule) {
		if !occurrence.Before(window.End) {
			break
		}
		if !occurrence.Before(window.Start) {
			result = append(result, occurrence)
			if len(result) >= limit {
				break
			}
		}
	}
	return result, nil
}

func occurrences(rule Rule) iter.Seq[time.Time] {
	return func(yield func(time.Time) bool) {
		seed := rule.Start.UTC()
		interval := max(1, rule.Interval)
		count := 0
		offer := func(occurrence time.Time) bool {
			if occurrence.Before(seed) {
				return true
			}
			if rule.Until != nil && occurrence.After(*rule.Until) {
				return false
			}
			count++
			return yield(occurrence) && (rule.Count == 0 || count < rule.Count)
		}
		switch rule.Frequency {
		case Daily:
			for i := range 100000 {
				if !offer(seed.AddDate(0, 0, i*interval)) {
					return
				}
			}
		case Weekly:
			weekly(seed, interval, rule.Days, offer)
		case Monthly, Yearly:
			calendar(seed, interval, rule, offer)
		}
	}
}

func weekly(seed time.Time, interval int, days []time.Weekday, offer func(time.Time) bool) {
	if len(days) == 0 {
		days = []time.Weekday{seed.Weekday()}
	}
	offset := func(day time.Weekday) int { return (int(day) + 6) % 7 }
	offsets := make([]int, len(days))
	for i, day := range days {
		offsets[i] = offset(day)
	}
	slices.Sort(offsets)
	anchor := seed.AddDate(0, 0, -offset(seed.Weekday()))
	for i := range 100000 {
		for _, day := range offsets {
			if !offer(anchor.AddDate(0, 0, i*interval*7+day)) {
				return
			}
		}
	}
}

func calendar(seed time.Time, interval int, rule Rule, offer func(time.Time) bool) {
	monthDays := rule.MonthDays
	if len(monthDays) == 0 {
		monthDays = []int{seed.Day()}
	}
	months := slices.Clone(rule.Months)
	if len(months) == 0 {
		months = []time.Month{seed.Month()}
	} else {
		slices.Sort(months)
	}
	firstMonth := time.Date(seed.Year(), seed.Month(), 1, seed.Hour(), seed.Minute(), seed.Second(), seed.Nanosecond(), time.UTC)
	for tick := range 100000 {
		if rule.Frequency == Monthly {
			if !monthOccurrences(firstMonth.AddDate(0, tick*interval, 0), monthDays, rule.Days, offer) {
				return
			}
		} else {
			for _, month := range months {
				first := time.Date(seed.Year()+tick*interval, month, 1, seed.Hour(), seed.Minute(), seed.Second(), seed.Nanosecond(), time.UTC)
				if !monthOccurrences(first, monthDays, rule.Days, offer) {
					return
				}
			}
		}
	}
}

func monthOccurrences(first time.Time, monthDays []int, weekdays []time.Weekday, offer func(time.Time) bool) bool {
	last := first.AddDate(0, 1, -1).Day()
	valid := make([]int, 0, len(monthDays))
	for _, day := range monthDays {
		if day < 0 {
			day = last + day + 1
		}
		if day >= 1 && day <= last {
			valid = append(valid, day)
		}
	}
	slices.Sort(valid)
	for _, day := range slices.Compact(valid) {
		date := first.AddDate(0, 0, day-1)
		if len(weekdays) > 0 && !slices.Contains(weekdays, date.Weekday()) {
			continue
		}
		if !offer(date) {
			return false
		}
	}
	return true
}
