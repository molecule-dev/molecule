// Package roundrobin implements the default health-aware upstream selection.
package roundrobin

import (
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/upstreambalancer"
)

const DefaultCooldown = 10 * time.Second

type Config struct {
	// Cooldown defaults to DefaultCooldown. A zero duration disables suspicion.
	Cooldown *time.Duration
	Clock    func() time.Time
}

type Balancer struct {
	mu       sync.Mutex
	cooldown time.Duration
	clock    func() time.Time
	cursor   map[string]int
	failures map[string]time.Time
	draining map[string]bool
}

var _ upstreambalancer.Provider = (*Balancer)(nil)

func New(config Config) *Balancer {
	clock, cooldown := config.Clock, DefaultCooldown
	if clock == nil {
		clock = time.Now
	}
	if config.Cooldown != nil {
		cooldown = max(0, *config.Cooldown).Truncate(time.Millisecond)
	}
	return &Balancer{clock: clock, cooldown: cooldown, cursor: make(map[string]int), failures: make(map[string]time.Time), draining: make(map[string]bool)}
}

func (*Balancer) Name() string { return "default" }

func (b *Balancer) Pick(host string, members []upstreambalancer.Member) (upstreambalancer.Member, error) {
	return b.choose(host, "", members)
}

func (b *Balancer) PickRetry(host string, avoid upstreambalancer.Member, members []upstreambalancer.Member) (upstreambalancer.Member, error) {
	return b.choose(host, avoid.Key(), members)
}

func (b *Balancer) choose(host, avoid string, members []upstreambalancer.Member) (upstreambalancer.Member, error) {
	switch len(members) {
	case 0:
		return upstreambalancer.Member{}, upstreambalancer.ErrEmpty
	case 1:
		return members[0], nil
	}
	now := b.clock()
	b.mu.Lock()
	defer b.mu.Unlock()
	start := b.cursor[host] % len(members)
	first := -1
	for i := range members {
		index := (start + i) % len(members)
		member := members[index]
		key := member.Key()
		if key == avoid {
			continue
		}
		if first < 0 {
			first = index
		}
		if !member.Draining && !b.draining[key] && !b.suspect(key, now) {
			first = index
			break
		}
	}
	if first < 0 {
		return members[0], nil
	}
	b.cursor[host] = (first + 1) % len(members)
	return members[first], nil
}

func (b *Balancer) suspect(key string, now time.Time) bool {
	failed, found := b.failures[key]
	if !found {
		return false
	}
	if now.Sub(failed) < b.cooldown {
		return true
	}
	delete(b.failures, key)
	return false
}

func (b *Balancer) NoteFailure(member upstreambalancer.Member) {
	now := b.clock()
	b.mu.Lock()
	defer b.mu.Unlock()
	b.failures[member.Key()] = now
}

func (b *Balancer) NoteSuccess(member upstreambalancer.Member) {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.failures, member.Key())
}

func (b *Balancer) IsSuspect(member upstreambalancer.Member) bool {
	now := b.clock()
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.suspect(member.Key(), now)
}

func (b *Balancer) MarkDraining(key string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.draining[key] = true
}

func (b *Balancer) ClearDraining(key string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.draining, key)
}

func (b *Balancer) IsDraining(member upstreambalancer.Member) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return member.Draining || b.draining[member.Key()]
}

func (b *Balancer) Reset() {
	b.mu.Lock()
	defer b.mu.Unlock()
	clear(b.cursor)
	clear(b.failures)
	clear(b.draining)
}
