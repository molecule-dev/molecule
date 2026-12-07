package spacedrepetition_test

import (
	"math"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/utilities/spacedrepetition"
)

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
