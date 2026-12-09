package opencompat

import (
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

// QuotaSemantics selects which HTTP 429 responses represent account exhaustion.
type QuotaSemantics string

const (
	OpenAIQuota    QuotaSemantics = "openai"
	RetryableQuota QuotaSemantics = "retryable"
)

// ErrQuotaExhausted reports a vendor account limit that cannot recover by waiting.
var ErrQuotaExhausted = errors.New("ai: upstream account quota is exhausted")

const maxQuotaBody = 16 << 10

func openAIHost(host string) bool {
	return strings.EqualFold(strings.TrimSuffix(host, "."), "api.openai.com")
}

func (p *Provider) quotaStatus(status int) bool {
	return status == http.StatusTooManyRequests && p.cfg.QuotaSemantics == OpenAIQuota
}

func openAIQuotaExhausted(body []byte) bool {
	if len(body) > maxQuotaBody {
		return false
	}
	var problem struct{ Error struct{ Type, Code string } }
	if json.Unmarshal(body, &problem) != nil {
		return false
	}
	tag := problem.Error.Code
	if tag == "" {
		tag = problem.Error.Type
	}
	switch tag {
	case "insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded",
		"project_spend_limit_exceeded", "organization_usage_limit_exceeded":
		return true
	default:
		return false
	}
}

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
		if status != 429 && status != 503 && (status != 529 || p.cfg.localContract) {
			return err
		}
		event := ai.RateLimitEvent{Provider: p.cfg.Name, Model: model, Status: status, Attempt: attempt}
		delay := min(policy.BaseDelay<<(attempt-1), policy.MaxDelay)
		retryHeader := headers.Get("Retry-After")
		if p.cfg.localContract {
			if seconds, err := strconv.ParseUint(strings.TrimSpace(retryHeader), 10, 64); err == nil {
				delay = min(time.Duration(min(seconds, 60))*time.Second, policy.MaxDelay)
				event.RetryAfterSeconds = new(float64(seconds))
			}
		} else if retryAfter := vendorwire.RetryAfter(retryHeader, time.Now()); retryAfter != nil {
			seconds := retryAfter.Seconds()
			event.RetryAfterSeconds = &seconds
			delay = max(delay, *retryAfter)
		}
		event.WillRetry = !errors.Is(err, ErrQuotaExhausted) && attempt <= policy.MaxRetries && delay <= policy.MaxDelay && ctx.Err() == nil
		if event.WillRetry {
			if p.cfg.localContract {
				delay += time.Duration(rand.Int64N(int64(500 * time.Millisecond)))
			}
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
