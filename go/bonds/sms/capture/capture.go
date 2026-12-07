// Package capture intercepts development SMS or records the outcome of an explicit delegate.
package capture

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/sms"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Config struct {
	Sink           activity.Sink
	Delegate       sms.Provider
	IncludePayload bool
}

type Provider struct{ config Config }

var _ sms.Provider = (*Provider)(nil)

func New(config Config) *Provider { return &Provider{config: config} }

func (p *Provider) Send(ctx context.Context, to, message string, options sms.Options) (sms.Result, error) {
	if err := ctx.Err(); err != nil {
		return sms.Result{}, err
	}
	if err := sms.Validate(to, message, options); err != nil {
		return sms.Result{}, err
	}
	id := uuid.New()
	result := sms.Result{ID: "captured-" + id, Status: sms.Sent, To: to}
	var err error
	status := activity.Captured
	if p.config.Delegate != nil {
		result, err = p.config.Delegate.Send(ctx, to, message, options)
		switch {
		case err != nil || result.Status == sms.Failed:
			status = activity.Failed
		case result.Status == sms.Delivered:
			status = activity.Delivered
		default:
			status = activity.Sent
		}
	}
	event := activity.Event{ID: id, Type: activity.SMS, Status: status,
		Timestamp: time.Now().UTC().Format("2006-01-02T15:04:05.000Z")}
	event.Result = struct {
		ID     string     `json:"id"`
		Status sms.Status `json:"status"`
	}{result.ID, result.Status}
	if err != nil {
		event.Result = map[string]string{"error": "SMS delivery failed."}
	}
	if p.config.IncludePayload {
		event.Recipient, event.Summary = to, message
		event.Payload = sms.Message{To: to, Message: message, Options: options}
	}
	activity.Record(ctx, p.config.Sink, event)
	return result, err
}

func (p *Provider) SendBulk(ctx context.Context, messages []sms.Message) sms.BatchResult {
	return sms.SendBulk(ctx, p, messages)
}

func (p *Provider) GetStatus(ctx context.Context, id string) (sms.Delivery, error) {
	if err := ctx.Err(); err != nil {
		return sms.Delivery{}, err
	}
	if p.config.Delegate != nil {
		return p.config.Delegate.GetStatus(ctx, id)
	}
	return sms.Delivery{ID: id, Status: sms.Sent}, nil
}
