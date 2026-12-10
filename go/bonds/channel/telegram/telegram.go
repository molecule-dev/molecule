// Package telegram implements the Telegram Bot API and secret-token webhooks.
package telegram

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/channelwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	BotToken, WebhookSecret string `json:"-"`
	BaseURL                 string
	ParseMode               string
	Timeout                 time.Duration
	Clock                   func() time.Time  `json:"-"`
	Client                  httpclient.Client `json:"-"`
}

type Provider struct {
	wire      vendorwire.Transport
	path      string
	secret    string
	parseMode string
	clock     func() time.Time
}

var _ channel.Provider = (*Provider)(nil)

func (Config) String() string        { return "Telegram channel configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Telegram channel provider" }
func (p *Provider) GoString() string { return p.String() }

func New(config Config) (*Provider, error) {
	if config.BotToken == "" {
		config.BotToken = os.Getenv("CHANNEL_TELEGRAM_BOT_TOKEN")
	}
	if config.WebhookSecret == "" {
		config.WebhookSecret = os.Getenv("CHANNEL_TELEGRAM_WEBHOOK_SECRET")
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://api.telegram.org"
	}
	if config.ParseMode == "" {
		config.ParseMode = "HTML"
	}
	if config.ParseMode != "HTML" && config.ParseMode != "MarkdownV2" {
		return nil, errors.New("telegram channel: unsupported parse mode")
	}
	var path string
	if config.BotToken != "" {
		token, err := channelwire.Segment(config.BotToken)
		if err != nil {
			return nil, errors.New("telegram channel: invalid bot authentication")
		}
		path = "/bot" + token + "/"
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	wire, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, path: path, secret: config.WebhookSecret, parseMode: config.ParseMode, clock: config.Clock}, nil
}

func (*Provider) Name() string { return "telegram" }

func (*Provider) ListSupportedFeatures() channel.Features {
	return channel.Features{Text: true, Buttons: true, Attachments: true, Threads: true}
}

func (p *Provider) SendMessage(ctx context.Context, to string, message channel.Outbound) (channel.SendResult, error) {
	if p.path == "" {
		return channel.SendResult{}, channel.ErrUnconfigured
	}
	if to == "" {
		return channel.SendResult{}, channel.ErrInvalidMessage
	}
	method := "sendMessage"
	body := map[string]any{"chat_id": to}
	if message.ThreadID != "" {
		if id, err := strconv.ParseInt(strings.TrimSpace(message.ThreadID), 10, 64); err == nil {
			body["message_thread_id"] = id
		} else {
			body["message_thread_id"] = message.ThreadID
		}
	}
	if message.Text != "" {
		body["parse_mode"] = p.parseMode
	}
	if message.Kind == channel.Media && len(message.Attachments) != 0 {
		first := message.Attachments[0]
		if first.URL == "" {
			return channel.SendResult{}, channel.ErrInvalidMessage
		}
		field := "document"
		method = "sendDocument"
		if isImage(first) {
			field, method = "photo", "sendPhoto"
		}
		body[field] = first.URL
		caption := message.Text
		if caption == "" {
			caption = first.Caption
		}
		if caption != "" {
			body["caption"] = caption
		}
	} else if message.Text != "" {
		body["text"] = message.Text
	} else {
		return channel.SendResult{}, channel.ErrInvalidMessage
	}
	if len(message.Buttons) != 0 {
		row := make([]map[string]string, 0, len(message.Buttons))
		for _, button := range message.Buttons {
			row = append(row, map[string]string{"text": button.Label, "callback_data": button.Value})
		}
		body["reply_markup"] = map[string]any{"inline_keyboard": [][]map[string]string{row}}
	}
	reply, err := channelwire.Request[struct {
		OK     bool
		Result *messageData
	}](ctx, p.wire, http.MethodPost, p.path+method, "", body)
	if err != nil {
		return channel.SendResult{}, err
	}
	if !reply.OK || reply.Result == nil || reply.Result.ID == 0 {
		return channel.SendResult{}, channel.ErrUpstream
	}
	timestamp := p.clock()
	if reply.Result.Date != 0 {
		timestamp = time.Unix(reply.Result.Date, 0)
	}
	return channel.SendResult{MessageID: strconv.FormatInt(reply.Result.ID, 10), DeliveredAt: timestamp.UTC()}, nil
}

func (p *Provider) Probe(ctx context.Context) error {
	if p.path == "" {
		return channel.ErrUnconfigured
	}
	reply, err := channelwire.Request[struct {
		OK     bool
		Result *actor
	}](ctx, p.wire, http.MethodGet, p.path+"getMe", "", nil)
	if err == nil && (!reply.OK || reply.Result == nil || reply.Result.ID == nil || *reply.Result.ID == 0) {
		return channel.ErrUpstream
	}
	return err
}

func (p *Provider) VerifyWebhookSignature(headers http.Header, _ []byte) bool {
	token := channelwire.Header(headers, "X-Telegram-Bot-Api-Secret-Token")
	if token == "" || p.secret == "" {
		return false
	}
	configured, supplied := sha256.Sum256([]byte(p.secret)), sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(configured[:], supplied[:]) == 1
}

// DecodeAuthenticated uses Telegram's shared secret header. It is separate
// from channel.DecodeVerified because Telegram does not sign the body.
func (p *Provider) DecodeAuthenticated(headers http.Header, raw []byte) (channel.Inbound, error) {
	if len(raw) > channel.MaxInboundBytes || !p.VerifyWebhookSignature(headers, raw) {
		return channel.Inbound{}, channel.ErrUnauthorized
	}
	return p.ParseInbound(raw)
}

type actor struct{ ID *int64 }

type fileData struct {
	ID        string `json:"file_id"`
	UniqueID  string `json:"file_unique_id"`
	Filename  string `json:"file_name"`
	MediaType string `json:"mime_type"`
}

type messageData struct {
	ID       int64 `json:"message_id"`
	From     *actor
	Chat     *actor
	Date     int64
	Text     *string
	Caption  string
	Photos   []fileData `json:"photo"`
	Document *fileData
	ThreadID *int64 `json:"message_thread_id"`
}

func (p *Provider) ParseInbound(raw []byte) (channel.Inbound, error) {
	var update struct {
		Message           *messageData
		EditedMessage     *messageData `json:"edited_message"`
		ChannelPost       *messageData `json:"channel_post"`
		EditedChannelPost *messageData `json:"edited_channel_post"`
		Callback          *struct {
			From    *actor
			Message *messageData
			Data    string
		} `json:"callback_query"`
		Inline *struct {
			From  *actor
			Query *string
		} `json:"inline_query"`
	}
	if err := channelwire.ParseObject(raw, &update); err != nil {
		return channel.Inbound{}, err
	}
	result := channel.Inbound{Channel: p.Name(), Payload: json.RawMessage(bytes.Clone(raw)), ReceivedAt: p.clock().UTC()}
	for _, message := range []*messageData{update.Message, update.EditedMessage, update.ChannelPost, update.EditedChannelPost} {
		if message == nil {
			continue
		}
		sender := message.From
		if sender == nil {
			sender = message.Chat
		}
		result.Text = message.Caption
		if message.Text != nil {
			result.Text = *message.Text
		}
		if message.Date != 0 {
			result.ReceivedAt = time.Unix(message.Date, 0).UTC()
		}
		if message.ThreadID != nil {
			result.ThreadID = strconv.FormatInt(*message.ThreadID, 10)
		}
		result.Attachments = attachments(message)
		return identified(result, sender)
	}
	if item := update.Callback; item != nil {
		result.Text = item.Data
		if item.Message != nil && item.Message.ThreadID != nil {
			result.ThreadID = strconv.FormatInt(*item.Message.ThreadID, 10)
		}
		return identified(result, item.From)
	}
	if item := update.Inline; item != nil && item.Query != nil {
		result.Text = *item.Query
		return identified(result, item.From)
	}
	return channel.Inbound{}, channel.ErrInvalidMessage
}

func identified(result channel.Inbound, sender *actor) (channel.Inbound, error) {
	const maxSafeInteger = 1<<53 - 1
	if sender == nil || sender.ID == nil || *sender.ID > maxSafeInteger || *sender.ID < -maxSafeInteger {
		return channel.Inbound{}, channel.ErrInvalidMessage
	}
	result.From = strconv.FormatInt(*sender.ID, 10)
	return result, nil
}

func attachments(message *messageData) []channel.Attachment {
	var results []channel.Attachment
	if len(message.Photos) != 0 {
		largest := message.Photos[len(message.Photos)-1]
		if largest.ID != "" {
			name := largest.UniqueID
			if name == "" {
				name = largest.ID
			}
			results = append(results, channel.Attachment{Filename: name, ContentType: "image/jpeg", Caption: message.Caption})
		}
	}
	if file := message.Document; file != nil {
		results = append(results, channel.Attachment{Filename: file.Filename, ContentType: file.MediaType, Caption: message.Caption})
	}
	return results
}

func isImage(file channel.Attachment) bool {
	if strings.HasPrefix(file.ContentType, "image/") {
		return true
	}
	switch strings.ToLower(filepath.Ext(file.Filename)) {
	case ".jpg", ".jpeg", ".png", ".gif", ".webp":
		return true
	default:
		return false
	}
}
