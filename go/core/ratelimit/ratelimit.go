// Package ratelimit defines shared admission and refund contracts.
package ratelimit

import (
	"context"
	"errors"
	"time"
)

const Category = "rate-limit"
const MaxTokens int64 = 1<<53 - 1

type Limits struct {
	Window time.Duration
	Max    int64
}

func Defaults() Limits { return Limits{Window: time.Minute, Max: 100} }

func (l Limits) Validate() error {
	if l.Window < time.Millisecond || l.Window%time.Millisecond != 0 || l.Max < 0 || l.Max > MaxTokens {
		return errors.New("rate limit: window must use positive whole milliseconds and max must be a nonnegative safe integer")
	}
	return nil
}

// Override customizes one decision without modifying the provider.
type Override struct {
	Window time.Duration
	Max    *int64
}

func (l Limits) Apply(override Override) (Limits, error) {
	if override.Window != 0 {
		l.Window = override.Window
	}
	if override.Max != nil {
		l.Max = *override.Max
	}
	return l, l.Validate()
}

type Options struct {
	Limits
	KeyPrefix string
}

type Result struct {
	Allowed    bool      `json:"allowed"`
	Remaining  int64     `json:"remaining"`
	Total      int64     `json:"total"`
	ResetAt    time.Time `json:"resetAt"`
	RetryAfter int64     `json:"retryAfter,omitempty"`
	Degraded   bool      `json:"-"`
	refund     func(context.Context) error
}

// Decision reports the remaining budget and supplies a refund for this admission.
func Decision(now, reset time.Time, limits Limits, used, cost int64, refund func(context.Context) error) Result {
	remaining := max(0, limits.Max-used)
	allowed := used <= limits.Max && cost <= remaining
	result := Result{Allowed: allowed, Remaining: remaining, Total: limits.Max, ResetAt: reset, refund: refund}
	if !allowed {
		delay := max(time.Nanosecond, reset.Sub(now))
		result.RetryAfter = int64((delay-1)/time.Second) + 1
	}
	return result
}

// Refund returns only the tokens consumed by this decision. It is safe to
// retry and never credits a later window or another request's tokens.
func (r Result) Refund(ctx context.Context) error {
	if r.refund == nil {
		return nil
	}
	return r.refund(ctx)
}

type Provider interface {
	Check(context.Context, string) (Result, error)
	Consume(context.Context, string, int64, Override) (Result, error)
	Reset(context.Context, string) error
	GetRemaining(context.Context, string) (int64, error)
	Refund(context.Context, string, int64) error
	Configure(Options) error
}

func ValidateCost(cost int64) error {
	if cost <= 0 || cost > MaxTokens {
		return errors.New("rate limit: cost must be a positive safe integer")
	}
	return nil
}
