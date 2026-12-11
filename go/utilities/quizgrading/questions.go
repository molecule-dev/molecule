package quizgrading

import (
	"errors"
	"math"
)

// MultiChoice grades a set of selected option indices.
type MultiChoice struct {
	CorrectIndices []int `json:"correctIndices"`
	OptionCount    int   `json:"optionCount"`
	AllowPartial   bool  `json:"allowPartial,omitempty"`
}

func (q MultiChoice) grade(answer []int) (score, error) {
	if q.OptionCount <= 0 {
		return zero, errors.New("quiz grading: multiple choice needs a positive option count")
	}
	correct := make(map[int]struct{}, len(q.CorrectIndices))
	for _, index := range q.CorrectIndices {
		if index < 0 || index >= q.OptionCount {
			return zero, errors.New("quiz grading: correct choice is outside the supplied options")
		}
		correct[index] = struct{}{}
	}
	submitted := make(map[int]struct{}, len(answer))
	hit, miss := 0, 0
	for _, index := range answer {
		if _, present := submitted[index]; present || index < 0 || index >= q.OptionCount {
			continue
		}
		submitted[index] = struct{}{}
		if _, valid := correct[index]; valid {
			hit++
		} else {
			miss++
		}
	}
	if hit == len(correct) && miss == 0 {
		return full, nil
	}
	if !q.AllowPartial || hit == 0 {
		return zero, nil
	}
	fraction := float64(hit)/float64(len(correct)) - float64(miss)/float64(max(q.OptionCount-len(correct), 1))
	if fraction <= 0 {
		return zero, nil
	}
	return score{fraction, "partial"}, nil
}

// TrueFalse grades a boolean answer.
type TrueFalse struct {
	Correct bool `json:"correct"`
}

func (q TrueFalse) grade(answer bool) (score, error) {
	if answer == q.Correct {
		return full, nil
	}
	return zero, nil
}

// Numeric grades a number using an inclusive absolute tolerance.
type Numeric struct {
	Correct   float64 `json:"correct"`
	Tolerance float64 `json:"tolerance,omitempty"`
}

func (q Numeric) grade(answer float64) (score, error) {
	if !finite(q.Correct) || !finite(q.Tolerance) || q.Tolerance < 0 {
		return zero, errors.New("quiz grading: invalid expected value or tolerance")
	}
	if !finite(answer) {
		return score{0, "numeric.invalid"}, nil
	}
	if math.Abs(answer-q.Correct) <= q.Tolerance {
		return full, nil
	}
	return score{0, "numeric.outOfTolerance"}, nil
}

// Matching grades the mapping from left IDs to right IDs.
type Matching struct {
	Pairs        map[string]string `json:"pairs"`
	AllowPartial *bool             `json:"allowPartial,omitempty"`
}

func (q Matching) grade(answer map[string]string) (score, error) {
	hit := 0
	for left, right := range q.Pairs {
		if entered, exists := answer[left]; exists && entered == right {
			hit++
		}
	}
	return proportional(hit, len(q.Pairs), q.AllowPartial), nil
}

// Blank lists the accepted answers for one gap in a sentence.
type Blank struct {
	AcceptedAnswers []string `json:"acceptedAnswers"`
}

// FillBlank grades each blank in its original order.
type FillBlank struct {
	Blanks       []Blank   `json:"blanks"`
	Match        TextMatch `json:"match,omitempty"`
	AllowPartial *bool     `json:"allowPartial,omitempty"`
}

func (q FillBlank) grade(answer []string) (score, error) {
	hit := 0
	for index, blank := range q.Blanks {
		if len(blank.AcceptedAnswers) == 0 {
			return zero, errors.New("quiz grading: every blank needs an accepted answer")
		}
		if index < len(answer) && matchText(answer[index], blank.AcceptedAnswers, q.Match, 0).fraction == 1 {
			hit++
		}
	}
	return proportional(hit, len(q.Blanks), q.AllowPartial), nil
}

// TypeAnswer accepts exact or optionally fuzzy matches against named answers.
type TypeAnswer struct {
	AcceptedAnswers []string   `json:"acceptedAnswers"`
	Match           FuzzyMatch `json:"match,omitempty"`
}

func (q TypeAnswer) grade(answer string) (score, error) {
	if len(q.AcceptedAnswers) == 0 || q.Match.MaxEditDistance < 0 || q.Match.MaxEditDistance > 64 {
		return zero, errors.New("quiz grading: invalid accepted answers or fuzzy distance")
	}
	return matchText(answer, q.AcceptedAnswers, q.Match.TextMatch, q.Match.MaxEditDistance), nil
}

func proportional(hit, total int, allowPartial *bool) score {
	if hit == total {
		return full
	}
	if hit == 0 || allowPartial != nil && !*allowPartial {
		return zero
	}
	return score{float64(hit) / float64(total), "partial"}
}
