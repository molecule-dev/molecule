// Package rankscore provides time-decay and community ranking algorithms.
package rankscore

import (
	"errors"
	"math"
	"time"
)

// Algorithm identifies a pure ranking algorithm.
type Algorithm string

const (
	HackerNews          Algorithm = "hn"
	RedditHot           Algorithm = "reddit-hot"
	RedditBest          Algorithm = "reddit-best"
	RedditControversial Algorithm = "reddit-controversial"
	Recency             Algorithm = "recency"
	Score               Algorithm = "score"
)

// Item is the vote count and creation time used for ranking.
type Item struct {
	Ups, Downs float64
	CreatedAt  time.Time
}

// Context injects a common reference time and optional time-decay exponent.
type Context struct {
	Now     time.Time
	Gravity *float64
}

// Calculate applies the selected ranking algorithm.
func Calculate(algorithm Algorithm, item Item, ctx Context) (float64, error) {
	if !finite(item.Ups) || !finite(item.Downs) || item.Ups < 0 || item.Downs < 0 {
		return 0, errors.New("rank-score: vote counts must be nonnegative and finite")
	}
	switch algorithm {
	case HackerNews, RedditHot, Recency:
		if item.CreatedAt.IsZero() || ctx.Now.IsZero() {
			return 0, errors.New("rank-score: reference and creation times are required")
		}
		if ctx.Gravity != nil && !finite(*ctx.Gravity) {
			return 0, errors.New("rank-score: invalid gravity")
		}
		switch algorithm {
		case HackerNews:
			return HN(item, ctx), nil
		case RedditHot:
			return Hot(item, ctx), nil
		default:
			return Recent(item, ctx), nil
		}
	case RedditBest:
		return Best(item), nil
	case RedditControversial:
		return Controversial(item), nil
	case Score:
		return Pure(item), nil
	default:
		return 0, errors.New("rank-score: unknown ranking algorithm")
	}
}

// HN ranks vote totals with Hacker News-style time decay.
func HN(item Item, ctx Context) float64 {
	return (max(0, Pure(item)) - 1) / decay(item, ctx)
}

// Hot combines net support with Reddit-style recency.
func Hot(item Item, ctx Context) float64 {
	score := Pure(item)
	return float64(Sign(score))*math.Log10(max(math.Abs(score), 1)) -
		(float64(ctx.Now.UnixMilli())-float64(item.CreatedAt.UnixMilli()))/45_000_000
}

// Best computes Reddit's Wilson lower-bound score.
func Best(item Item) float64 {
	n := item.Ups + item.Downs
	if n == 0 {
		return 0
	}
	const z = 1.2815515655446
	p := item.Ups / n
	left := p + z*z/(2*n)
	right := z * math.Sqrt((p*(1-p)+z*z/(4*n))/n)
	return max(0, (left-right)/(1+z*z/n))
}

// Controversial rewards balanced engagement.
func Controversial(item Item) float64 {
	if item.Ups <= 0 || item.Downs <= 0 {
		return 0
	}
	return (item.Ups + item.Downs) * min(item.Ups, item.Downs) / max(item.Ups, item.Downs)
}

// Recent applies age-based ranking without vote counts.
func Recent(item Item, ctx Context) float64 { return 1 / decay(item, ctx) }

// Pure is the net vote count.
func Pure(item Item) float64 { return item.Ups - item.Downs }

// HoursBetween returns signed elapsed hours between epoch millisecond values.
func HoursBetween(then, now float64) float64 { return (now - then) / 3_600_000 }

// Sign returns -1, 0, or 1 for a number.
func Sign(value float64) int {
	if value < 0 {
		return -1
	}
	if value > 0 {
		return 1
	}
	return 0
}

func decay(item Item, ctx Context) float64 {
	gravity := 1.8
	if ctx.Gravity != nil {
		gravity = *ctx.Gravity
	}
	hours := HoursBetween(float64(item.CreatedAt.UnixMilli()), float64(ctx.Now.UnixMilli()))
	return math.Pow(max(hours, 0)+2, gravity)
}
func finite(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }
