// Package messenger implements Messenger Graph API sends and signed events.
package messenger

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"time"

	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/channelwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	PageAccessToken           string `json:"-"`
	AppSecret                 string `json:"-"`
	BaseURL                   string `json:"-"`
	APIVersion                string
	MessagingType, MessageTag string
	Timeout                   time.Duration
	Clock                     func() time.Time  `json:"-"`
	Client                    httpclient.Client `json:"-"`
}

type Provider struct {
	wire                  vendorwire.Transport
	token, api, kind, tag string
	secret                []byte
	clock                 func() time.Time
}

var _ channel.Provider = (*Provider)(nil)

func (Config) String() string        { return "Messenger channel configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Messenger channel provider" }
func (p *Provider) GoString() string { return p.String() }

// SecretDefinitions describes the credentials used by the Messenger bond.
func SecretDefinitions() []secrets.Definition {
	const help = "https://developers.facebook.com/apps"
	return []secrets.Definition{
		{Key: "CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN", Description: "Meta app Page access token for Messenger.", HelpURL: help},
		{Key: "CHANNEL_MESSENGER_APP_SECRET", Description: "Meta app secret used to verify Messenger webhooks.", HelpURL: help},
	}
}

// New uses the app's environment bindings when no endpoint or client is supplied.
func New(config Config) (*Provider, error) {
	if config.BaseURL == "" && config.Client == nil {
		if config.PageAccessToken == "" {
			config.PageAccessToken = os.Getenv("CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN")
		}
		if config.AppSecret == "" {
			config.AppSecret = os.Getenv("CHANNEL_MESSENGER_APP_SECRET")
		}
	}
	base, api, err := channelwire.GraphEndpoint(config.BaseURL, config.APIVersion)
	if err != nil {
		return nil, err
	}
	if config.MessagingType == "" {
		config.MessagingType = "RESPONSE"
	}
	switch config.MessagingType {
	case "RESPONSE", "UPDATE":
	case "MESSAGE_TAG":
		if config.MessageTag == "" {
			return nil, errors.New("messenger channel: message tag is required")
		}
	default:
		return nil, errors.New("messenger channel: unsupported messaging type")
	}
	wire, err := vendorwire.NewWithoutRedirects(base, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	return &Provider{wire: wire, token: config.PageAccessToken, api: api, kind: config.MessagingType, tag: config.MessageTag,
		secret: []byte(config.AppSecret), clock: config.Clock}, nil
}

func (*Provider) Name() string { return "messenger" }

func (*Provider) ListSupportedFeatures() channel.Features {
	return channel.Features{Text: true, Buttons: true, Attachments: true, SignedWebhooks: true}
}

func (p *Provider) SendMessage(ctx context.Context, to string, message channel.Outbound) (channel.SendResult, error) {
	if p.token == "" {
		return channel.SendResult{}, channel.ErrUnconfigured
	}
	if to == "" || len(message.Buttons) > 13 {
		return channel.SendResult{}, channel.ErrInvalidMessage
	}
	part, err := messagePart(message)
	if err != nil {
		return channel.SendResult{}, err
	}
	body := map[string]any{"recipient": map[string]string{"id": to}, "messaging_type": p.kind, "message": part}
	if p.kind == "MESSAGE_TAG" {
		body["tag"] = p.tag
	}
	reply, err := channelwire.Request[struct {
		ID string `json:"message_id"`
	}](ctx, p.wire, http.MethodPost, p.api+"/me/messages", "Bearer "+p.token, body)
	if err != nil {
		return channel.SendResult{}, err
	}
	if reply.ID == "" {
		return channel.SendResult{}, channel.ErrUpstream
	}
	return channel.SendResult{MessageID: reply.ID, DeliveredAt: p.clock().UTC()}, nil
}

func (p *Provider) Probe(ctx context.Context) error {
	if p.token == "" {
		return channel.ErrUnconfigured
	}
	reply, err := channelwire.Request[struct{ ID string }](ctx, p.wire, http.MethodGet, p.api+"/me?fields=id", "Bearer "+p.token, nil)
	if err == nil && reply.ID == "" {
		return channel.ErrUpstream
	}
	return err
}

func messagePart(message channel.Outbound) (map[string]any, error) {
	if message.Kind == channel.Media && len(message.Attachments) > 0 {
		file := message.Attachments[0]
		if file.URL == "" {
			return nil, channel.ErrInvalidMessage
		}
		return map[string]any{"attachment": map[string]any{
			"type": channelwire.MediaType(file, "file"), "payload": map[string]any{"url": file.URL, "is_reusable": false},
		}}, nil
	}
	if message.Text == "" {
		return nil, channel.ErrInvalidMessage
	}
	if message.Kind != channel.Rich || len(message.Buttons) == 0 {
		return map[string]any{"text": message.Text}, nil
	}
	if len(message.Buttons) <= 3 {
		buttons := make([]map[string]string, 0, len(message.Buttons))
		for _, button := range message.Buttons {
			buttons = append(buttons, map[string]string{"type": "postback", "title": button.Label, "payload": button.Value})
		}
		return map[string]any{"attachment": map[string]any{
			"type": "template", "payload": map[string]any{"template_type": "button", "text": message.Text, "buttons": buttons},
		}}, nil
	}
	quick := make([]map[string]string, 0, len(message.Buttons))
	for _, button := range message.Buttons {
		quick = append(quick, map[string]string{"content_type": "text", "title": button.Label, "payload": button.Value})
	}
	return map[string]any{"text": message.Text, "quick_replies": quick}, nil
}

func (p *Provider) VerifyWebhookSignature(headers http.Header, raw []byte) bool {
	return channelwire.VerifyMeta(headers, raw, p.secret)
}

func (p *Provider) ParseInbound(raw []byte) (channel.Inbound, error) {
	var envelope struct {
		Entry []struct{ Messaging []messaging }
	}
	if err := channelwire.ParseObject(raw, &envelope); err != nil {
		return channel.Inbound{}, err
	}
	if len(envelope.Entry) == 0 || len(envelope.Entry[0].Messaging) == 0 {
		return channel.Inbound{}, channel.ErrInvalidMessage
	}
	item := envelope.Entry[0].Messaging[0]
	result := channel.Inbound{From: item.Sender.ID, Channel: p.Name(), Payload: json.RawMessage(bytes.Clone(raw)), ReceivedAt: p.clock().UTC()}
	if item.Timestamp != 0 {
		result.ReceivedAt = time.UnixMilli(item.Timestamp).UTC()
	}
	switch {
	case item.Message != nil:
		result.Text = item.Message.Text
		if item.Message.QuickReply != nil && item.Message.QuickReply.Payload != nil {
			result.Text = *item.Message.QuickReply.Payload
		}
		for _, file := range item.Message.Attachments {
			result.Attachments = append(result.Attachments, channel.Attachment{URL: file.Payload.URL, ContentType: contentType(file.Type)})
		}
	case item.Postback != nil:
		result.Text = item.Postback.Title
		if item.Postback.Payload != nil {
			result.Text = *item.Postback.Payload
		}
	case item.Delivery != nil, item.Read != nil:
	default:
		return channel.Inbound{}, channel.ErrInvalidMessage
	}
	return result, nil
}

type messaging struct {
	Sender    struct{ ID string }
	Timestamp int64
	Message   *struct {
		Text        string
		QuickReply  *struct{ Payload *string } `json:"quick_reply"`
		Attachments []struct {
			Type    string
			Payload struct{ URL string }
		}
	}
	Postback *struct {
		Payload *string
		Title   string
	}
	Delivery *json.RawMessage
	Read     *json.RawMessage
}

func contentType(kind string) string {
	switch kind {
	case "image", "video", "audio":
		return kind + "/*"
	case "file":
		return "application/octet-stream"
	default:
		return ""
	}
}
