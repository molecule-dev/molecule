// Package whatsapp implements the WhatsApp Cloud API and signed webhooks.
package whatsapp

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/channelwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	AccessToken   string `json:"-"`
	PhoneNumberID string `json:"-"`
	AppSecret     string `json:"-"`
	BaseURL       string `json:"-"`
	APIVersion    string
	Timeout       time.Duration
	Clock         func() time.Time  `json:"-"`
	Client        httpclient.Client `json:"-"`
}

type Provider struct {
	wire   vendorwire.Transport
	token  string
	phone  string
	secret []byte
	clock  func() time.Time
}

type Template struct {
	Name, Language string
	BodyParameters []string
}

var _ channel.Provider = (*Provider)(nil)

func (Config) String() string        { return "WhatsApp channel configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "WhatsApp channel provider" }
func (p *Provider) GoString() string { return p.String() }

// SecretDefinitions describes the credentials used by the WhatsApp bond.
func SecretDefinitions() []secrets.Definition {
	const help = "https://developers.facebook.com/apps"
	return []secrets.Definition{
		{Key: "CHANNEL_WHATSAPP_ACCESS_TOKEN", Description: "Meta app system user access token for WhatsApp.", HelpURL: help},
		{Key: "CHANNEL_WHATSAPP_PHONE_NUMBER_ID", Description: "WhatsApp sender phone number ID from Meta API Setup.", HelpURL: help},
		{Key: "CHANNEL_WHATSAPP_APP_SECRET", Description: "Meta app secret used to verify WhatsApp webhooks.", HelpURL: help},
	}
}

// New uses the app's environment bindings when no endpoint or client is supplied.
func New(config Config) (*Provider, error) {
	if config.BaseURL == "" && config.Client == nil {
		if config.AccessToken == "" {
			config.AccessToken = os.Getenv("CHANNEL_WHATSAPP_ACCESS_TOKEN")
		}
		if config.PhoneNumberID == "" {
			config.PhoneNumberID = os.Getenv("CHANNEL_WHATSAPP_PHONE_NUMBER_ID")
		}
		if config.AppSecret == "" {
			config.AppSecret = os.Getenv("CHANNEL_WHATSAPP_APP_SECRET")
		}
	}
	base, api, err := channelwire.GraphEndpoint(config.BaseURL, config.APIVersion)
	if err != nil {
		return nil, err
	}
	var phone string
	if config.PhoneNumberID != "" {
		id, err := channelwire.Segment(config.PhoneNumberID)
		if err != nil {
			return nil, err
		}
		phone = api + "/" + id
	}
	wire, err := vendorwire.NewWithoutRedirects(base, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	return &Provider{wire: wire, token: config.AccessToken, phone: phone, secret: []byte(config.AppSecret), clock: config.Clock}, nil
}

func (*Provider) Name() string { return "whatsapp" }

func (*Provider) ListSupportedFeatures() channel.Features {
	return channel.Features{Text: true, Buttons: true, Attachments: true, SignedWebhooks: true}
}

func (p *Provider) SendMessage(ctx context.Context, to string, message channel.Outbound) (channel.SendResult, error) {
	if message.Kind == channel.Rich && len(message.Buttons) > 0 {
		buttons := make([]map[string]any, 0, min(3, len(message.Buttons)))
		for _, button := range message.Buttons[:min(3, len(message.Buttons))] {
			buttons = append(buttons, map[string]any{"type": "reply", "reply": map[string]string{"id": button.Value, "title": button.Label}})
		}
		interactive := map[string]any{"type": "button", "action": map[string]any{"buttons": buttons}}
		if message.Text != "" {
			interactive["body"] = map[string]string{"text": message.Text}
		}
		return p.send(ctx, to, "interactive", interactive)
	}
	if message.Kind == channel.Media && len(message.Attachments) > 0 && message.Attachments[0].URL != "" {
		attachment := message.Attachments[0]
		kind := outboundMediaType(attachment)
		content := map[string]string{"link": attachment.URL}
		caption := attachment.Caption
		if caption == "" {
			caption = message.Text
		}
		if caption != "" && kind != "audio" && kind != "sticker" {
			content["caption"] = caption
		}
		if kind == "document" && attachment.Filename != "" {
			content["filename"] = attachment.Filename
		}
		return p.send(ctx, to, kind, content)
	}
	if message.Text == "" {
		return channel.SendResult{}, channel.ErrInvalidMessage
	}
	return p.send(ctx, to, "text", map[string]string{"body": message.Text})
}

func outboundMediaType(file channel.Attachment) string {
	switch {
	case file.ContentType == "image/webp":
		return "sticker"
	case strings.HasPrefix(file.ContentType, "image/"):
		return "image"
	case strings.HasPrefix(file.ContentType, "audio/"):
		return "audio"
	case strings.HasPrefix(file.ContentType, "video/"):
		return "video"
	}
	switch strings.ToLower(filepath.Ext(file.Filename)) {
	case ".png", ".jpg", ".jpeg", ".gif":
		return "image"
	case ".webp":
		return "sticker"
	case ".mp3", ".ogg", ".amr", ".aac", ".m4a":
		return "audio"
	case ".mp4", ".3gp", ".mov":
		return "video"
	default:
		return "document"
	}
}

// SendTemplate sends a Meta-approved message template with optional parameters.
func (p *Provider) SendTemplate(ctx context.Context, to string, template Template) (channel.SendResult, error) {
	if template.Name == "" || template.Language == "" {
		return channel.SendResult{}, channel.ErrInvalidMessage
	}
	body := map[string]any{"name": template.Name, "language": map[string]string{"code": template.Language}}
	if len(template.BodyParameters) > 0 {
		parameters := make([]map[string]string, 0, len(template.BodyParameters))
		for _, parameter := range template.BodyParameters {
			parameters = append(parameters, map[string]string{"type": "text", "text": parameter})
		}
		body["components"] = []map[string]any{{"type": "body", "parameters": parameters}}
	}
	return p.send(ctx, to, "template", body)
}

func (p *Provider) send(ctx context.Context, to, kind string, content any) (channel.SendResult, error) {
	if p.token == "" || p.phone == "" {
		return channel.SendResult{}, channel.ErrUnconfigured
	}
	if to == "" {
		return channel.SendResult{}, channel.ErrInvalidMessage
	}
	reply, err := channelwire.Request[struct{ Messages []struct{ ID string } }](ctx, p.wire, http.MethodPost, p.phone+"/messages",
		"Bearer "+p.token, map[string]any{"messaging_product": "whatsapp", "recipient_type": "individual", "to": to, "type": kind, kind: content})
	if err != nil {
		return channel.SendResult{}, err
	}
	if len(reply.Messages) == 0 || reply.Messages[0].ID == "" {
		return channel.SendResult{}, channel.ErrUpstream
	}
	return channel.SendResult{MessageID: reply.Messages[0].ID, DeliveredAt: p.clock().UTC()}, nil
}

func (p *Provider) Probe(ctx context.Context) error {
	if p.token == "" || p.phone == "" {
		return channel.ErrUnconfigured
	}
	reply, err := channelwire.Request[struct{ ID string }](ctx, p.wire, http.MethodGet, p.phone+"?fields=id", "Bearer "+p.token, nil)
	if err == nil && reply.ID == "" {
		return channel.ErrUpstream
	}
	return err
}

func (p *Provider) VerifyWebhookSignature(headers http.Header, raw []byte) bool {
	return channelwire.VerifyMeta(headers, raw, p.secret)
}

type reply struct{ ID, Title *string }
type media struct {
	Filename, Caption string
	MIME              string `json:"mime_type"`
}

type inbound struct {
	From, Timestamp, Type string
	Text                  struct{ Body string }
	Button                struct{ Payload, Text *string }
	Interactive           struct {
		Button reply `json:"button_reply"`
		List   reply `json:"list_reply"`
	}
	Location *struct {
		Latitude, Longitude float64
		Name, Address       string
	}
	Image, Video, Audio, Document, Sticker *media
}

func (p *Provider) ParseInbound(raw []byte) (channel.Inbound, error) {
	var envelope struct {
		Entry []struct {
			Changes []struct {
				Value *struct {
					Messages []inbound
					Metadata struct {
						DisplayPhone string `json:"display_phone_number"`
					}
				}
			}
		}
	}
	if err := channelwire.ParseObject(raw, &envelope); err != nil {
		return channel.Inbound{}, err
	}
	if len(envelope.Entry) == 0 || len(envelope.Entry[0].Changes) == 0 || envelope.Entry[0].Changes[0].Value == nil {
		return channel.Inbound{}, channel.ErrInvalidMessage
	}
	value := envelope.Entry[0].Changes[0].Value
	result := channel.Inbound{From: value.Metadata.DisplayPhone, Channel: p.Name(), Payload: json.RawMessage(bytes.Clone(raw)), ReceivedAt: p.clock().UTC()}
	if len(value.Messages) == 0 {
		return result, nil
	}
	item := value.Messages[0]
	result.From = item.From
	result.ReceivedAt = channelwire.UnixSeconds(item.Timestamp, result.ReceivedAt)
	switch item.Type {
	case "text":
		result.Text = item.Text.Body
	case "button":
		result.Text = first(item.Button.Payload, item.Button.Text)
	case "interactive":
		result.Text = first(item.Interactive.Button.ID, item.Interactive.List.ID, item.Interactive.Button.Title, item.Interactive.List.Title)
	case "location":
		if item.Location != nil {
			address := item.Location
			parts := []string{strconv.FormatFloat(address.Latitude, 'f', -1, 64) + "," + strconv.FormatFloat(address.Longitude, 'f', -1, 64)}
			if address.Name != "" {
				parts = append(parts, address.Name)
			}
			if address.Address != "" {
				parts = append(parts, address.Address)
			}
			result.Text = strings.Join(parts, " ")
		}
	default:
		files := map[string]*media{"image": item.Image, "video": item.Video, "audio": item.Audio, "document": item.Document, "sticker": item.Sticker}
		if file := files[item.Type]; file != nil {
			result.Attachments = []channel.Attachment{{Filename: file.Filename, ContentType: file.MIME, Caption: file.Caption}}
			result.Text = file.Caption
		}
	}
	return result, nil
}

func first(values ...*string) string {
	for _, value := range values {
		if value != nil {
			return *value
		}
	}
	return ""
}
