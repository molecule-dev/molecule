// Package queue delivers webhooks in a bounded in-memory worker queue.
package queue

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/internal/webhookwire"
)

type Config struct {
	Timeout, BaseDelay, MaxDelay           time.Duration
	AllowHTTP                              bool
	SignatureHeader                        string
	MaxRetries                             *int
	Concurrency, Capacity                  int
	MaxRegistrations, MaxLog, MaxBodyBytes int
}

type job struct {
	id, registrationID, event, key string
	payload                        []byte
	queuedAt                       time.Time
}

type Provider struct {
	state               *webhookwire.State
	jobs                chan job
	done                chan struct{}
	life                context.Context
	cancel              context.CancelFunc
	baseDelay, maxDelay time.Duration
	mu                  sync.Mutex
	closed              bool
}

var _ webhook.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) { return newProvider(config, nil) }

func newProvider(config Config, sender webhookwire.Sender) (*Provider, error) {
	if config.BaseDelay < 0 || config.MaxDelay < 0 || config.Capacity < 0 || config.Concurrency < 0 || config.Concurrency > 100 {
		return nil, errors.New("webhook queue: invalid delivery timing or queue size")
	}
	if config.BaseDelay == 0 {
		config.BaseDelay = time.Second
	}
	if config.MaxDelay == 0 {
		config.MaxDelay = time.Minute
	}
	if config.Capacity == 0 {
		config.Capacity = 256
	}
	if config.Concurrency == 0 {
		config.Concurrency = 10
	}
	retries := 5
	if config.MaxRetries != nil {
		retries = *config.MaxRetries
	}
	state, err := webhookwire.NewState(webhookwire.Config{
		Timeout: config.Timeout, AllowHTTP: config.AllowHTTP, SignatureHeader: config.SignatureHeader, DefaultRetries: retries,
		MaxRegistrations: config.MaxRegistrations, MaxLog: config.MaxLog, MaxBodyBytes: config.MaxBodyBytes,
	}, sender)
	if err != nil {
		return nil, err
	}
	life, cancel := context.WithCancel(context.Background())
	p := &Provider{state: state, jobs: make(chan job, config.Capacity), done: make(chan struct{}), life: life, cancel: cancel,
		baseDelay: min(config.BaseDelay, config.MaxDelay), maxDelay: config.MaxDelay,
	}
	var workers sync.WaitGroup
	for range config.Concurrency {
		workers.Go(func() {
			for next := range p.jobs {
				p.deliver(next)
			}
		})
	}
	go func() {
		workers.Wait()
		p.state.Close()
		close(p.done)
	}()
	return p, nil
}

func (p *Provider) Register(ctx context.Context, address string, events []string, options webhook.Options) (webhook.Registration, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return webhook.Registration{}, webhook.ErrClosed
	}
	return p.state.Register(ctx, address, events, options)
}

func (p *Provider) Unregister(ctx context.Context, id string) error {
	return p.state.Unregister(ctx, id)
}

func (p *Provider) List(ctx context.Context) ([]webhook.Registration, error) {
	return p.state.List(ctx)
}

func (p *Provider) GetDeliveryLog(ctx context.Context, id string, page webhook.Page) ([]webhook.Delivery, error) {
	return p.state.GetDeliveryLog(ctx, id, page)
}

func (p *Provider) Dispatch(ctx context.Context, event string, payload any) ([]webhook.Result, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	raw, err := p.state.Body(event, payload)
	if err != nil {
		return nil, err
	}
	ids := p.state.Matching(event)
	queued := make([]job, 0, len(ids))
	for _, id := range ids {
		key := uuid.New()
		queued = append(queued, job{id: key, registrationID: id, event: event, key: key, payload: raw})
	}
	return p.enqueue(ctx, queued)
}

func (p *Provider) Retry(ctx context.Context, id string) (webhook.Result, error) {
	if err := ctx.Err(); err != nil {
		return webhook.Result{}, err
	}
	original, err := p.state.Original(id)
	if err != nil {
		return webhook.Result{}, err
	}
	results, err := p.enqueue(ctx, []job{{id: uuid.New(), registrationID: original.WebhookID, event: original.Event, key: original.Key, payload: original.Payload}})
	if err != nil {
		return webhook.Result{}, err
	}
	return results[0], nil
}

func (p *Provider) enqueue(ctx context.Context, jobs []job) ([]webhook.Result, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil, webhook.ErrClosed
	}
	if len(jobs) > cap(p.jobs)-len(p.jobs) {
		return nil, webhook.ErrQueueFull
	}
	results := make([]webhook.Result, 0, len(jobs))
	for _, job := range jobs {
		job.queuedAt = time.Now().UTC()
		p.jobs <- job
		results = append(results, webhook.Result{WebhookID: job.registrationID, DeliveryID: job.id, Status: http.StatusAccepted, Success: true})
	}
	return results, nil
}

func (p *Provider) deliver(job job) {
	retries := p.state.Retries(job.registrationID)
	current := p.state.Post(p.life, job.registrationID, job.id, job.event, job.key, job.payload)
	delay := p.baseDelay
	for i := 0; i < retries && !current.Success && webhookwire.Pause(p.life, delay); i++ {
		current = p.state.Post(p.life, job.registrationID, job.id, job.event, job.key, job.payload)
		delay += min(delay, p.maxDelay-delay)
	}
	current.CreatedAt = job.queuedAt
	p.state.Record(current)
}

// Shutdown stops accepting work, drains the queue, and cancels outstanding
// delivery attempts if the supplied deadline expires.
func (p *Provider) Shutdown(ctx context.Context) error {
	p.mu.Lock()
	if !p.closed {
		p.closed = true
		close(p.jobs)
	}
	p.mu.Unlock()
	select {
	case <-p.done:
		p.cancel()
		return nil
	case <-ctx.Done():
		p.cancel()
		return ctx.Err()
	}
}
