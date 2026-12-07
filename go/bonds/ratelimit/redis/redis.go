// Package redis implements atomic sliding-window rate limiting on Redis.
package redis

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"regexp"
	"sync"
	"time"

	native "github.com/redis/go-redis/v9"

	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const maxAtomicCost = 1_000

var validNamespace = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$`)
var errUnavailable = errors.New("rate limit redis: backend operation failed")

type Config struct {
	ratelimit.Options
	URL       string
	Namespace string
	FailOpen  bool
	// Observe receives an operation name and a sanitized error.
	Observe func(string, error)
}

type Provider struct {
	client    *native.Client
	namespace string
	failOpen  bool
	observe   func(string, error)
	mu        sync.RWMutex
	options   ratelimit.Options
}

var _ ratelimit.Provider = (*Provider)(nil)

func Open(ctx context.Context, config Config) (*Provider, error) {
	if config.Namespace == "" {
		config.Namespace = "molecule:go:ratelimit"
	}
	if !validNamespace.MatchString(config.Namespace) {
		return nil, errors.New("rate limit redis: invalid namespace")
	}
	if config.Limits == (ratelimit.Limits{}) {
		config.Limits = ratelimit.Defaults()
	}
	if err := config.Limits.Validate(); err != nil {
		return nil, err
	}
	if config.URL == "" {
		config.URL = os.Getenv("REDIS_URL")
	}
	settings := &native.Options{Addr: net.JoinHostPort(envOr("REDIS_HOST", "localhost"), envOr("REDIS_PORT", "6379")),
		Password: os.Getenv("REDIS_PASSWORD")}
	if config.URL != "" {
		var err error
		settings, err = native.ParseURL(config.URL)
		if err != nil {
			return nil, errors.New("rate limit redis: invalid Redis URL")
		}
	}
	settings.ContextTimeoutEnabled = true
	settings.MaxRetries = -1
	client := native.NewClient(settings)
	provider := &Provider{client: client, namespace: config.Namespace, failOpen: config.FailOpen, observe: config.Observe, options: config.Options}
	if err := client.Ping(ctx).Err(); err != nil {
		_ = client.Close()
		return nil, provider.failure(ctx, "connect")
	}
	return provider, nil
}

func (p *Provider) Close() error {
	if err := p.client.Close(); err != nil && !errors.Is(err, native.ErrClosed) {
		return p.failure(context.Background(), "close")
	}
	return nil
}

func (p *Provider) Configure(options ratelimit.Options) error {
	if err := options.Limits.Validate(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.options = options
	return nil
}

func (p *Provider) settings(key string) (string, ratelimit.Limits) {
	p.mu.RLock()
	options := p.options
	p.mu.RUnlock()
	digest := sha256.Sum256(fmt.Appendf(nil, "%d:%s:%s", len(options.KeyPrefix), options.KeyPrefix, key))
	return p.namespace + ":" + hex.EncodeToString(digest[:]), options.Limits
}

func (p *Provider) Check(ctx context.Context, key string) (ratelimit.Result, error) {
	full, limits := p.settings(key)
	reply, err := readScript.Run(ctx, p.client, []string{full}, limits.Window.Milliseconds()).Slice()
	if err != nil {
		return p.degraded(ctx, "check", limits, 1)
	}
	now, count, ok := readReply(reply)
	if !ok {
		return p.degraded(ctx, "check", limits, 1)
	}
	return ratelimit.Decision(now, now.Add(limits.Window), limits, count, 1, nil), nil
}

func (p *Provider) Consume(ctx context.Context, key string, cost int64, override ratelimit.Override) (ratelimit.Result, error) {
	if err := ratelimit.ValidateCost(cost); err != nil {
		return ratelimit.Result{}, err
	}
	full, limits := p.settings(key)
	limits, err := limits.Apply(override)
	if err != nil {
		return ratelimit.Result{}, err
	}
	if cost > maxAtomicCost && cost <= limits.Max {
		return ratelimit.Result{}, errors.New("rate limit redis: one admission can consume at most 1000 tokens")
	}
	id := uuid.New()
	reply, err := consumeScript.Run(ctx, p.client, []string{full}, limits.Window.Milliseconds(), limits.Max, cost, id).Slice()
	if err != nil || len(reply) != 3 {
		return p.degraded(ctx, "consume", limits, cost)
	}
	now, count, ok := readReply(reply[:2])
	allowed, valid := reply[2].(int64)
	if !ok || !valid || allowed != 0 && allowed != 1 || allowed == 1 && (count < cost || count > limits.Max) {
		return p.degraded(ctx, "consume", limits, cost)
	}
	if allowed == 0 {
		return ratelimit.Decision(now, now.Add(limits.Window), limits, count, cost, nil), nil
	}
	return ratelimit.Decision(now, now.Add(limits.Window), limits, count, 0, func(ctx context.Context) error {
		return p.refundAdmission(ctx, full, id, cost)
	}), nil
}

func (p *Provider) Reset(ctx context.Context, key string) error {
	full, _ := p.settings(key)
	if err := p.client.Del(ctx, full).Err(); err != nil {
		return p.failure(ctx, "reset")
	}
	return nil
}

func (p *Provider) GetRemaining(ctx context.Context, key string) (int64, error) {
	result, err := p.Check(ctx, key)
	return result.Remaining, err
}

func (p *Provider) Refund(ctx context.Context, key string, cost int64) error {
	if cost <= 0 {
		return nil
	}
	if err := ratelimit.ValidateCost(cost); err != nil {
		return err
	}
	full, _ := p.settings(key)
	if err := p.client.ZRemRangeByRank(ctx, full, -cost, -1).Err(); err != nil {
		return p.failure(ctx, "refund")
	}
	return nil
}

func (p *Provider) refundAdmission(ctx context.Context, full, id string, cost int64) error {
	members := make([]any, 0, cost)
	for i := int64(1); i <= cost; i++ {
		members = append(members, fmt.Sprintf("%s:%d", id, i))
	}
	if err := p.client.ZRem(ctx, full, members...).Err(); err != nil {
		return p.failure(ctx, "refund")
	}
	return nil
}

func (p *Provider) degraded(ctx context.Context, operation string, limits ratelimit.Limits, cost int64) (ratelimit.Result, error) {
	err := p.failure(ctx, operation)
	if ctx.Err() != nil {
		return ratelimit.Result{}, err
	}
	used := limits.Max
	if p.failOpen {
		used = 0
	}
	now := time.Now()
	result := ratelimit.Decision(now, now.Add(limits.Window), limits, used, cost, nil)
	result.Degraded = true
	return result, nil
}

func (p *Provider) failure(ctx context.Context, operation string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if p.observe != nil {
		p.observe(operation, errUnavailable)
	}
	return errUnavailable
}

func readReply(reply []any) (time.Time, int64, bool) {
	if len(reply) != 2 {
		return time.Time{}, 0, false
	}
	stamp, first := reply[0].(int64)
	count, second := reply[1].(int64)
	return time.UnixMilli(stamp), count, first && second && stamp > 0 && count >= 0 && count <= ratelimit.MaxTokens
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}
