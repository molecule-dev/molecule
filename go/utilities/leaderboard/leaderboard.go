// Package leaderboard ranks user metric events over UTC windows and scoped boards.
package leaderboard

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"sort"
	"strings"
	"time"
)

var ErrInput = errors.New("leaderboard: invalid window, score, or options")

type WindowKind string

const (
	Daily   WindowKind = "daily"
	Weekly  WindowKind = "weekly"
	Monthly WindowKind = "monthly"
	AllTime WindowKind = "all-time"
	Custom  WindowKind = "custom"
)

// Window selects a calendar period or an inclusive-start, exclusive-end custom range.
// A zero Window selects all recorded time.
type Window struct {
	Kind       WindowKind
	Start, End time.Time
}

type windowWire struct {
	Kind  WindowKind `json:"kind,omitempty"`
	Start time.Time  `json:"start"`
	End   time.Time  `json:"end"`
}

func (window Window) MarshalJSON() ([]byte, error) {
	if _, err := ResolveWindow(window, time.Now()); err != nil {
		return nil, err
	}
	if window.Kind == Custom {
		return json.Marshal(windowWire{Start: window.Start, End: window.End})
	}
	if window.Kind == "" {
		window.Kind = AllTime
	}
	return json.Marshal(window.Kind)
}

func (window *Window) UnmarshalJSON(payload []byte) error {
	var value Window
	if bytes.HasPrefix(bytes.TrimSpace(payload), []byte("\"")) {
		if err := json.Unmarshal(payload, &value.Kind); err != nil || value.Kind == "" || value.Kind == Custom {
			return ErrInput
		}
	} else {
		var data windowWire
		decoder := json.NewDecoder(bytes.NewReader(payload))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&data) != nil {
			return ErrInput
		}
		value = Window{Kind: data.Kind, Start: data.Start, End: data.End}
		if value.Kind == "" {
			value.Kind = Custom
		}
	}
	if _, err := ResolveWindow(value, time.Now()); err != nil {
		return err
	}
	*window = value
	return nil
}

// ResolvedWindow has zero times on unbounded edges.
type ResolvedWindow struct{ Start, End time.Time }

func ResolveWindow(window Window, now time.Time) (ResolvedWindow, error) {
	if window.Kind == Custom {
		if window.Start.IsZero() || !window.End.After(window.Start) {
			return ResolvedWindow{}, ErrInput
		}
		return ResolvedWindow{window.Start.UTC(), window.End.UTC()}, nil
	}
	if !window.Start.IsZero() || !window.End.IsZero() {
		return ResolvedWindow{}, ErrInput
	}
	if now.IsZero() {
		now = time.Now()
	}
	year, month, day := now.UTC().Date()
	start := time.Date(year, month, day, 0, 0, 0, 0, time.UTC)
	switch window.Kind {
	case "", AllTime:
		return ResolvedWindow{}, nil
	case Daily:
		return ResolvedWindow{start, start.AddDate(0, 0, 1)}, nil
	case Weekly:
		start = start.AddDate(0, 0, -(int(start.Weekday())+6)%7)
		return ResolvedWindow{start, start.AddDate(0, 0, 7)}, nil
	case Monthly:
		start = start.AddDate(0, 0, 1-day)
		return ResolvedWindow{start, start.AddDate(0, 1, 0)}, nil
	default:
		return ResolvedWindow{}, ErrInput
	}
}

func (window ResolvedWindow) Contains(when time.Time) bool {
	return (window.Start.IsZero() || !when.Before(window.Start)) && (window.End.IsZero() || when.Before(window.End))
}

type Aggregation string

const (
	Sum    Aggregation = "sum"
	Max    Aggregation = "max"
	Count  Aggregation = "count"
	Latest Aggregation = "latest"
)

type TieBreak string

const (
	TieNone     TieBreak = "none"
	TieEarliest TieBreak = "earliest"
	TieUserID   TieBreak = "user_id"
)

type Options struct {
	Metric   string    `json:"metric"`
	Window   Window    `json:"window"`
	ScopeKey *string   `json:"scopeKey,omitempty"`
	TieBreak TieBreak  `json:"tieBreak,omitempty"`
	Limit    *int      `json:"limit,omitempty"`
	Offset   int       `json:"offset,omitempty"`
	Now      time.Time `json:"now,omitzero"`
}

type Event struct {
	UserID   string    `json:"user_id"`
	Value    float64   `json:"value"`
	When     time.Time `json:"when"`
	ScopeKey *string   `json:"scopeKey,omitempty"`
}

type ComputeInput struct {
	Events      []Event     `json:"events"`
	Options     Options     `json:"options"`
	Aggregation Aggregation `json:"aggregation,omitempty"`
}

func ComputeLeaderboard(input ComputeInput) ([]Entry, error) {
	return Compute(input.Events, input.Options, input.Aggregation)
}

type Entry struct {
	UserID string  `json:"user_id"`
	Rank   int     `json:"rank"`
	Score  float64 `json:"score"`
	Tied   bool    `json:"tied,omitempty"`
}

type bucket struct {
	userID           string
	score            float64
	earliest, latest time.Time
}

// Compute applies competition ranks before pagination. The order of input events
// breaks otherwise identical ties and same-timestamp Latest events.
func Compute(events []Event, options Options, aggregation Aggregation) ([]Entry, error) {
	window, err := ResolveWindow(options.Window, options.Now)
	if err != nil {
		return nil, err
	}
	return compute(events, options, window, aggregation)
}

func compute(events []Event, options Options, window ResolvedWindow, aggregation Aggregation) ([]Entry, error) {
	switch aggregation {
	case "", Sum, Max, Count, Latest:
	default:
		return nil, ErrInput
	}
	switch options.TieBreak {
	case "", TieNone, TieEarliest, TieUserID:
	default:
		return nil, ErrInput
	}
	if options.Limit != nil && *options.Limit < 0 {
		return nil, ErrInput
	}
	positions := make(map[string]int)
	buckets := make([]bucket, 0)
	for _, event := range events {
		if !sameScope(event.ScopeKey, options.ScopeKey) || !window.Contains(event.When) {
			continue
		}
		if !finite(event.Value) {
			return nil, ErrInput
		}
		index, exists := positions[event.UserID]
		if !exists {
			positions[event.UserID] = len(buckets)
			start := event.Value
			if aggregation == Count {
				start = 1
			}
			buckets = append(buckets, bucket{event.UserID, start, event.When, event.When})
			continue
		}
		current := &buckets[index]
		if event.When.Before(current.earliest) {
			current.earliest = event.When
		}
		switch aggregation {
		case "", Sum:
			current.score += event.Value
			if !finite(current.score) {
				return nil, ErrInput
			}
		case Max:
			current.score = max(current.score, event.Value)
		case Count:
			current.score++
		case Latest:
			if !event.When.Before(current.latest) {
				current.score, current.latest = event.Value, event.When
			}
		}
	}
	sort.SliceStable(buckets, func(i, j int) bool {
		a, b := buckets[i], buckets[j]
		if a.score != b.score {
			return a.score > b.score
		}
		switch options.TieBreak {
		case TieEarliest:
			return a.earliest.Before(b.earliest)
		case TieUserID:
			return strings.Compare(a.userID, b.userID) < 0
		default:
			return false
		}
	})
	ranked := make([]Entry, len(buckets))
	for start := 0; start < len(buckets); {
		end := start + 1
		for end < len(buckets) && buckets[start].score == buckets[end].score {
			end++
		}
		for i := start; i < end; i++ {
			ranked[i] = Entry{buckets[i].userID, start + 1, buckets[i].score, end-start > 1}
		}
		start = end
	}
	start := min(max(0, options.Offset), len(ranked))
	end := len(ranked)
	if options.Limit != nil {
		end = start + min(*options.Limit, end-start)
	}
	return ranked[start:end], nil
}

func sameScope(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func finite(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }
