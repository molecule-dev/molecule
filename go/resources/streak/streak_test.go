package streak

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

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
