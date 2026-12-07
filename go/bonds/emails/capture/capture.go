// Package capture records outgoing email without external delivery.
package capture

import (
	"context"
	"maps"
	"net/mail"
	"slices"
	"sync"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Provider is an isolated in-memory email capture transport.
type Provider struct {
	mu      sync.Mutex
	records []emails.Message
}

var _ emails.Transport = (*Provider)(nil)

// SendMail stores a snapshot of the message and reports local capture acceptance.
func (p *Provider) SendMail(ctx context.Context, message emails.Message) (emails.Result, error) {
	if err := ctx.Err(); err != nil {
		return emails.Result{}, err
	}
	p.mu.Lock()
	p.records = append(p.records, clone(message))
	p.mu.Unlock()
	accepted := make([]string, 0, len(message.To)+len(message.CC)+len(message.BCC))
	for _, list := range [][]mail.Address{message.To, message.CC, message.BCC} {
		for _, address := range list {
			accepted = append(accepted, address.Address)
		}
	}
	return emails.Result{Accepted: accepted, Rejected: []string{}, MessageID: uuid.New()}, nil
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
