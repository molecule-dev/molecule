// Package capture records outgoing email and can tee a real transport.
package capture

import (
	"context"
	"maps"
	"net/mail"
	"slices"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Provider is an isolated in-memory email capture transport.
type Provider struct {
	mu      sync.Mutex
	records []emails.Message
	config  *Config
}

var _ emails.Transport = (*Provider)(nil)

type Config struct {
	Sink           activity.Sink
	Delegate       emails.Transport
	IncludePayload bool
	Registry       *bond.Registry
}

func New(config Config) *Provider { return &Provider{config: &config} }

func (p *Provider) RecordsActivity() bool { return p.sink() != nil }

func (p *Provider) sink() activity.Sink {
	if p.config == nil {
		return nil
	}
	if p.config.Sink != nil {
		return p.config.Sink
	}
	sink, _ := activity.GetSink(p.config.Registry)
	return sink
}

// ActivitySinkError classifies a capture failure without exposing event data.
type ActivitySinkError struct{}

func (ActivitySinkError) Error() string { return "email activity could not be recorded" }

// EmailDeliveryError classifies a transport failure without exposing the provider response.
type EmailDeliveryError struct{}

func (EmailDeliveryError) Error() string { return "email delivery failed" }

// SendMail records the configured activity or stores a snapshot in memory.
func (p *Provider) SendMail(ctx context.Context, message emails.Message) (emails.Result, error) {
	if err := ctx.Err(); err != nil {
		return emails.Result{}, err
	}
	if p.config != nil {
		return p.send(ctx, message)
	}
	p.mu.Lock()
	p.records = append(p.records, clone(message))
	p.mu.Unlock()
	return captured(message, uuid.New()), nil
}

func captured(message emails.Message, id string) emails.Result {
	accepted := make([]string, 0, len(message.To)+len(message.CC)+len(message.BCC))
	for _, list := range [][]mail.Address{message.To, message.CC, message.BCC} {
		for _, address := range list {
			accepted = append(accepted, address.Address)
		}
	}
	return emails.Result{Accepted: accepted, Rejected: []string{}, MessageID: id}
}

func (p *Provider) send(ctx context.Context, message emails.Message) (emails.Result, error) {
	id := uuid.New()
	result := captured(emails.Message{To: message.To}, "captured-"+id)
	var err error
	status := activity.Captured
	if p.config.Delegate != nil {
		result, err = p.config.Delegate.SendMail(ctx, message)
		status = activity.Sent
		if err != nil || len(result.Rejected) > 0 && len(result.Accepted) == 0 {
			status = activity.Failed
		}
	}
	event := activity.Event{ID: id, Type: activity.Email, Status: status,
		Timestamp: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), Result: map[string]string{"messageId": result.MessageID}}
	if err != nil {
		event.Result = map[string]string{"error": "Email delivery failed."}
		p.reportFailure(ctx, "send", EmailDeliveryError{})
	}
	if p.config.IncludePayload {
		event.Summary = message.Subject
		if len(message.To) > 0 {
			event.Recipient = message.To[0].Address
		}
		event.Payload = struct {
			Subject string `json:"subject"`
			Text    string `json:"text,omitempty"`
			HTML    string `json:"html,omitempty"`
		}{message.Subject, message.Text, message.HTML}
		if err == nil {
			event.Result = emails.Result{Accepted: slices.Clone(result.Accepted), Rejected: slices.Clone(result.Rejected), MessageID: result.MessageID}
		}
	}
	if sink := p.sink(); sink != nil && ctx.Err() == nil && !activity.Record(ctx, sink, event) {
		p.reportFailure(ctx, "record", ActivitySinkError{})
	}
	return result, err
}

func (p *Provider) reportFailure(ctx context.Context, operation string, cause error) {
	analytics.TrackBondFailure(ctx, p.config.Registry, analytics.BondFailure{Bond: "emails-capture", Operation: operation, Cause: cause})
}

// Messages returns an isolated snapshot of captured mail.
func (p *Provider) Messages() []emails.Message {
	p.mu.Lock()
	defer p.mu.Unlock()
	result := make([]emails.Message, len(p.records))
	for i, record := range p.records {
		result[i] = clone(record)
	}
	return result
}

// Clear drops all captured messages.
func (p *Provider) Clear() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.records = nil
}

func clone(message emails.Message) emails.Message {
	message.To = slices.Clone(message.To)
	message.CC = slices.Clone(message.CC)
	message.BCC = slices.Clone(message.BCC)
	message.Headers = maps.Clone(message.Headers)
	if message.ReplyTo != nil {
		address := *message.ReplyTo
		message.ReplyTo = &address
	}
	message.Attachments = slices.Clone(message.Attachments)
	for i := range message.Attachments {
		message.Attachments[i].Content = slices.Clone(message.Attachments[i].Content)
	}
	return message
}
