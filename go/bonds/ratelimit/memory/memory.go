// Package memory implements application-scoped fixed-window rate limiting.
package memory

import (
	"container/list"
	"context"
	"errors"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/ratelimit"
)

type Config struct {
	ratelimit.Options
	Capacity int
	Clock    func() time.Time
}

type bucket struct {
	start, end time.Time
	count      int64
	charges    list.List
}

type charge struct {
	cost    int64
	element *list.Element
	end     time.Time
}

type bucketKey struct{ prefix, name string }

type Provider struct {
	mu       sync.Mutex
	options  ratelimit.Options
	clock    func() time.Time
	capacity int
	buckets  map[bucketKey]*bucket
	sweepAt  time.Time
	earliest time.Time
}

var _ ratelimit.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Limits == (ratelimit.Limits{}) {
		config.Limits = ratelimit.Defaults()
	}
	if config.Capacity < 0 {
		return nil, errors.New("rate limit memory: invalid capacity")
	}
	if config.Capacity == 0 {
		config.Capacity = 10_000
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	if err := config.Limits.Validate(); err != nil {
		return nil, err
	}
	return &Provider{options: config.Options, clock: config.Clock, capacity: config.Capacity, buckets: make(map[bucketKey]*bucket)}, nil
}

func (p *Provider) Configure(options ratelimit.Options) error {
	if err := options.Limits.Validate(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if options.Limits.Window > p.options.Limits.Window {
		p.earliest = time.Time{}
		for _, current := range p.buckets {
			if extended := current.start.Add(options.Limits.Window); extended.After(current.end) {
				current.end = extended
			}
			if p.earliest.IsZero() || current.end.Before(p.earliest) {
				p.earliest = current.end
			}
		}
	}
	p.options = options
	return nil
}

func (p *Provider) key(key string) bucketKey { return bucketKey{p.options.KeyPrefix, key} }

func (p *Provider) Check(ctx context.Context, key string) (ratelimit.Result, error) {
	if err := ctx.Err(); err != nil {
		return ratelimit.Result{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	limits := p.options.Limits
	now := p.clock()
	b, saturated := p.lookup(p.key(key), now, limits.Window)
	if saturated {
		return ratelimit.Decision(now, b.end, limits, limits.Max, 1, nil), nil
	}
	return ratelimit.Decision(now, b.start.Add(limits.Window), limits, b.count, 1, nil), nil
}

func (p *Provider) Consume(ctx context.Context, key string, cost int64, override ratelimit.Override) (ratelimit.Result, error) {
	if err := ctx.Err(); err != nil {
		return ratelimit.Result{}, err
	}
	if err := ratelimit.ValidateCost(cost); err != nil {
		return ratelimit.Result{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	limits, err := p.options.Limits.Apply(override)
	if err != nil {
		return ratelimit.Result{}, err
	}
	full := p.key(key)
	now := p.clock()
	b, saturated := p.lookup(full, now, limits.Window)
	if saturated {
		return ratelimit.Decision(now, b.end, limits, limits.Max, cost, nil), nil
	}
	end := b.start.Add(limits.Window)
	if decision := ratelimit.Decision(now, end, limits, b.count, cost, nil); !decision.Allowed {
		return decision, nil
	}
	ticket := &charge{cost: cost, end: end}
	ticket.element = b.charges.PushBack(ticket)
	b.count += cost
	if end.After(b.end) {
		b.end = end
	}
	if p.earliest.IsZero() || b.end.Before(p.earliest) {
		p.earliest = b.end
	}
	p.buckets[full] = b
	return ratelimit.Decision(now, end, limits, b.count, 0, func(ctx context.Context) error {
		return p.refundCharge(ctx, full, b, ticket)
	}), nil
}

func (p *Provider) lookup(key bucketKey, now time.Time, window time.Duration) (*bucket, bool) {
	if !now.Before(p.sweepAt) || len(p.buckets) == p.capacity && !now.Before(p.earliest) {
		p.earliest = time.Time{}
		for key, current := range p.buckets {
			if !now.Before(current.end) {
				delete(p.buckets, key)
			} else if p.earliest.IsZero() || current.end.Before(p.earliest) {
				p.earliest = current.end
			}
		}
		p.sweepAt = now.Add(min(window, time.Minute))
	}
	if current := p.buckets[key]; current != nil {
		end := current.start.Add(window)
		if now.Before(end) {
			return current, false
		}
		delete(p.buckets, key)
	}
	if len(p.buckets) == p.capacity {
		return &bucket{end: p.earliest}, true
	}
	return &bucket{start: now, end: now.Add(window)}, false
}

func (p *Provider) Reset(ctx context.Context, key string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.buckets, p.key(key))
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
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := ratelimit.ValidateCost(cost); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	full := p.key(key)
	b := p.buckets[full]
	if b == nil || !p.clock().Before(b.start.Add(p.options.Limits.Window)) {
		return nil
	}
	for cost > 0 && b.charges.Len() != 0 {
		ticket := b.charges.Back().Value.(*charge)
		amount := min(cost, ticket.cost)
		cost -= amount
		p.credit(full, b, ticket, amount)
	}
	return nil
}

func (p *Provider) refundCharge(ctx context.Context, key bucketKey, b *bucket, ticket *charge) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.buckets[key] == b && ticket.cost != 0 && p.clock().Before(ticket.end) {
		p.credit(key, b, ticket, ticket.cost)
	}
	return nil
}

func (p *Provider) credit(key bucketKey, b *bucket, ticket *charge, amount int64) {
	ticket.cost -= amount
	b.count -= amount
	if ticket.cost == 0 {
		b.charges.Remove(ticket.element)
	}
	if b.count == 0 {
		delete(p.buckets, key)
	}
}
