package quizgrading

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
)

const maxGradeInput = 1 << 20

var ErrQuestionWire = errors.New("quiz grading: invalid question or answer JSON")

// TimingOptions specifies timing that belongs to the submission, rather than
// base points and time limit carried by a question.
type TimingOptions struct {
	ElapsedMs           *float64 `json:"elapsedMs,omitempty"`
	SpeedBonusMaxFactor *float64 `json:"speedBonusMaxFactor,omitempty"`
}

func DecodeTimingOptions(data []byte) (TimingOptions, error) {
	var options TimingOptions
	if !decodeStrict(data, &options) || !validOptionalNumber(options.ElapsedMs) || !validOptionalNumber(options.SpeedBonusMaxFactor) {
		return TimingOptions{}, ErrQuestionWire
	}
	return options, nil
}

type questionWire struct {
	ID          string          `json:"id,omitempty"`
	Kind        string          `json:"kind"`
	Payload     json.RawMessage `json:"payload"`
	Points      *float64        `json:"points,omitempty"`
	TimeLimitMs *float64        `json:"timeLimitMs,omitempty"`
}

// GradeJSON validates stored Molecule question JSON and its kind-specific
// submission before it calls the same typed grader as Go callers.
func GradeJSON(question, answer []byte, timing TimingOptions) (Result, error) {
	var envelope questionWire
	if !decodeStrict(question, &envelope) || len(envelope.Payload) == 0 || !validOptionalNumber(timing.ElapsedMs) ||
		!validOptionalNumber(timing.SpeedBonusMaxFactor) || !validOptionalNumber(envelope.Points) || !validOptionalNumber(envelope.TimeLimitMs) {
		return Result{}, ErrQuestionWire
	}
	options := Options{Points: envelope.Points, TimeLimitMs: envelope.TimeLimitMs, ElapsedMs: timing.ElapsedMs, SpeedBonusMaxFactor: timing.SpeedBonusMaxFactor}
	switch envelope.Kind {
	case "multi-choice":
		return gradeWire[MultiChoice, []int](envelope.Payload, answer, options, "correctIndices", "optionCount")
	case "true-false":
		return gradeWire[TrueFalse, bool](envelope.Payload, answer, options, "correct")
	case "type-answer":
		return gradeWire[TypeAnswer, string](envelope.Payload, answer, options, "acceptedAnswers")
	case "fill-blank":
		return gradeWire[FillBlank, []string](envelope.Payload, answer, options, "blanks")
	case "numeric":
		return gradeWire[Numeric, float64](envelope.Payload, answer, options, "correct")
	case "matching":
		return gradeWire[Matching, map[string]string](envelope.Payload, answer, options, "pairs")
	default:
		return Result{}, ErrQuestionWire
	}
}

func validOptionalNumber(value *float64) bool { return value == nil || finite(*value) && *value >= 0 }

func gradeWire[Q Question[A], A any](payload, submitted []byte, options Options, required ...string) (Result, error) {
	var members map[string]json.RawMessage
	if json.Unmarshal(payload, &members) != nil {
		return Result{}, ErrQuestionWire
	}
	for _, field := range required {
		if _, exists := members[field]; !exists {
			return Result{}, ErrQuestionWire
		}
	}
	var question Q
	var answer A
	if !decodeStrict(payload, &question) || !decodeStrict(submitted, &answer) {
		return Result{}, ErrQuestionWire
	}
	if fill, ok := any(question).(FillBlank); ok && len(fill.Blanks) == 0 {
		return Result{}, ErrQuestionWire
	}
	result, err := Grade(question, answer, options)
	if err != nil {
		return Result{}, errors.Join(ErrQuestionWire, err)
	}
	return result, nil
}

func decodeStrict(data []byte, target any) bool {
	if len(data) == 0 || len(data) > maxGradeInput || !json.Valid(data) {
		return false
	}
	// Null is never a valid optional setting or answer in the wire schemas.
	tokens := json.NewDecoder(bytes.NewReader(data))
	tokens.UseNumber()
	for {
		value, err := tokens.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil || value == nil {
			return false
		}
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	return decoder.Decode(target) == nil
}
