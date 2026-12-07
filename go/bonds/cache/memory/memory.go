// Package memory provides a bounded in-process LRU cache bond.
package memory

import (
	"container/list"
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/cache/internal/operations"
	"github.com/molecule-dev/molecule/go/core/cache"
)

// Config controls capacity, lifetime and the clock.
type Config struct {
	Capacity   int
	DefaultTTL time.Duration
	Clock      func() time.Time
}

type sharedOperations = operations.Operations

// Provider is a thread-safe in-memory cache.
type Provider struct {
	sharedOperations
	mu      sync.Mutex
	entries map[string]*list.Element
	order   list.List
	tags    map[string]map[string]struct{}
	cfg     Config
	closed  bool
}

type entry struct {
	key   string
	value []byte
	until time.Time
	tags  []string
}

var _ cache.Provider = (*Provider)(nil)

// New creates a memory cache. Zero capacity selects a bounded default.
func New(config Config) (*Provider, error) {
	if config.Capacity < 0 || config.DefaultTTL < 0 {
		return nil, errors.New("cache memory: capacity and TTL must be nonnegative")
	}
	if config.Capacity == 0 {
		config.Capacity = 1000
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	p := &Provider{cfg: config, entries: make(map[string]*list.Element), tags: make(map[string]map[string]struct{})}
	p.sharedOperations.Store = p
	return p, nil
}

// Get retrieves a copy of the value and records a cache hit as recently used.
func (p *Provider) Get(ctx context.Context, key string) ([]byte, bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.available(ctx); err != nil {
		return nil, false, err
	}
	element := p.entries[key]
	if element == nil {
		return nil, false, nil
	}
	item := element.Value.(entry)
	if !item.until.IsZero() && !p.cfg.Clock().Before(item.until) {
		p.remove(element)
		return nil, false, nil
	}
	p.order.MoveToFront(element)
	return slices.Clone(item.value), true, nil
}

// Set stores a value and atomically updates its lifetime and tags.
func (p *Provider) Set(ctx context.Context, key string, value []byte, options cache.Options) error {
	if key == "" || options.TTL < 0 {
		return errors.New("cache memory: invalid key or TTL")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.available(ctx); err != nil {
		return err
	}
	if element := p.entries[key]; element != nil {
		p.remove(element)
	}
	for len(p.entries) >= p.cfg.Capacity {
		p.remove(p.order.Back())
	}
	item := entry{key: key, value: slices.Clone(value), tags: slices.Clone(options.Tags)}
	ttl := options.TTL
	if ttl == 0 {
		ttl = p.cfg.DefaultTTL
	}
	if ttl > 0 {
		item.until = p.cfg.Clock().Add(ttl)
	}
	p.entries[key] = p.order.PushFront(item)
	for _, tag := range item.tags {
		if p.tags[tag] == nil {
			p.tags[tag] = make(map[string]struct{})
		}
		p.tags[tag][key] = struct{}{}
	}
	return nil
}

// Delete removes an entry and its tag references.
func (p *Provider) Delete(ctx context.Context, key string) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.available(ctx); err != nil {
		return false, err
	}
	element := p.entries[key]
	if element == nil {
		return false, nil
	}
	item := element.Value.(entry)
	p.remove(element)
	return item.until.IsZero() || p.cfg.Clock().Before(item.until), nil
}

// InvalidateTag drops all keys carrying the tag.
func (p *Provider) InvalidateTag(ctx context.Context, tag string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.available(ctx); err != nil {
		return err
	}
	for key := range p.tags[tag] {
		p.remove(p.entries[key])
	}
	return nil
}

// Clear removes all entries in this provider.
func (p *Provider) Clear(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.available(ctx); err != nil {
		return err
	}
	p.clear()
	return nil
}

// Ping checks whether this instance remains open.
func (p *Provider) Ping(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.available(ctx)
}

// Close removes entries and stops this provider from taking new calls.
func (p *Provider) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	p.clear()
	return nil
}

func (p *Provider) available(ctx context.Context) error {
	if p.closed {
		return errors.New("cache memory: provider is closed")
	}
	return ctx.Err()
}

func (p *Provider) clear() {
	clear(p.entries)
	clear(p.tags)
	p.order.Init()
}

func (p *Provider) remove(element *list.Element) {
	item := element.Value.(entry)
	p.order.Remove(element)
	delete(p.entries, item.key)
	for _, tag := range item.tags {
		delete(p.tags[tag], item.key)
		if len(p.tags[tag]) == 0 {
			delete(p.tags, tag)
		}
	}
}
