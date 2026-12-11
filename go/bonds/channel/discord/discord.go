// Package discord implements REST messages and signed Discord interactions.
package discord

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/channelwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	BotToken                    string `json:"-"`
	PublicKey, BaseURL          string
	Timeout, SignatureTolerance time.Duration
	Clock                       func() time.Time  `json:"-"`
	Client                      httpclient.Client `json:"-"`
}

type Provider struct {
	wire      vendorwire.Transport
	token     string
	keyless   bool
	key       ed25519.PublicKey
	tolerance time.Duration
	clock     func() time.Time
}

var _ channel.Provider = (*Provider)(nil)

func (Config) String() string        { return "Discord channel configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Discord channel provider" }
func (p *Provider) GoString() string { return p.String() }

func New(config Config) (*Provider, error) {
	if config.BotToken == "" && config.Client == nil {
		config.BotToken = os.Getenv("CHANNEL_DISCORD_BOT_TOKEN")
	}
	if config.PublicKey == "" {
		config.PublicKey = os.Getenv("CHANNEL_DISCORD_PUBLIC_KEY")
	}
	if strings.ContainsAny(config.BotToken, "\r\n\x00") {
		return nil, errors.New("discord channel: invalid bot token")
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://discord.com/api/v10"
	}
	if config.SignatureTolerance < 0 {
		return nil, errors.New("discord channel: invalid signature tolerance")
	}
	if config.SignatureTolerance == 0 {
		config.SignatureTolerance = 5 * time.Minute
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	key, err := hex.DecodeString(config.PublicKey)
	if err != nil || config.PublicKey != "" && len(key) != ed25519.PublicKeySize {
		return nil, errors.New("discord channel: invalid public verification key")
	}
	wire, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, token: config.BotToken, keyless: config.Client != nil, key: key, tolerance: config.SignatureTolerance, clock: config.Clock}, nil
}

func (*Provider) Name() string { return "discord" }

func (*Provider) ListSupportedFeatures() channel.Features {
	return channel.Features{Text: true, Buttons: true, Attachments: true, Threads: true, SignedWebhooks: true}
}

func (p *Provider) SendMessage(ctx context.Context, to string, message channel.Outbound) (channel.SendResult, error) {
	authorization := ""
	if p.token != "" {
		authorization = "Bot " + p.token
	}
	if authorization == "" && !p.keyless {
		return channel.SendResult{}, channel.ErrUnconfigured
	}
	recipient, err := channelwire.Segment(to)
	if err != nil || len(message.Buttons) > 25 {
		return channel.SendResult{}, channel.ErrInvalidMessage
	}
	body := map[string]any{"allowed_mentions": map[string][]string{"parse": {}}}
	if message.Text != "" {
		body["content"] = message.Text
	}
	if len(message.Buttons) > 0 {
		rows := make([]map[string]any, 0, (len(message.Buttons)+4)/5)
		for start := 0; start < len(message.Buttons); start += 5 {
			end := min(len(message.Buttons), start+5)
			components := make([]map[string]any, 0, end-start)
			for _, button := range message.Buttons[start:end] {
				components = append(components, map[string]any{"type": 2, "style": 1, "label": button.Label, "custom_id": button.Value})
			}
			rows = append(rows, map[string]any{"type": 1, "components": components})
		}
		body["components"] = rows
	}
	var embeds []map[string]any
	for _, attachment := range message.Attachments {
		if attachment.URL == "" {
			continue
		}
		embed := map[string]any{"url": attachment.URL}
		if attachment.Caption != "" {
			embed["description"] = attachment.Caption
		}
		if strings.HasPrefix(attachment.ContentType, "image/") {
			embed["image"] = map[string]string{"url": attachment.URL}
		}
		embeds = append(embeds, embed)
	}
	if len(embeds) != 0 {
		body["embeds"] = embeds
	}
	if message.ThreadID != "" {
		body["thread_id"] = message.ThreadID
	}
	reply, err := channelwire.Request[struct{ ID, Timestamp string }](ctx, p.wire, http.MethodPost, "/channels/"+recipient+"/messages", authorization, body)
	if err != nil {
		return channel.SendResult{}, err
	}
	if reply.ID == "" {
		return channel.SendResult{}, channel.ErrUpstream
	}
	stamp, err := time.Parse(time.RFC3339Nano, reply.Timestamp)
	if err != nil {
		stamp = p.clock()
	}
	return channel.SendResult{MessageID: reply.ID, DeliveredAt: stamp.UTC()}, nil
}

func (p *Provider) Probe(ctx context.Context) error {
	if p.token == "" {
		return channel.ErrUnconfigured
	}
	reply, err := channelwire.Request[struct{ ID string }](ctx, p.wire, http.MethodGet, "/users/@me", "Bot "+p.token, nil)
	if err == nil && reply.ID == "" {
		return channel.ErrUpstream
	}
	return err
}

func (p *Provider) VerifyWebhookSignature(headers http.Header, raw []byte) bool {
	stamp := channelwire.Header(headers, "X-Signature-Timestamp")
	signature, err := hex.DecodeString(channelwire.Header(headers, "X-Signature-Ed25519"))
	return err == nil && len(p.key) == ed25519.PublicKeySize && len(signature) == ed25519.SignatureSize &&
		len(raw) <= channel.MaxInboundBytes && channelwire.Fresh(p.clock, stamp, p.tolerance) &&
		ed25519.Verify(p.key, append([]byte(stamp), raw...), signature)
}

type identity struct{ ID string }

func (p *Provider) ParseInbound(raw []byte) (channel.Inbound, error) {
	var body struct {
		Type      int
		Content   string
		ChannelID string `json:"channel_id"`
		Channel   identity
		Member    struct{ User identity }
		User      identity
		Author    identity
		Data      struct {
			Name     string
			CustomID string `json:"custom_id"`
		}
		Message struct {
			Attachments []struct {
				Filename    string
				ContentType string `json:"content_type"`
				URL         string
			}
		}
	}
	if err := channelwire.ParseObject(raw, &body); err != nil {
		return channel.Inbound{}, err
	}
	result := channel.Inbound{Channel: p.Name(), From: body.Member.User.ID, ThreadID: body.Channel.ID,
		Payload: json.RawMessage(bytes.Clone(raw)), ReceivedAt: p.clock().UTC()}
	if result.From == "" {
		result.From = body.User.ID
	}
	if result.From == "" {
		result.From = body.Author.ID
	}
	if result.ThreadID == "" {
		result.ThreadID = body.ChannelID
	}
	switch body.Type {
	case 2:
		if body.Data.Name != "" {
			result.Text = "/" + body.Data.Name
		}
	case 3:
		result.Text = body.Data.CustomID
	default:
		result.Text = body.Content
	}
	for _, attachment := range body.Message.Attachments {
		result.Attachments = append(result.Attachments, channel.Attachment{Filename: attachment.Filename, ContentType: attachment.ContentType, URL: attachment.URL})
	}
	return result, nil
}
