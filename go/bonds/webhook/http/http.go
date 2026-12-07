// Package webhookhttp delivers signed webhooks directly over HTTP.
package webhookhttp

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/internal/webhookwire"
)

type Config struct {
	Timeout, RetryDelay                    time.Duration
	AllowHTTP                              bool
	SignatureHeader                        string
	RetryCount                             *int
	Concurrency                            int
	MaxRegistrations, MaxLog, MaxBodyBytes int
}

type Provider struct {
	state       *webhookwire.State
	gate        chan struct{}
	concurrency int
	retryDelay  time.Duration
}

var _ webhook.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) { return newProvider(config, nil) }

func newProvider(config Config, sender webhookwire.Sender) (*Provider, error) {
	if config.RetryDelay < 0 || config.Concurrency < 0 || config.Concurrency > 100 {
		return nil, errors.New("webhook HTTP: invalid retry delay or concurrency")
	}
	if config.RetryDelay == 0 {
		config.RetryDelay = time.Second
	}
	if config.Concurrency == 0 {
		config.Concurrency = 10
	}
	retries := 3
	if config.RetryCount != nil {
		retries = *config.RetryCount
	}
	state, err := webhookwire.NewState(webhookwire.Config{
		Timeout: config.Timeout, AllowHTTP: config.AllowHTTP, SignatureHeader: config.SignatureHeader, DefaultRetries: retries,
		MaxRegistrations: config.MaxRegistrations, MaxLog: config.MaxLog, MaxBodyBytes: config.MaxBodyBytes,
	}, sender)
	if err != nil {
		return nil, err
	}
	return &Provider{state: state, gate: make(chan struct{}, config.Concurrency), concurrency: config.Concurrency, retryDelay: config.RetryDelay}, nil
}

func (p *Provider) Register(ctx context.Context, address string, events []string, options webhook.Options) (webhook.Registration, error) {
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
	results := make([]webhook.Result, len(ids))
	work := make(chan int, len(ids))
	for i := range ids {
		work <- i
	}
	close(work)
	var workers sync.WaitGroup
	for range min(len(ids), p.concurrency) {
		workers.Go(func() {
			for i := range work {
				results[i] = p.deliver(ctx, ids[i], event, uuid.New(), raw, p.state.Retries(ids[i]))
			}
		})
	}
	workers.Wait()
	return results, nil
}

func (p *Provider) Retry(ctx context.Context, id string) (webhook.Result, error) {
	if err := ctx.Err(); err != nil {
		return webhook.Result{}, err
	}
	original, err := p.state.Original(id)
	if err != nil {
		return webhook.Result{}, err
	}
	return p.deliver(ctx, original.WebhookID, original.Event, original.Key, original.Payload, 0), nil
}

func (p *Provider) Close() { p.state.Close() }

func (p *Provider) deliver(ctx context.Context, id, event, key string, payload []byte, retries int) webhook.Result {
	result := webhook.Result{WebhookID: id}
	for attempt := 0; attempt <= retries; attempt++ {
		if attempt != 0 && !webhookwire.Pause(ctx, p.retryDelay) {
			break
		}
		select {
		case p.gate <- struct{}{}:
		case <-ctx.Done():
			return result
		}
		current := p.state.Post(ctx, id, uuid.New(), event, key, payload)
		<-p.gate
		p.state.Record(current)
		result = current.Result()
		if result.Success {
			break
		}
	}
	return result
}
