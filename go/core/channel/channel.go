// Package channel defines outbound messaging and authenticated inbound events.
package channel

import (
	"context"
	"errors"
	"net/http"
	"time"
)

const Category = "channel"
const MaxInboundBytes = 1 << 20

var ErrUnauthorized = errors.New("channel: invalid inbound authentication")
var ErrInvalidMessage = errors.New("channel: invalid message")
var ErrUnconfigured = errors.New("channel: authentication is not configured")
var ErrUpstream = errors.New("channel: upstream rejected the operation")

type Kind string

const (
	Text  Kind = "text"
	Rich  Kind = "rich"
	Media Kind = "media"
)

type Attachment struct {
	Filename    string `json:"filename,omitempty"`
	ContentType string `json:"contentType,omitempty"`
	URL         string `json:"url,omitempty"`
	Data        []byte `json:"data,omitempty"`
	Caption     string `json:"caption,omitempty"`
}

type Button struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

type Outbound struct {
	Kind        Kind         `json:"kind"`
	Text        string       `json:"text,omitempty"`
	Attachments []Attachment `json:"attachments,omitempty"`
	Buttons     []Button     `json:"buttons,omitempty"`
	ThreadID    string       `json:"thread_id,omitempty"`
}

type SendResult struct {
	MessageID   string    `json:"messageId"`
	DeliveredAt time.Time `json:"deliveredAt"`
}

type Inbound struct {
	From        string       `json:"from"`
	Channel     string       `json:"channel"`
	Text        string       `json:"text,omitempty"`
	Attachments []Attachment `json:"attachments,omitempty"`
	Payload     any          `json:"payload,omitempty"`
	ThreadID    string       `json:"thread_id,omitempty"`
	ReceivedAt  time.Time    `json:"receivedAt"`
}

type Features struct {
	Text           bool `json:"text"`
	Buttons        bool `json:"buttons"`
	Attachments    bool `json:"attachments"`
	Threads        bool `json:"threads"`
	SignedWebhooks bool `json:"signedWebhooks"`
}

type Provider interface {
	Name() string
	SendMessage(context.Context, string, Outbound) (SendResult, error)
	VerifyWebhookSignature(http.Header, []byte) bool
	ParseInbound([]byte) (Inbound, error)
	ListSupportedFeatures() Features
}

// DecodeVerified authenticates the unchanged request body before decoding. Use
// this entry point for untrusted webhook requests.
func DecodeVerified(provider Provider, headers http.Header, raw []byte) (Inbound, error) {
	if provider == nil || !provider.ListSupportedFeatures().SignedWebhooks || len(raw) > MaxInboundBytes ||
		!provider.VerifyWebhookSignature(headers, raw) {
		return Inbound{}, ErrUnauthorized
	}
	return provider.ParseInbound(raw)
}
