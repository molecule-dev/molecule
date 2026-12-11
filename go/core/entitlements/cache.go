package entitlements

import (
	"container/list"
	"context"
	"errors"
	"sync"
	"time"
)

const PlanCacheCategory = "entitlements-plan-cache"

type StoredPlan struct {
	PlanKey   string
	ExpiresAt time.Time
	Anonymous bool
}

type PlanState struct {
	PlanKey   string
	ExpiresAt time.Time
}

type PlanLoader func(context.Context, string) (StoredPlan, bool, error)
type PlanPolicy func(effective PlanState, userID string) string

type CacheConfig struct {
	TTL       time.Duration
	Capacity  int
	Clock     func() time.Time
	Effective PlanPolicy
}

type planEntry struct {
	user  string
	state PlanState
	valid time.Time
}

// PlanCache is app-scoped and caps cache validity at a subscription's expiry.
type PlanCache struct {
	mu         sync.Mutex
	entries    map[string]*list.Element
	order      list.List
	generation uint64
	load       PlanLoader
	cfg        CacheConfig
}

func NewPlanCache(load PlanLoader, cfg CacheConfig) (*PlanCache, error) {
	if load == nil || cfg.TTL < 0 || cfg.Capacity < 0 {
		return nil, errors.New("entitlements: plan cache requires a loader and positive bounds")
	}
	if cfg.TTL == 0 {
		cfg.TTL = 5 * time.Minute
	}
	if cfg.Capacity == 0 {
		cfg.Capacity = 50_000
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	return &PlanCache{load: load, cfg: cfg, entries: make(map[string]*list.Element)}, nil
}

func (c *PlanCache) Resolve(ctx context.Context, user string) (PlanState, error) {
	if user == "" {
		return PlanState{}, nil
	}
	for range 4 {
		if err := ctx.Err(); err != nil {
			return PlanState{}, err
		}
		now := c.cfg.Clock()
		c.mu.Lock()
		if item := c.entries[user]; item != nil {
			entry := item.Value.(planEntry)
			if entry.valid.After(now) {
				c.mu.Unlock()
				return entry.state, nil
			}
			c.remove(item)
		}
		snapshot := c.generation
		c.mu.Unlock()
		stored, found, err := c.load(ctx, user)
		if err != nil {
			return PlanState{}, err
		}
		now = c.cfg.Clock()
		state, until := c.effective(stored, found, user, now)
		c.mu.Lock()
		if snapshot != c.generation {
			c.mu.Unlock()
			continue
		}
		if existing := c.entries[user]; existing != nil {
			c.remove(existing)
		}
		if c.order.Len() >= c.cfg.Capacity {
			c.remove(c.order.Front())
		}
		c.entries[user] = c.order.PushBack(planEntry{user: user, state: state, valid: until})
		c.mu.Unlock()
		return state, nil
	}
	return PlanState{}, errors.New("entitlements: plan changed while it was being resolved")
}

func (c *PlanCache) effective(plan StoredPlan, found bool, user string, now time.Time) (PlanState, time.Time) {
	until := now.Add(c.cfg.TTL)
	if !found {
		return PlanState{}, until
	}
	if plan.Anonymous {
		return PlanState{PlanKey: "anonymous"}, until
	}
	state := PlanState{PlanKey: plan.PlanKey, ExpiresAt: plan.ExpiresAt}
	if !plan.ExpiresAt.IsZero() {
		if !plan.ExpiresAt.After(now) {
			state.PlanKey = ""
		} else if plan.ExpiresAt.Before(until) {
			until = plan.ExpiresAt
		}
	}
	if c.cfg.Effective != nil {
		state.PlanKey = c.cfg.Effective(state, user)
	}
	return state, until
}

func (c *PlanCache) Invalidate(user string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.generation++
	if item := c.entries[user]; item != nil {
		c.remove(item)
	}
}

func (c *PlanCache) Clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.generation++
	clear(c.entries)
	c.order.Init()
}

func (c *PlanCache) Size() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}

func (c *PlanCache) Sweep() {
	now := c.cfg.Clock()
	c.mu.Lock()
	defer c.mu.Unlock()
	// Paid entitlements can expire before earlier, free cache entries.
	for _, item := range c.entries {
		if !item.Value.(planEntry).valid.After(now) {
			c.remove(item)
		}
	}
}

func (c *PlanCache) remove(item *list.Element) {
	delete(c.entries, item.Value.(planEntry).user)
	c.order.Remove(item)
}
