// Package capture intercepts webhook delivery and optionally wraps a delegate.
package capture

import (
	"context"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Config struct {
	Sink           activity.Sink
	Delegate       webhook.Provider
	IncludePayload bool
}

type Provider struct{ config Config }

var _ webhook.Provider = (*Provider)(nil)

func New(config Config) *Provider { return &Provider{config: config} }

func (p *Provider) Register(ctx context.Context, address string, events []string, config webhook.Options) (webhook.Registration, error) {
	if err := ctx.Err(); err != nil {
		return webhook.Registration{}, err
	}
	if p.config.Delegate != nil {
		return p.config.Delegate.Register(ctx, address, events, config)
	}
	return webhook.Registration{ID: "captured-" + uuid.New(), URL: address, Events: slices.Clone(events), Secret: config.Secret, Active: true, CreatedAt: time.Now().UTC()}, nil
}

func (p *Provider) Unregister(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if p.config.Delegate != nil {
		return p.config.Delegate.Unregister(ctx, id)
	}
	return nil
}

func (p *Provider) Dispatch(ctx context.Context, event string, payload any) ([]webhook.Result, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	id := uuid.New()
	status := activity.Captured
	var results []webhook.Result
	var err error
	if p.config.Delegate != nil {
		status = activity.Sent
		results, err = p.config.Delegate.Dispatch(ctx, event, payload)
		if err != nil {
			status = activity.Failed
		}
	} else {
		results = []webhook.Result{{WebhookID: "captured-" + id, DeliveryID: "captured-" + uuid.New(), Status: 200, Success: true}}
	}
	item := activity.Event{ID: id, Type: activity.Webhook, Status: status, Recipient: event, Summary: "Webhook dispatch: " + event,
		Timestamp: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), Result: slices.Clone(results),
	}
	if err != nil {
		item.Result = map[string]string{"error": "Webhook delivery could not be dispatched."}
	}
	if p.config.IncludePayload {
		item.Payload = struct {
			Event   string `json:"event"`
			Payload any    `json:"payload"`
		}{event, payload}
	}
	activity.Record(ctx, p.config.Sink, item)
	return results, err
}

func (p *Provider) List(ctx context.Context) ([]webhook.Registration, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if p.config.Delegate != nil {
		return p.config.Delegate.List(ctx)
	}
	return []webhook.Registration{}, nil
}

func (p *Provider) GetDeliveryLog(ctx context.Context, id string, page webhook.Page) ([]webhook.Delivery, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if p.config.Delegate != nil {
		return p.config.Delegate.GetDeliveryLog(ctx, id, page)
	}
	return []webhook.Delivery{}, nil
}

func (p *Provider) Retry(ctx context.Context, id string) (webhook.Result, error) {
	if err := ctx.Err(); err != nil {
		return webhook.Result{}, err
	}
	if p.config.Delegate != nil {
		return p.config.Delegate.Retry(ctx, id)
	}
	return webhook.Result{WebhookID: "captured-" + uuid.New(), DeliveryID: id, Status: 200, Success: true}, nil
}
