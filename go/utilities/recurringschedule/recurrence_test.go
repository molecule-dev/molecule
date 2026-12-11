package recurringschedule_test

import (
	_ "embed"
	"encoding/json"
	"slices"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/utilities/recurringschedule"
)

//go:embed testdata/contract.json
var scheduleFixtures []byte

func TestRecurrenceMatchesTypeScript(t *testing.T) {
	var fixtures []struct {
		Rule         recurringschedule.Rule
		Window       recurringschedule.Window
		Max          *int
		Expected     []time.Time
		Next         *time.Time
		DisabledNext *time.Time
	}
	if err := json.Unmarshal(scheduleFixtures, &fixtures); err != nil || len(fixtures) == 0 {
		t.Fatal("could not load the TypeScript recurring schedule contract")
	}
	for index, fixture := range fixtures {
		wire, err := json.Marshal(fixture.Rule)
		if err != nil {
			t.Fatalf("could not round-trip TypeScript fixture %d: %v", index, err)
		}
		var rule recurringschedule.Rule
		if err = json.Unmarshal(wire, &rule); err != nil {
			t.Fatalf("could not decode normalized fixture %d: %v", index, err)
		}
		options := recurringschedule.Options{MaxOccurrences: fixture.Max}
		value, err := recurringschedule.ExpandWithOptions(rule, fixture.Window, options)
		if err != nil || !slices.EqualFunc(value, fixture.Expected, time.Time.Equal) {
			t.Errorf("case %d expanded to %v, want %v (%v)", index, value, fixture.Expected, err)
		}
		next, found, err := recurringschedule.NextWithOptions(rule, fixture.Window.Start, options)
		if err != nil || found != (fixture.Next != nil) || found && !next.Equal(*fixture.Next) {
			t.Errorf("case %d returned another next occurrence: %v (%v)", index, next, err)
		}
		zero := 0
		_, found, err = recurringschedule.NextWithOptions(rule, fixture.Window.Start, recurringschedule.Options{MaxOccurrences: &zero})
		if err != nil || found || fixture.DisabledNext != nil {
			t.Errorf("case %d did not honor the zero next-occurrence cap (%v)", index, err)
		}
	}
}

func TestRecurrenceRuleWireValidation(t *testing.T) {
	const input = `{"frequency":"WEEKLY","startDate":"2026-02-05T13:20:00+02:00","until":"2026-03-05","interval":2,"count":5,"byDay":["TH","FR"],"byMonthDay":[-1],"byMonth":[2,3]}`
	const canonical = `{"frequency":"WEEKLY","startDate":"2026-02-05T11:20:00.000Z","until":"2026-03-05T00:00:00.000Z","interval":2,"count":5,"byDay":["TH","FR"],"byMonthDay":[-1],"byMonth":[2,3]}`
	var rule recurringschedule.Rule
	if err := json.Unmarshal([]byte(input), &rule); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{
		`{"frequency":"HOURLY","startDate":"2026-02-05"}`,
		`{"frequency":"WEEKLY","startDate":"2026-02-05","until":"yesterday"}`,
		`{"frequency":"WEEKLY","startDate":"2026-02-05","interval":0}`,
		`{"frequency":"WEEKLY","startDate":"2026-02-05","count":0}`,
		`{"frequency":"WEEKLY","startDate":"2026-02-05","byDay":["MO","no"]}`,
		`{"frequency":"WEEKLY","startDate":"2026-02-05","byDay":["MO","MO"]}`,
	} {
		if err := json.Unmarshal([]byte(invalid), &rule); err == nil {
			t.Error("unsafe or malformed rule was accepted")
		}
	}
	data, err := json.Marshal(rule)
	if err != nil || string(data) != canonical {
		t.Fatalf("the normalized wire rule must survive failed replacements: %s (%v)", data, err)
	}
}

func TestRecurrenceContract(t *testing.T) {
	date := func(raw string) time.Time {
		t.Helper()
		value, err := time.Parse(time.RFC3339, raw)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	start := date("2026-01-31T12:15:00Z")
	monthly := recurringschedule.Rule{Frequency: recurringschedule.Monthly, Start: start, MonthDays: []int{-1}, Count: 3}
	window := recurringschedule.Window{Start: start, End: date("2026-04-30T12:15:00Z")}
	got, err := recurringschedule.Expand(monthly, window, 0)
	want := []time.Time{start, date("2026-02-28T12:15:00Z"), date("2026-03-31T12:15:00Z")}
	if err != nil || !slices.Equal(got, want) {
		t.Fatalf("month-end schedule %v (%v)", got, err)
	}
	weekly := recurringschedule.Rule{Frequency: recurringschedule.Weekly, Start: date("2026-01-07T10:00:00Z"),
		Interval: 2, Days: []time.Weekday{time.Monday, time.Wednesday}, Count: 3}
	got, err = recurringschedule.Expand(weekly, recurringschedule.Window{Start: date("2026-01-07T10:00:00Z"), End: date("2026-02-01T00:00:00Z")}, 0)
	want = []time.Time{date("2026-01-07T10:00:00Z"), date("2026-01-19T10:00:00Z"), date("2026-01-21T10:00:00Z")}
	if err != nil || !slices.Equal(got, want) {
		t.Fatalf("weekly anchor changed: %v (%v)", got, err)
	}
	old := recurringschedule.Rule{Frequency: recurringschedule.Daily, Start: date("2010-02-04T10:00:00Z")}
	next, found, err := recurringschedule.Next(old, date("2026-12-01T10:00:00Z"))
	if err != nil || !found || !next.Equal(date("2026-12-01T10:00:00Z")) {
		t.Fatal("skipped occurrences consumed the result limit")
	}
	old.Days = []time.Weekday{time.Monday, time.Monday}
	if err = recurringschedule.Validate(old); err == nil {
		t.Fatal("duplicate weekday remained accepted")
	}
}
