// Package retry implements the bounded retry policy for native AI endpoints.
package retry

import (
	"context"
	"math/rand/v2"
	"net/http"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

// Policy declares the HTTP statuses that can be retried before content arrives.
type Policy struct {
	Provider    string
	Model       string
	Statuses    []int
	OnRateLimit func(ai.RateLimitEvent)
	OnWait      func(ai.RateLimitEvent)
}

// Run retries confirmed rejections and closes each discarded stream body.
func (p Policy) Run(ctx context.Context, request func() (int, http.Header, func(), error)) error {
	const maxAttempts = 4
	for attempt := 1; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		status, headers, discard, err := request()
		if !slices.Contains(p.Statuses, status) {
			return err
		}
		event := ai.RateLimitEvent{Provider: p.Provider, Model: p.Model, Status: status, Attempt: attempt, WillRetry: attempt < maxAttempts}
		delay := time.Second << (attempt - 1)
		if after := vendorwire.RetryAfter(headers.Get("Retry-After"), time.Now()); after != nil {
			delay = min(*after, time.Minute)
			event.RetryAfterSeconds = new(after.Seconds())
		}
		if event.WillRetry {
			delay += time.Duration(rand.Int64N(int64(500 * time.Millisecond)))
			event.RetryInMS = delay.Milliseconds()
		}
		if status != http.StatusInternalServerError {
			ai.ReportRateLimit(p.OnRateLimit, event)
		}
		if !event.WillRetry {
			return err
		}
		if discard != nil {
			discard()
		}
		ai.ReportRateLimit(p.OnWait, event)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}
