package recurringschedule

import (
	"encoding/json"
	"errors"
	"slices"
	"time"
)

const isoMilliseconds = "2006-01-02T15:04:05.000Z"

var weekdayCodes = [...]string{"SU", "MO", "TU", "WE", "TH", "FR", "SA"}

type ruleJSON struct {
	Frequency Frequency    `json:"frequency"`
	StartDate string       `json:"startDate"`
	Until     *string      `json:"until,omitempty"`
	Interval  *int         `json:"interval,omitempty"`
	Count     *int         `json:"count,omitempty"`
	Days      []string     `json:"byDay,omitempty"`
	MonthDays []int        `json:"byMonthDay,omitempty"`
	Months    []time.Month `json:"byMonth,omitempty"`
}

// MarshalJSON exposes the same field names and weekday tokens as TypeScript rules.
func (rule Rule) MarshalJSON() ([]byte, error) {
	if err := Validate(rule); err != nil {
		return nil, err
	}
	wire := ruleJSON{Frequency: rule.Frequency, StartDate: rule.Start.UTC().Format(isoMilliseconds),
		MonthDays: rule.MonthDays, Months: rule.Months}
	if rule.Until != nil {
		until := rule.Until.UTC().Format(isoMilliseconds)
		wire.Until = &until
	}
	if rule.Interval != 0 {
		wire.Interval = &rule.Interval
	}
	if rule.Count != 0 {
		wire.Count = &rule.Count
	}
	for _, day := range rule.Days {
		wire.Days = append(wire.Days, weekdayCodes[day])
	}
	return json.Marshal(wire)
}

// UnmarshalJSON validates a complete wire rule before updating the receiver.
func (rule *Rule) UnmarshalJSON(data []byte) error {
	var wire ruleJSON
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	start, err := parseISO(wire.StartDate)
	if err != nil {
		return err
	}
	decoded := Rule{Frequency: wire.Frequency, Start: start, MonthDays: wire.MonthDays, Months: wire.Months}
	if wire.Until != nil {
		until, err := parseISO(*wire.Until)
		if err != nil {
			return err
		}
		decoded.Until = &until
	}
	if wire.Interval != nil {
		if *wire.Interval < 1 {
			return errors.New("recurrence: interval must be positive")
		}
		decoded.Interval = *wire.Interval
	}
	if wire.Count != nil {
		if *wire.Count < 1 {
			return errors.New("recurrence: count must be positive")
		}
		decoded.Count = *wire.Count
	}
	for _, code := range wire.Days {
		index := slices.Index(weekdayCodes[:], code)
		if index < 0 {
			return errors.New("recurrence: invalid byDay token")
		}
		decoded.Days = append(decoded.Days, time.Weekday(index))
	}
	if err := Validate(decoded); err != nil {
		return err
	}
	*rule = decoded
	return nil
}

func parseISO(value string) (time.Time, error) {
	for _, format := range []string{time.RFC3339Nano, time.DateOnly, "2006-01-02T15:04:05", "2006-01-02T15:04"} {
		if result, err := time.Parse(format, value); err == nil {
			return result.UTC(), nil
		}
	}
	return time.Time{}, errors.New("recurrence: invalid ISO date")
}
