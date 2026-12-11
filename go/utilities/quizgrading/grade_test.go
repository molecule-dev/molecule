package quizgrading

import (
	"encoding/json"
	"math"
	"testing"
)

func TestGradeContracts(t *testing.T) {
	negative := false
	base, timeLimit, half := 10.0, 1000.0, 500.0
	bonus := Options{Points: &base, TimeLimitMs: &timeLimit, ElapsedMs: &half}
	assert := func(result Result, err error, correct bool, points float64, explanation string) {
		t.Helper()
		if err != nil || result.Correct != correct || math.Abs(result.Points-points) > 1e-8 || result.Explanation != explanation {
			t.Errorf("unexpected grading result %+v, %v", result, err)
		}
	}
	graded, err := Grade(MultiChoice{CorrectIndices: []int{1, 3}, OptionCount: 6, AllowPartial: true}, []int{1, 1, 2, 20}, bonus)
	assert(graded, err, false, 3.125, "partial")
	graded, err = Grade(MultiChoice{CorrectIndices: []int{1, 3}, OptionCount: 6}, []int{3, 1, 1, -2}, Options{})
	assert(graded, err, true, 1, "correct")
	graded, err = Grade(TrueFalse{Correct: false}, false, bonus)
	assert(graded, err, true, 12.5, "correct")
	graded, err = Grade(Numeric{Correct: 2, Tolerance: 0.125}, 2.125, Options{})
	assert(graded, err, true, 1, "correct")
	graded, err = Grade(Numeric{Correct: 2, Tolerance: 0.125}, 2.25, Options{})
	assert(graded, err, false, 0, "numeric.outOfTolerance")
	graded, err = Grade(Numeric{Correct: 2, Tolerance: 0.125}, math.Inf(1), Options{})
	assert(graded, err, false, 0, "numeric.invalid")
	graded, err = Grade(TypeAnswer{AcceptedAnswers: []string{"Crème brûlée"}}, "  CREME\t BRULEE   ", Options{})
	assert(graded, err, true, 1, "correct")
	graded, err = Grade(TypeAnswer{AcceptedAnswers: []string{"Molecule"}, Match: FuzzyMatch{MaxEditDistance: 1}}, "moleculf", Options{})
	assert(graded, err, true, 1, "correct.fuzzy")
	graded, err = Grade(TypeAnswer{AcceptedAnswers: []string{"Molecule"}, Match: FuzzyMatch{MaxEditDistance: 1}}, "molecl", Options{})
	assert(graded, err, false, 0, "incorrect")
	graded, err = Grade(FillBlank{Blanks: []Blank{{AcceptedAnswers: []string{"écume"}}, {AcceptedAnswers: []string{"mer"}}}}, []string{"Ecume"}, Options{})
	assert(graded, err, false, 0.5, "partial")
	graded, err = Grade(Matching{Pairs: map[string]string{"one": "", "two": "2"}}, map[string]string{"two": "2"}, Options{})
	assert(graded, err, false, 0.5, "partial")
	graded, err = Grade(Matching{Pairs: map[string]string{"one": "1", "two": "2"}, AllowPartial: &negative}, map[string]string{"two": "2"}, Options{})
	assert(graded, err, false, 0, "incorrect")
	if encoded, err := json.Marshal(graded); err != nil || string(encoded) != `{"is_correct":false,"points_earned":0,"explanation":"incorrect"}` {
		t.Fatal("quiz grading JSON fields did not match their public shape")
	}
	if _, err = Grade(MultiChoice{CorrectIndices: []int{5}, OptionCount: 3}, []int{5}, Options{}); err == nil {
		t.Fatal("out-of-range answer key was accepted")
	}
	if EditDistance("🎵", "") != 2 || EditDistance("kitten", "sitting") != 3 || NormalizeText("  Δ café", TextMatch{AccentFold: &negative}) != "δ café" {
		t.Fatal("edit distance or normalization did not match the wire behavior")
	}
}

func TestBandedEditDistance(t *testing.T) {
	values := []string{"", "a", "aaa", "ababba", "ba",
		"abbba", "molécule", "molecl", "mooleule", "💬 💬", "🍎", "a🍏😊b"}
	for _, left := range values {
		for _, right := range values {
			full := EditDistance(left, right)
			for cutoff := 0; cutoff <= 6; cutoff++ {
				if limited := distance(left, right, cutoff); (full > cutoff) != (limited > cutoff) || full <= cutoff && full != limited {
					t.Fatalf("edit-distance cutoff %d changed match judgment: %q, %q, %d, %d", cutoff, left, right, full, limited)
				}
			}
		}
	}
}
