package streak

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestTypeScriptStreakContract(t *testing.T) {
	raw, err := os.ReadFile("testdata/contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var contract struct {
		Initial  json.RawMessage
		Fixtures []struct {
			State State
			Hours float64
			Cap   int
			Steps []struct {
				When   time.Time
				Result json.RawMessage
				Stale  bool
			}
			Manual json.RawMessage
		}
	}
	if err := json.Unmarshal(raw, &contract); err != nil || len(contract.Fixtures) == 0 {
		t.Fatal("invalid TypeScript streak fixture")
	}
	match := func(got any, expected json.RawMessage) {
		t.Helper()
		data, err := json.Marshal(got)
		var left, right any
		if err != nil || json.Unmarshal(data, &left) != nil || json.Unmarshal(expected, &right) != nil || !reflect.DeepEqual(left, right) {
			t.Fatalf("streak wire contract changed: got %s, want %s", data, expected)
		}
	}
	var initial State
	if err := json.Unmarshal(contract.Initial, &initial); err != nil || initial.LastActivity == nil {
		t.Fatal("invalid TypeScript initial streak state")
	}
	match(InitialState(initial.UserID, initial.Activity, *initial.LastActivity), contract.Initial)
	for _, fixture := range contract.Fixtures {
		rules := Rules{Window: time.Duration(fixture.Hours * float64(time.Hour)), FreezeCap: fixture.Cap}
		for _, step := range fixture.Steps {
			match(Compute(fixture.State, rules, step.When), step.Result)
			if IsStale(fixture.State, rules, step.When) != step.Stale {
				t.Fatalf("stale verdict changed for %s", step.When)
			}
		}
		match(ConsumeFreeze(fixture.State, rules), fixture.Manual)
	}
}

func TestRollingStreakTransitions(t *testing.T) {
	when := time.Date(2026, 12, 7, 23, 0, 0, 0, time.FixedZone("go-east", 2*60*60))
	state := InitialState("go-user", "go-activity", when)
	wire, err := json.Marshal(state)
	if err != nil || !strings.Contains(string(wire), `"last_activity_date":"2026-12-07T21:00:00.000Z"`) {
		t.Fatalf("initial state did not use the TypeScript date wire shape: %s", wire)
	}
	anchor := when.Add(2 * time.Hour)
	same := Compute(state, Rules{}, anchor)
	if same.State.Current != 1 || same.State.Longest != 1 || !same.State.LastActivity.Equal(anchor) || same.Reset || same.FreezeConsumed {
		t.Fatal("an overnight event within a rolling window changed the streak")
	}
	later := anchor.Add(24 * time.Hour)
	next := Compute(same.State, Rules{}, later)
	if next.State.Current != 2 || next.State.Longest != 2 || !next.State.LastActivity.Equal(later) {
		t.Fatal("event on the inclusive continuation boundary did not extend the streak")
	}
	if older := Compute(next.State, Rules{}, when); older.State.Current != 2 || !older.State.LastActivity.Equal(later) {
		t.Fatal("out-of-order event moved the activity timestamp backwards")
	}
	if IsStale(next.State, Rules{}, later.Add(48*time.Hour-time.Millisecond)) || !IsStale(next.State, Rules{}, later.Add(48*time.Hour)) {
		t.Fatal("audit did not use the exact double-window stale boundary")
	}
	freeze := Compute(next.State, Rules{FreezeCap: 1}, later.Add(48*time.Hour))
	if !freeze.FreezeConsumed || freeze.State.Current != 3 || freeze.State.Longest != 3 || freeze.State.FreezesUsed != 1 {
		t.Fatal("available freeze did not continue the next computed streak")
	}
	reset := Compute(freeze.State, Rules{FreezeCap: 1}, later.Add(96*time.Hour))
	if !reset.Reset || reset.FreezeConsumed || reset.State.Current != 1 || reset.State.Longest != 3 || reset.State.FreezesUsed != 0 {
		t.Fatal("exhausted freeze did not reset while preserving the record")
	}
	if stub := Compute(state, Rules{Window: 2 * time.Hour}, when.Add(2*time.Hour)); stub.State.Current != 2 {
		t.Fatal("trusted custom rolling window was ignored")
	}
}
