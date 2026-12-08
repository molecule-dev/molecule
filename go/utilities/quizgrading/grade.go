// Package quizgrading scores typed quiz answers without I/O or a clock.
package quizgrading

import (
	"errors"
	"math"
	"reflect"
)

// Result mirrors the public question grading response.
type Result struct {
	Correct     bool    `json:"is_correct"`
	Points      float64 `json:"points_earned"`
	Explanation string  `json:"explanation"`
}

// Options sets points and timing for a grade. Nil values use defaults.
type Options struct {
	Points, TimeLimitMs, ElapsedMs, SpeedBonusMaxFactor *float64
}

// Question couples a typed question payload to its answer type.
type Question[A any] interface {
	grade(A) (score, error)
}

type score struct {
	fraction float64
	explain  string
}

// GradedAnswer reports the fraction earned without applying points or speed.
type GradedAnswer struct {
	Correct     bool    `json:"isCorrect"`
	Fraction    float64 `json:"fraction"`
	Explanation string  `json:"explanation"`
}

var full = score{1, "correct"}
var zero = score{0, "incorrect"}

func GradeBase[A any](question Question[A], answer A) (GradedAnswer, error) {
	if question == nil || reflect.ValueOf(question).Kind() == reflect.Pointer && reflect.ValueOf(question).IsNil() {
		return GradedAnswer{}, errors.New("quiz grading: a question is required")
	}
	result, err := question.grade(answer)
	if err != nil {
		return GradedAnswer{}, err
	}
	return GradedAnswer{Correct: result.fraction == 1, Fraction: result.fraction, Explanation: result.explain}, nil
}

// Grade scores a question while enforcing its submitted answer type at compile time.
func Grade[A any](question Question[A], answer A, options Options) (Result, error) {
	base, maximum := 1.0, 0.5
	if options.Points != nil {
		base = *options.Points
	}
	if options.SpeedBonusMaxFactor != nil {
		maximum = *options.SpeedBonusMaxFactor
	}
	if !finite(base) || base < 0 || !finite(maximum) || maximum < 0 {
		return Result{}, errors.New("quiz grading: points and speed bonus must be finite and nonnegative")
	}
	result, err := GradeBase(question, answer)
	if err != nil {
		return Result{}, err
	}
	award := base * result.Fraction * SpeedFactor(options.ElapsedMs, options.TimeLimitMs, maximum)
	if !finite(award) {
		return Result{}, errors.New("quiz grading: earned points exceed the supported range")
	}
	return Result{Correct: result.Correct, Points: award, Explanation: result.Explanation}, nil
}

// SpeedFactor computes the bounded multiplier from explicitly supplied timing.
func SpeedFactor(elapsed, limit *float64, maximum float64) float64 {
	if elapsed == nil || limit == nil || !finite(*elapsed) || !finite(*limit) || !finite(maximum) || *limit <= 0 || maximum <= 0 {
		return 1
	}
	return 1 + maximum*max(0, 1 - max(0, *elapsed) / *limit)
}

func finite(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }
