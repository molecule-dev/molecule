package opencompat

import (
	"context"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

// RetryPolicy retries confirmed rate-limit and overload responses at most three times.
type RetryPolicy struct {
	MaxRetries int
	BaseDelay  time.Duration
	MaxDelay   time.Duration
}

func (r RetryPolicy) withDefaults() (RetryPolicy, error) {
	if r.BaseDelay == 0 {
		r.BaseDelay = 250 * time.Millisecond
	}
	if r.MaxDelay == 0 {
		r.MaxDelay = 5 * time.Second
	}
	if r.MaxRetries < 0 || r.MaxRetries > 3 || r.BaseDelay < 0 || r.MaxDelay < r.BaseDelay || r.MaxDelay > time.Minute {
		return RetryPolicy{}, ai.ErrProviderConfig
	}
	return r, nil
}

func (p *Provider) retry(ctx context.Context, input ai.Chat, model string,
	request func() (status int, headers http.Header, discard func(), err error),
) error {
	policy := p.cfg.Retry
	for attempt := 1; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		status, headers, discard, err := request()
		if status != 429 && status != 503 && status != 529 {
			return err
		}
		event := ai.RateLimitEvent{Provider: p.cfg.Name, Model: model, Status: status, Attempt: attempt}
		delay := min(policy.BaseDelay<<(attempt-1), policy.MaxDelay)
		if retryAfter := vendorwire.RetryAfter(headers.Get("Retry-After"), time.Now()); retryAfter != nil {
			seconds := retryAfter.Seconds()
			event.RetryAfterSeconds = &seconds
			delay = max(delay, *retryAfter)
		}
		event.WillRetry = attempt <= policy.MaxRetries && delay <= policy.MaxDelay && ctx.Err() == nil
		if event.WillRetry {
			event.RetryInMS = delay.Milliseconds()
		}
		ai.ReportRateLimit(p.cfg.OnRateLimit, event)
		if !event.WillRetry {
			return err
		}
		if discard != nil {
			discard()
		}
		ai.ReportRateLimit(input.OnProviderWait, event)
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		}
	}
}
