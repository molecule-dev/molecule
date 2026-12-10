package google

import (
	"context"
	"math/rand/v2"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func (p *Provider) retry(ctx context.Context, input ai.Chat, model string,
	request func() (int, http.Header, func(), error),
) error {
	const maxAttempts = 4
	for attempt := 1; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		status, headers, discard, err := request()
		switch status {
		case http.StatusTooManyRequests, http.StatusInternalServerError, http.StatusServiceUnavailable:
		default:
			return err
		}
		event := ai.RateLimitEvent{Provider: p.Name(), Model: model, Status: status, Attempt: attempt, WillRetry: attempt < maxAttempts}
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
			ai.ReportRateLimit(p.cfg.OnRateLimit, event)
		}
		if !event.WillRetry {
			return err
		}
		if discard != nil {
			discard()
		}
		ai.ReportRateLimit(input.OnProviderWait, event)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}
