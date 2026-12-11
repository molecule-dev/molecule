// Package slack implements Slack messaging and signed inbound events.
package slack

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/internal/channelwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	BotToken, SigningSecret, BaseURL string
	Timeout, SignatureTolerance      time.Duration
	Clock                            func() time.Time
	Client                           httpclient.Client
}

type Provider struct {
	wire      vendorwire.Transport
	token     string
	secret    []byte
	clock     func() time.Time
	tolerance time.Duration
}

var _ channel.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.BaseURL == "" {
		config.BaseURL = "https://slack.com/api"
		if config.BotToken == "" && config.Client == nil {
			config.BotToken = os.Getenv("SLACK_BOT_TOKEN")
		}
	}
	if config.SigningSecret == "" {
		config.SigningSecret = os.Getenv("SLACK_SIGNING_SECRET")
	}
	if config.SignatureTolerance < 0 {
		return nil, errors.New("slack channel: invalid signature tolerance")
	}
	if config.SignatureTolerance == 0 {
		config.SignatureTolerance = 5 * time.Minute
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	wire, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, token: config.BotToken, secret: []byte(config.SigningSecret), clock: config.Clock,
		tolerance: config.SignatureTolerance}, nil
}

func (*Provider) Name() string { return "slack" }

func (*Provider) ListSupportedFeatures() channel.Features {
	return channel.Features{Text: true, Buttons: true, Attachments: true, Threads: true, SignedWebhooks: true}
}

func (p *Provider) SendMessage(ctx context.Context, to string, message channel.Outbound) (channel.SendResult, error) {
	if p.token == "" {
		return channel.SendResult{}, channel.ErrUnconfigured
	}
	if to == "" || len(message.Buttons) > 25 {
		return channel.SendResult{}, channel.ErrInvalidMessage
	}
	args := map[string]any{"channel": to}
	if message.Text != "" || message.Kind == channel.Text {
		args["text"] = message.Text
	}
	if message.ThreadID != "" {
		args["thread_ts"] = message.ThreadID
	}
	if message.Kind == channel.Rich && len(message.Buttons) > 0 {
		var blocks []map[string]any
		if message.Text != "" {
			blocks = append(blocks, map[string]any{"type": "section", "text": text("mrkdwn", message.Text)})
		}
		elements := make([]map[string]any, 0, len(message.Buttons))
		for i, button := range message.Buttons {
			elements = append(elements, map[string]any{"type": "button", "text": text("plain_text", button.Label),
				"value": button.Value, "action_id": fmt.Sprintf("mol_action_%d", i),
			})
		}
		args["blocks"] = append(blocks, map[string]any{"type": "actions", "elements": elements})
	}
	if len(message.Attachments) > 0 {
		attachments := make([]map[string]string, 0, len(message.Attachments))
		for _, attachment := range message.Attachments {
			legacy := make(map[string]string)
			if attachment.Filename != "" {
				legacy["title"] = attachment.Filename
			}
			if attachment.Caption != "" {
				legacy["text"], legacy["fallback"] = attachment.Caption, attachment.Caption
			}
			if attachment.URL != "" {
				field := "title_link"
				if strings.HasPrefix(attachment.ContentType, "image/") {
					field = "image_url"
				}
				legacy[field] = attachment.URL
			}
			attachments = append(attachments, legacy)
		}
		args["attachments"] = attachments
	}
	reply, err := channelwire.Request[struct {
		OK bool
		TS string
	}](ctx, p.wire, http.MethodPost, "/chat.postMessage", "Bearer "+p.token, args)
	if err != nil {
		return channel.SendResult{}, err
	}
	if !reply.OK || reply.TS == "" {
		return channel.SendResult{}, channel.ErrUpstream
	}
	return channel.SendResult{MessageID: reply.TS, DeliveredAt: channelwire.UnixSeconds(reply.TS, p.clock())}, nil
}

func (p *Provider) Probe(ctx context.Context) error {
	if p.token == "" {
		return channel.ErrUnconfigured
	}
	reply, err := channelwire.Request[struct{ OK bool }](ctx, p.wire, http.MethodPost, "/auth.test", "Bearer "+p.token, struct{}{})
	if err == nil && !reply.OK {
		return channel.ErrUpstream
	}
	return err
}

func text(kind, value string) map[string]string {
	return map[string]string{"type": kind, "text": value}
}

func (p *Provider) VerifyWebhookSignature(headers http.Header, body []byte) bool {
	signature := channelwire.Header(headers, "X-Slack-Signature")
	stamp := channelwire.Header(headers, "X-Slack-Request-Timestamp")
	if len(p.secret) == 0 || !strings.HasPrefix(signature, "v0=") || strings.ToLower(signature) != signature ||
		len(body) > channel.MaxInboundBytes || len(stamp) > 20 ||
		strings.ContainsFunc(stamp, func(r rune) bool { return r < '0' || r > '9' }) ||
		!channelwire.Fresh(func() time.Time { return p.clock().Truncate(time.Second) }, stamp, p.tolerance) {
		return false
	}
	basestring := append([]byte("v0:"+stamp+":"), body...)
	return webhook.Verify(basestring, p.secret, strings.TrimPrefix(signature, "v0="))
}

func (p *Provider) ParseInbound(raw []byte) (channel.Inbound, error) {
	if len(raw) == 0 || len(raw) > channel.MaxInboundBytes {
		return channel.Inbound{}, channel.ErrInvalidMessage
	}
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) {
		form, err := url.ParseQuery(string(raw))
		if err != nil || !form.Has("command") && !form.Has("user_id") && !form.Has("text") {
			return channel.Inbound{}, channel.ErrInvalidMessage
		}
		fields := make(map[string]any, len(form))
		for key, values := range form {
			fields[key] = values[len(values)-1]
		}
		return p.slash(fields, string(raw)), nil
	}
	var body map[string]any
	if err := channelwire.ParseObject(raw, &body); err != nil {
		return channel.Inbound{}, err
	}
	payload := json.RawMessage(bytes.Clone(raw))
	if _, command := body["command"].(string); command {
		if _, user := body["user_id"].(string); user {
			return p.slash(body, payload), nil
		}
	}
	event, ok := body["event"].(map[string]any)
	if body["type"] != "event_callback" || !ok {
		return channel.Inbound{}, channel.ErrInvalidMessage
	}
	return channel.Inbound{From: stringField(event, "user", "unknown"), Channel: p.Name(),
		Text: stringField(event, "text", ""), ThreadID: stringField(event, "thread_ts", ""), Payload: payload,
		ReceivedAt: channelwire.UnixSeconds(stringField(event, "ts", ""), p.clock())}, nil
}

func stringField(fields map[string]any, field, fallback string) string {
	if value, ok := fields[field].(string); ok {
		return value
	}
	return fallback
}

func (p *Provider) slash(fields map[string]any, payload any) channel.Inbound {
	command := stringField(fields, "command", "/unknown")
	value := stringField(fields, "text", "")
	return channel.Inbound{From: stringField(fields, "user_id", "unknown"), Channel: p.Name(),
		Text: strings.TrimSpace(command + " " + value), Payload: payload, ReceivedAt: p.clock().UTC()}
}
