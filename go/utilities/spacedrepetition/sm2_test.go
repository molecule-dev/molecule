package spacedrepetition_test

import (
	"encoding/json"
	"math"
	"os"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/utilities/spacedrepetition"
)

func TestSM2MatchesTypeScriptContract(t *testing.T) {
	data, err := os.ReadFile("testdata/contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var cards []struct {
		InitialAt time.Time
		Initial   spacedrepetition.State
		Steps     []struct {
			Grade    spacedrepetition.Grade
			Now      time.Time
			Expected spacedrepetition.State
		}
	}
	if err := json.Unmarshal(data, &cards); err != nil || len(cards) != 3 {
		t.Fatalf("decode review fixtures: %v", err)
	}
	for cardIndex, card := range cards {
		current := spacedrepetition.Initial(card.InitialAt)
		if !equalReview(current, card.Initial) {
			t.Fatalf("card %d initial state differs", cardIndex)
		}
		for index, step := range card.Steps {
			current, err = spacedrepetition.Review(current, step.Grade, step.Now)
			if err != nil || !equalReview(current, step.Expected) {
				t.Fatalf("card %d, review %d = %+v, expected %+v: %v", cardIndex, index, current, step.Expected, err)
			}
		}
	}
	zone := time.FixedZone("review", -4*60*60)
	now := time.Date(2026, 3, 8, 23, 30, 0, 987654321, zone)
	state := spacedrepetition.Initial(now)
	if state.NextReview.Nanosecond() != 987000000 || state.NextReview.Location() != time.UTC {
		t.Fatal("timezone rollover or millisecond precision changed")
	}
	if _, err := spacedrepetition.Review(state, 6, now); err == nil {
		t.Fatal("invalid recall grade accepted")
	}
}

func equalReview(a, b spacedrepetition.State) bool {
	return a.IntervalDays == b.IntervalDays && a.Repetitions == b.Repetitions && a.Lapses == b.Lapses &&
		a.NextReview.Equal(b.NextReview) && math.Abs(a.EaseFactor-b.EaseFactor) < 1e-14
}

func TestSM2Contract(t *testing.T) {
	seed := time.Date(2026, 3, 7, 23, 30, 0, 0, time.FixedZone("local", -5*60*60))
	original := spacedrepetition.Initial(seed)
	if !original.NextReview.Equal(seed) || original.IntervalDays != 0 || original.EaseFactor != 2.5 {
		t.Fatal("initial item was not immediately due")
	}
	state := original
	steps := []struct {
		grade                     spacedrepetition.Grade
		days, repetitions, lapses int
		ease                      float64
	}{
		{5, 1, 1, 0, 2.6}, {5, 6, 2, 0, 2.7}, {5, 17, 3, 0, 2.8}, {0, 1, 0, 1, 2.0}, {0, 1, 0, 2, 1.3},
	}
	for i, step := range steps {
		var err error
		state, err = spacedrepetition.Review(state, step.grade, seed)
		if err != nil || state.IntervalDays != step.days || state.Repetitions != step.repetitions || state.Lapses != step.lapses ||
			math.Abs(state.EaseFactor-step.ease) > 1e-8 || !state.NextReview.Equal(seed.Add(time.Duration(step.days)*24*time.Hour)) {
			t.Fatalf("SM-2 review %d: %+v (%v)", i, state, err)
		}
	}
	if original.IntervalDays != 0 {
		t.Fatal("review mutated the input")
	}
}
