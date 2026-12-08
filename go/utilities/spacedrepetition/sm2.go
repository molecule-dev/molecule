// Package spacedrepetition implements the SM-2 review schedule.
package spacedrepetition

import (
	"errors"
	"math"
	"time"
)

const (
	DefaultEaseFactor = 2.5
	MinimumEaseFactor = 1.3
)

// Grade is a recall quality from 0 to 5.
type Grade int

// State is the persisted state of one review item.
type State struct {
	EaseFactor   float64   `json:"ease_factor"`
	IntervalDays int       `json:"interval_days"`
	Repetitions  int       `json:"repetitions"`
	Lapses       int       `json:"lapses"`
	NextReview   time.Time `json:"next_review"`
}

// Initial creates a card that is immediately due.
func Initial(now time.Time) State {
	if now.IsZero() {
		now = time.Now()
	}
	return State{EaseFactor: DefaultEaseFactor, NextReview: now.UTC().Truncate(time.Millisecond)}
}

// Review updates ease, repetitions, and next due time without mutating its input.
func Review(previous State, quality Grade, now time.Time) (State, error) {
	if quality < 0 || quality > 5 || !finite(previous.EaseFactor) || previous.IntervalDays < 0 ||
		previous.Repetitions < 0 || previous.Lapses < 0 || quality < 3 && previous.Lapses == math.MaxInt ||
		quality >= 3 && previous.Repetitions == math.MaxInt {
		return State{}, errors.New("spaced repetition: invalid state or grade")
	}
	if now.IsZero() {
		now = time.Now()
	}
	gap := float64(5 - quality)
	ease := max(MinimumEaseFactor, previous.EaseFactor+(0.1-gap*(0.08+gap*0.02)))
	state := State{EaseFactor: ease, Lapses: previous.Lapses}
	if quality < 3 {
		state.IntervalDays = 1
		state.Lapses++
	} else {
		state.Repetitions = previous.Repetitions + 1
		switch state.Repetitions {
		case 1:
			state.IntervalDays = 1
		case 2:
			state.IntervalDays = 6
		default:
			days := math.Round(float64(previous.IntervalDays) * ease)
			if !finite(days) || days > 100_000_000 {
				return State{}, errors.New("spaced repetition: interval exceeds supported time range")
			}
			state.IntervalDays = int(days)
		}
	}
	state.NextReview = now.UTC().Truncate(time.Millisecond).AddDate(0, 0, state.IntervalDays)
	return state, nil
}

func finite(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }
