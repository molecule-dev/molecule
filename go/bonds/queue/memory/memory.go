// Package memory provides an application-local queue with delayed and leased deliveries.
package memory

import (
	"context"
	"errors"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/internal/queuewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Config sets queue defaults. A zero value uses a 30-second lease, three
// attempts, immediate explicit Nack, and a one-second handler failure delay.
type Config struct {
	Visibility         time.Duration
	MaxDeliveries      int
	RedeliveryWait     time.Duration
	HandlerFailureWait time.Duration
}

// Provider owns independent memory queues. Its zero value is ready to use.
type Provider struct {
	mu     sync.Mutex
	queues map[string]*source
	config Config
	closed bool
}

var _ queue.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Visibility < 0 || config.RedeliveryWait < 0 || config.HandlerFailureWait < 0 || config.MaxDeliveries < 0 {
		return nil, errors.New("memory queue: invalid provider defaults")
	}
	return &Provider{config: config}, nil
}

func (p *Provider) Ping(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return queuewire.ErrClosed
	}
	return ctx.Err()
}

func (p *Provider) Queue(ctx context.Context, name string) (queue.Queue, error) {
	return p.Create(ctx, name, queue.Options{})
}

func (p *Provider) Create(ctx context.Context, name string, options queue.Options) (queue.Queue, error) {
	if err := queuewire.ValidateName(name); err != nil {
		return nil, err
	}
	if options.Visibility < 0 || options.Retention < 0 || options.MaxDeliveries < 0 || options.MaxBytes < 0 || options.DeadLetter == name {
		return nil, errors.New("memory queue: invalid queue options")
	}
	if options.DeadLetter != "" {
		if err := queuewire.ValidateName(options.DeadLetter); err != nil {
			return nil, err
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil, queuewire.ErrClosed
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return p.create(name, options), nil
}

func (p *Provider) create(name string, options queue.Options) *source {
	if existing := p.queues[name]; existing != nil {
		return existing
	}
	if options.Visibility == 0 {
		options.Visibility = p.config.Visibility
		if options.Visibility == 0 {
			options.Visibility = 30 * time.Second
		}
	}
	if options.MaxDeliveries == 0 {
		options.MaxDeliveries = p.config.MaxDeliveries
		if options.MaxDeliveries == 0 {
			options.MaxDeliveries = 3
		}
	}
	if options.MaxBytes == 0 {
		options.MaxBytes = 1 << 20
	}
	q := &source{provider: p, name: name, options: options, changed: make(chan struct{}), retired: make(chan struct{}), dedup: make(map[string]dedupEntry)}
	if p.queues == nil {
		p.queues = make(map[string]*source)
	}
	p.queues[name] = q
	return q
}

func (p *Provider) Delete(ctx context.Context, name string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if q := p.queues[name]; q != nil {
		q.close()
		delete(p.queues, name)
	}
	return nil
}

func (p *Provider) List(ctx context.Context) ([]string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if p.closed {
		return nil, queuewire.ErrClosed
	}
	return slices.Sorted(maps.Keys(p.queues)), nil
}

// Snapshot copies each queue's pending and leased messages without receiving them.
func (p *Provider) Snapshot(ctx context.Context) (map[string][]queue.Message, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if p.closed {
		return nil, queuewire.ErrClosed
	}
	queues := make(map[string][]queue.Message, len(p.queues))
	for name, q := range p.queues {
		messages := make([]queue.Message, 0, len(q.messages))
		for _, item := range q.messages {
			message, err := queuewire.Snapshot(item.message, 0)
			if err != nil {
				return nil, err
			}
			messages = append(messages, message)
		}
		queues[name] = messages
	}
	return queues, nil
}

// Reset disposes of all queues while keeping the provider open for reuse.
func (p *Provider) Reset(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if p.closed {
		return queuewire.ErrClosed
	}
	p.clear()
	return nil
}

func (p *Provider) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.clear()
	p.closed = true
	return nil
}

func (p *Provider) clear() {
	for _, q := range p.queues {
		q.close()
	}
	clear(p.queues)
}

type dedupEntry struct {
	id      string
	expires time.Time
}

type source struct {
	provider *Provider
	name     string
	options  queue.Options
	changed  chan struct{}
	retired  chan struct{}
	closed   bool
	messages []*stored
	dedup    map[string]dedupEntry
}

type stored struct {
	message   queue.Message
	sentAt    time.Time
	visibleAt time.Time
	leased    time.Time
	receipt   string
	attempts  int
}

func (s *source) Name() string { return s.name }

func (s *source) close() {
	s.closed = true
	close(s.changed)
	close(s.retired)
	s.messages = nil
	clear(s.dedup)
}

func (s *source) signal() {
	close(s.changed)
	s.changed = make(chan struct{})
}

func (s *source) Send(ctx context.Context, message queue.Message) (string, error) {
	copy, err := queuewire.Snapshot(message, s.options.MaxBytes)
	if err != nil {
		return "", err
	}
	s.provider.mu.Lock()
	defer s.provider.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if s.closed {
		return "", queuewire.ErrClosed
	}
	return s.enqueue(copy, time.Now()), nil
}

func (s *source) enqueue(message queue.Message, now time.Time) string {
	if s.options.FIFO && message.DeduplicationID != "" {
		for id, entry := range s.dedup {
			if !entry.expires.After(now) {
				delete(s.dedup, id)
			}
		}
		if existing, seen := s.dedup[message.DeduplicationID]; seen {
			return existing.id
		}
	}
	if message.ID == "" {
		message.ID = uuid.New()
	}
	if s.options.FIFO && message.DeduplicationID != "" {
		s.dedup[message.DeduplicationID] = dedupEntry{message.ID, now.Add(5 * time.Minute)}
	}
	s.messages = append(s.messages, &stored{message: message, sentAt: now, visibleAt: now.Add(message.Delay)})
	s.signal()
	return message.ID
}

func (s *source) SendBatch(ctx context.Context, messages []queue.Message) ([]string, error) {
	ids := make([]string, 0, len(messages))
	for _, message := range messages {
		id, err := s.Send(ctx, message)
		if err != nil {
			return ids, &queue.BatchError{Confirmed: len(ids), Cause: err}
		}
		ids = append(ids, id)
	}
	return ids, nil
}

func (s *source) Receive(ctx context.Context, options queue.ReceiveOptions) ([]queue.Delivery, error) {
	if options.Limit < 0 || options.Visibility < 0 || options.Wait < 0 {
		return nil, errors.New("memory queue: invalid receive options")
	}
	if options.Limit == 0 {
		options.Limit = 10
	}
	if options.Visibility == 0 {
		options.Visibility = s.options.Visibility
	}
	deadline := time.Now().Add(options.Wait)
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		s.provider.mu.Lock()
		if s.closed {
			s.provider.mu.Unlock()
			return []queue.Delivery{}, nil
		}
		now := time.Now()
		deliveries, next := s.lease(now, options)
		changed := s.changed
		s.provider.mu.Unlock()
		if len(deliveries) != 0 || !now.Before(deadline) {
			return deliveries, nil
		}
		if next.IsZero() || next.After(deadline) {
			next = deadline
		}
		timer := time.NewTimer(time.Until(next))
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-changed:
			timer.Stop()
		case <-timer.C:
		}
	}
}

func (s *source) lease(now time.Time, options queue.ReceiveOptions) ([]queue.Delivery, time.Time) {
	result := make([]queue.Delivery, 0, min(options.Limit, len(s.messages)))
	blocked := make(map[string]bool)
	var next time.Time
	kept := s.messages[:0]
	for _, item := range s.messages {
		due := item.visibleAt
		if item.leased.After(due) {
			due = item.leased
		}
		if s.options.Retention > 0 {
			expires := item.sentAt.Add(s.options.Retention)
			if !expires.After(now) && !item.leased.After(now) {
				continue
			}
		}
		if s.options.FIFO && blocked[item.message.GroupID] {
			kept = append(kept, item)
			continue
		}
		if due.After(now) {
			if next.IsZero() || due.Before(next) {
				next = due
			}
		} else if item.attempts >= s.options.MaxDeliveries {
			s.deadLetter(item, now)
			continue
		} else if len(result) < options.Limit {
			item.attempts++
			item.leased = now.Add(options.Visibility)
			item.receipt = uuid.New()
			result = append(result, &delivery{s, item, item.receipt, item.attempts})
		}
		blocked[item.message.GroupID] = s.options.FIFO
		kept = append(kept, item)
	}
	clear(s.messages[len(kept):])
	s.messages = kept
	return result, next
}

func (s *source) deadLetter(item *stored, now time.Time) {
	if name := s.options.DeadLetter; name != "" {
		message := item.message
		message.Delay, message.DeduplicationID = 0, ""
		s.provider.create(name, queue.Options{}).enqueue(message, now)
	}
}

func (s *source) Size(ctx context.Context) (int64, error) {
	s.provider.mu.Lock()
	defer s.provider.mu.Unlock()
	return int64(len(s.messages)), ctx.Err()
}

func (s *source) Purge(ctx context.Context) error {
	s.provider.mu.Lock()
	defer s.provider.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.closed {
		return queuewire.ErrClosed
	}
	s.messages = nil
	s.signal()
	return nil
}

type delivery struct {
	owner   *source
	item    *stored
	receipt string
	count   int
}

func (d *delivery) Message() queue.Message {
	copy, _ := queuewire.Snapshot(d.item.message, 0)
	return copy
}
func (d *delivery) Receipt() string               { return d.receipt }
func (d *delivery) ReceiveCount() int             { return d.count }
func (d *delivery) SentAt() time.Time             { return d.item.sentAt }
func (d *delivery) Ack(ctx context.Context) error { return d.finish(ctx, true, 0) }
func (d *delivery) Nack(ctx context.Context) error {
	return d.finish(ctx, false, d.owner.provider.config.RedeliveryWait)
}

func (d *delivery) finish(ctx context.Context, acknowledge bool, redeliveryWait time.Duration) error {
	queue := d.owner
	queue.provider.mu.Lock()
	defer queue.provider.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	index := slices.Index(queue.messages, d.item)
	now := time.Now()
	if index < 0 || d.item.receipt != d.receipt || !d.item.leased.After(now) {
		return nil
	}
	if acknowledge {
		queue.messages = slices.Delete(queue.messages, index, index+1)
	} else {
		d.item.leased = time.Time{}
		d.item.visibleAt = now.Add(redeliveryWait)
		d.item.receipt = ""
	}
	queue.signal()
	return nil
}
