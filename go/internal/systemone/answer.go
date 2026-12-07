package systemone

import (
	"math"
	"strconv"

	"github.com/molecule-dev/molecule/go/core/aidecisions"
)

func confidence(value float64, floor *float64) aidecisions.AnswerBase {
	result := aidecisions.AnswerBase{Confidence: value}
	if floor != nil {
		low := value < *floor
		result.LowConfidence = &low
	}
	return result
}

func bounded(value float64) float64 { return max(0, min(1, value)) }

// Normalize computes the typed answer and its confidence from a provider distribution.
func Normalize(question aidecisions.Question, wire *Distribution, floor *float64) (aidecisions.Answer, error) {
	if wire == nil {
		return nil, aidecisions.ErrResponse
	}
	switch question.Kind() {
	case aidecisions.KindChoice:
		options := question.Options()
		probabilities := make(map[string]float64, len(options))
		top := options[0].Label
		for _, option := range options {
			probabilities[option.Label] = bounded(wire.Probabilities[option.Label])
			if probabilities[option.Label] > probabilities[top] {
				top = option.Label
			}
		}
		if probabilities[top] == 0 {
			return nil, aidecisions.ErrResponse
		}
		if _, present := probabilities[wire.Choice]; present && wire.Choice != "" {
			top = wire.Choice
		}
		return aidecisions.ChoiceAnswer{Type: aidecisions.KindChoice, Choice: top, Probabilities: probabilities, AnswerBase: confidence(probabilities[top], floor)}, nil
	case aidecisions.KindScore:
		probabilities := make([]float64, len(question.Levels()))
		var expected float64
		level := 0
		for i := range probabilities {
			value := bounded(wire.Probabilities[strconv.Itoa(i)])
			probabilities[i] = value
			expected += float64(i) * value
			if value > probabilities[level] {
				level = i
			}
		}
		if probabilities[level] == 0 {
			return nil, aidecisions.ErrResponse
		}
		score := min(expected, float64(len(probabilities)-1))
		if wire.Score != nil && *wire.Score >= 0 && *wire.Score <= float64(len(probabilities)-1) {
			score = *wire.Score
		}
		return aidecisions.ScoreAnswer{Type: aidecisions.KindScore, Score: score, Level: level, Probabilities: probabilities,
			AnswerBase: confidence(probabilities[level], floor)}, nil
	case aidecisions.KindYesNo:
		if wire.Noul == nil || math.IsNaN(*wire.Noul) || math.IsInf(*wire.Noul, 0) {
			return nil, aidecisions.ErrResponse
		}
		probability := bounded(*wire.Noul)
		return aidecisions.YesNoAnswer{Type: aidecisions.KindYesNo, Probability: probability, Answer: probability >= 0.5,
			AnswerBase: confidence(max(probability, 1-probability), floor)}, nil
	default:
		return nil, aidecisions.ErrInput
	}
}
