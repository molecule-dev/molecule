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
	MoonshotQuota  QuotaSemantics = "moonshot"
	AlibabaQuota   QuotaSemantics = "alibaba"
	ZhipuQuota     QuotaSemantics = "zhipu"
	RetryableQuota QuotaSemantics = "retryable"
)

// ErrQuotaExhausted reports a vendor account limit that cannot recover by waiting.
var ErrQuotaExhausted = errors.New("ai: upstream account quota is exhausted")

const maxQuotaBody = 16 << 10

func openAIHost(host string) bool {
	return strings.EqualFold(strings.TrimSuffix(host, "."), "api.openai.com")
}

func (p *Provider) quotaStatus(status int) bool {
	switch p.cfg.QuotaSemantics {
	case OpenAIQuota, AlibabaQuota, ZhipuQuota:
		return status == http.StatusTooManyRequests
	case MoonshotQuota:
		return status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable
	default:
		return false
	}
}

func (p *Provider) quotaExhausted(body []byte) bool {
	if len(body) > maxQuotaBody {
		return false
	}
	if p.cfg.QuotaSemantics == OpenAIQuota {
		return openAIQuotaExhausted(body)
	}
	if p.cfg.QuotaSemantics == AlibabaQuota {
		var problem struct {
			Code  string
			Error struct{ Type, Code string }
		}
		return json.Unmarshal(body, &problem) == nil && (problem.Code == "BudgetLimitExceeded" ||
			problem.Error.Type == "BudgetLimitExceeded" || problem.Error.Code == "BudgetLimitExceeded")
	}
	if p.cfg.QuotaSemantics == ZhipuQuota {
		var problem struct{ Error struct{ Type, Code string } }
		if json.Unmarshal(body, &problem) != nil {
			return false
		}
		code := problem.Error.Type
		if code == "" {
			code = problem.Error.Code
		}
		switch code {
		case "1113", "1308", "1310", "1316", "1317", "1318", "1319", "1320", "1321":
			return true
		default:
			return false
		}
	}
	var problem struct {
		Error struct {
			Type *string
			Code string
		}
	}
	if p.cfg.QuotaSemantics != MoonshotQuota || json.Unmarshal(body, &problem) != nil {
		return false
	}
	kind := problem.Error.Code
	if problem.Error.Type != nil {
		kind = *problem.Error.Type
	}
	return kind == "exceeded_current_quota_error"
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

// RetryPolicy replays a request only after a confirmed rate-limit or overload response.
type RetryPolicy struct {
	MaxRetries int
	BaseDelay  time.Duration
	MaxDelay   time.Duration
	// UntilAborted is supported by the Moonshot profile and requires a cancelable chat context.
	UntilAborted bool
}

func (r RetryPolicy) withDefaults(moonshot bool) (RetryPolicy, error) {
	if r.BaseDelay == 0 {
		r.BaseDelay = 250 * time.Millisecond
	}
	if r.MaxDelay == 0 {
		r.MaxDelay = 5 * time.Second
	}
	if r.MaxRetries < 0 || !moonshot && (r.MaxRetries > 3 || r.UntilAborted) ||
		r.BaseDelay < 0 || r.MaxDelay < r.BaseDelay || r.MaxDelay > time.Minute {
		return RetryPolicy{}, ai.ErrProviderConfig
	}
	return r, nil
}

func (p *Provider) retry(ctx context.Context, input ai.Chat, model string,
	request func() (status int, headers http.Header, discard func(), err error),
) error {
	policy := p.cfg.Retry
	vendorBackoff := vendorChatConventions(p.cfg.Name)
	backoff, creditBackoff := policy.BaseDelay, policy.BaseDelay
	attempt, creditAttempt := 1, 1
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		status, headers, discard, err := request()
		creditWait := status == http.StatusPaymentRequired && p.cfg.WaitForCredit
		if !creditWait && status != 429 && status != 503 && (status != 529 || p.cfg.localContract || vendorChatConventions(p.cfg.Name)) {
			return err
		}
		event := ai.RateLimitEvent{Provider: p.cfg.Name, Model: model, Status: status, Attempt: attempt}
		delay := backoff
		limit := policy.MaxDelay
		if creditWait {
			event.Attempt, delay = creditAttempt, creditBackoff
			creditAttempt++
			creditBackoff = min(creditBackoff*2, policy.MaxDelay)
		} else {
			attempt++
			backoff = min(backoff*2, policy.MaxDelay)
		}
		retryHeader := headers.Get("Retry-After")
		if p.cfg.localContract {
			if seconds, err := strconv.ParseUint(strings.TrimSpace(retryHeader), 10, 64); err == nil {
				delay = min(time.Duration(min(seconds, 60))*time.Second, policy.MaxDelay)
				event.RetryAfterSeconds = new(float64(seconds))
			}
		} else if p.cfg.Name == "minimax" || p.cfg.Name == "moonshot" || p.cfg.Name == "alibaba" {
			// The published clients apply exponential backoff for HTTP-date headers.
			if seconds, err := strconv.ParseUint(strings.TrimSpace(retryHeader), 10, 64); err == nil {
				limit = time.Minute
				delay = time.Duration(min(seconds, 60)) * time.Second
				event.RetryAfterSeconds = new(float64(seconds))
			}
		} else if retryAfter := vendorwire.RetryAfter(retryHeader, time.Now()); retryAfter != nil {
			seconds := retryAfter.Seconds()
			event.RetryAfterSeconds = &seconds
			delay = max(delay, *retryAfter)
			if vendorBackoff {
				limit = time.Minute
				delay = min(*retryAfter, limit)
			}
		}
		hasBudget := creditWait || policy.UntilAborted || !errors.Is(err, ErrQuotaExhausted) && event.Attempt <= policy.MaxRetries
		event.WillRetry = hasBudget && delay <= limit && ctx.Err() == nil
		if event.WillRetry {
			if p.cfg.localContract || vendorBackoff {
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
