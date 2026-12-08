// Package capture intercepts development channel messages and can tee a delegate.
package capture

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Config struct {
	Sink           activity.Sink
	Delegate       channel.Provider
	IncludePayload bool
}

type Provider struct{ config Config }

var _ channel.Provider = (*Provider)(nil)

func New(config Config) *Provider { return &Provider{config: config} }

func (p *Provider) Name() string {
	if p.config.Delegate != nil {
		return p.config.Delegate.Name()
	}
	return "capture"
}

func (p *Provider) SendMessage(ctx context.Context, to string, message channel.Outbound) (channel.SendResult, error) {
	if err := ctx.Err(); err != nil {
		return channel.SendResult{}, err
	}
	now := time.Now().UTC()
	id := uuid.New()
	result := channel.SendResult{MessageID: "captured-" + id, DeliveredAt: now}
	status := activity.Captured
	var err error
	if p.config.Delegate != nil {
		result, err = p.config.Delegate.SendMessage(ctx, to, message)
		status = activity.Sent
		if err != nil {
			status = activity.Failed
		}
	}
	item := activity.Event{ID: id, Type: activity.Channel, Status: status,
		Timestamp: now.Format("2006-01-02T15:04:05.000Z"), Result: result,
	}
	if err != nil {
		item.Result = map[string]string{"error": "Channel delivery failed."}
	}
	if p.config.IncludePayload {
		item.Recipient, item.Summary = to, message.Text
		item.Payload = struct {
			To      string           `json:"to"`
			Message channel.Outbound `json:"message"`
		}{to, message}
	}
	activity.Record(ctx, p.config.Sink, item)
	return result, err
}

func (p *Provider) VerifyWebhookSignature(headers http.Header, raw []byte) bool {
	return p.config.Delegate != nil && p.config.Delegate.VerifyWebhookSignature(headers, raw)
}

func (p *Provider) ParseInbound(raw []byte) (channel.Inbound, error) {
	if p.config.Delegate != nil {
		return p.config.Delegate.ParseInbound(raw)
	}
	if len(raw) > channel.MaxInboundBytes || !json.Valid(raw) {
		return channel.Inbound{}, channel.ErrInvalidMessage
	}
	return channel.Inbound{Channel: p.Name(), Payload: json.RawMessage(bytes.Clone(raw)), ReceivedAt: time.Now().UTC()}, nil
}

func (p *Provider) ListSupportedFeatures() channel.Features {
	if p.config.Delegate != nil {
		return p.config.Delegate.ListSupportedFeatures()
	}
	return channel.Features{Text: true, Buttons: true, Attachments: true, Threads: true}
}
