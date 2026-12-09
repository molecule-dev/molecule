// Package mailgun verifies and normalizes Mailgun Routes webhooks.
package mailgun

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"mime"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/inboundmail"
)

type Config struct {
	SigningKey   string `json:"-"`
	ReplayWindow time.Duration
	Outbound     emails.Transport `json:"-"`
}

func (Config) String() string     { return "Mailgun inbound email configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the signing key and optional replay window.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "MAILGUN_WEBHOOK_SIGNING_KEY", Description: "Dedicated HTTP webhook signing key from Mailgun API security", Required: new(false), HelpURL: "https://app.mailgun.com/settings/api_security"},
		{Key: "MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS", Description: "Maximum age in seconds for signed inbound requests", Required: new(false), Example: "300"},
	}
}

type Provider struct {
	key      string
	window   time.Duration
	now      func() time.Time
	outbound emails.Transport
}

var _ emailsinbound.Provider = (*Provider)(nil)
var _ emailsinbound.ReplyProvider = (*Provider)(nil)

func New(config Config) *Provider {
	if config.SigningKey == "" {
		config.SigningKey = os.Getenv("MAILGUN_WEBHOOK_SIGNING_KEY")
		if config.SigningKey == "" {
			config.SigningKey = os.Getenv("MAILGUN_API_KEY")
		}
	}
	if config.ReplayWindow <= 0 {
		seconds, err := strconv.ParseUint(os.Getenv("MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS"), 10, 32)
		if err != nil || seconds == 0 {
			seconds = 300
		}
		config.ReplayWindow = time.Duration(seconds) * time.Second
	}
	return &Provider{key: config.SigningKey, window: config.ReplayWindow, now: time.Now, outbound: config.Outbound}
}

func (*Provider) String() string     { return "Mailgun inbound email provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) VerifySignature(ctx context.Context, headers http.Header, body []byte) (bool, error) {
	if p.key == "" {
		return false, secrets.New(nil).NotConfigured("MAILGUN_WEBHOOK_SIGNING_KEY", "inbound email")
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	fields, err := form(headers, body)
	if err != nil {
		return false, nil
	}
	timestamp, token := fields.Get("timestamp"), fields.Get("token")
	date, ok := unixTime(timestamp)
	if !ok || token == "" {
		return false, nil
	}
	current := p.now().Truncate(time.Second)
	if date.Sub(current) > p.window || current.Sub(date) > p.window {
		return false, nil
	}
	digest, err := hex.DecodeString(fields.Get("signature"))
	if err != nil || len(digest) != sha256.Size {
		return false, nil
	}
	mac := hmac.New(sha256.New, []byte(p.key))
	mac.Write([]byte(timestamp))
	mac.Write([]byte(token))
	return hmac.Equal(digest, mac.Sum(nil)), nil
}

func (p *Provider) ParseWebhookPayload(ctx context.Context, headers http.Header, body []byte) (emailsinbound.Message, error) {
	if err := ctx.Err(); err != nil {
		return emailsinbound.Message{}, err
	}
	fields, err := form(headers, body)
	if err != nil {
		return emailsinbound.Message{}, err
	}
	receivedHeaders := messageHeaders(fields.Get("message-headers"))
	messageID := inboundmail.MessageID(first(fields, "Message-Id", "message-id"))
	from, subject := first(fields, "From", "from", "sender"), first(fields, "Subject", "subject")
	id := messageID
	if id == "" {
		var date string
		if values := receivedHeaders["date"]; len(values) > 0 {
			date = values[0]
		}
		stable := sha256.Sum256([]byte(from + "\x00" + date + "\x00" + subject))
		id = "mailgun-" + hex.EncodeToString(stable[:16])
	}
	receivedAt, ok := unixTime(fields.Get("timestamp"))
	if !ok {
		receivedAt = p.now().UTC()
	}
	message := emailsinbound.Message{ID: id, From: from, To: mailboxList(first(fields, "To", "to", "recipient")),
		CC: mailboxList(first(fields, "Cc", "cc")), Subject: subject, MessageID: messageID, ReceivedAt: receivedAt, Headers: receivedHeaders,
		InReplyTo:  inboundmail.MessageID(first(fields, "In-Reply-To", "in-reply-to")),
		References: inboundmail.References(first(fields, "References", "references")), Attachments: attachments(fields)}
	if fields.Has("body-plain") {
		text := fields.Get("body-plain")
		message.TextBody = &text
	}
	if fields.Has("body-html") {
		html := fields.Get("body-html")
		message.HTMLBody = &html
	}
	return message, nil
}

func (p *Provider) SupportsReply() bool { return p.outbound != nil }

func (p *Provider) ReplyTo(ctx context.Context, message emailsinbound.Message, reply emailsinbound.Reply) (emailsinbound.ReplyResult, error) {
	return inboundmail.DispatchReply(ctx, p.outbound, message, reply)
}

func form(headers http.Header, body []byte) (url.Values, error) {
	if len(body) > inboundmail.MaxRequestBytes {
		return nil, emailsinbound.ErrPayload
	}
	if mediaType, _, _ := mime.ParseMediaType(headers.Get("Content-Type")); mediaType == "application/json" {
		var entries map[string]json.RawMessage
		if json.Unmarshal(body, &entries) != nil || entries == nil {
			return nil, emailsinbound.ErrPayload
		}
		fields := make(url.Values, len(entries))
		for key, raw := range entries {
			if string(raw) == "null" {
				continue
			}
			value := string(raw)
			if raw[0] == '"' {
				if json.Unmarshal(raw, &value) != nil {
					return nil, emailsinbound.ErrPayload
				}
			}
			fields.Set(key, value)
		}
		return fields, nil
	}
	fields, err := url.ParseQuery(string(body))
	if err != nil {
		return nil, emailsinbound.ErrPayload
	}
	return fields, nil
}

func unixTime(value string) (time.Time, bool) {
	seconds, err := strconv.ParseInt(value, 10, 64)
	if err != nil || seconds < -62135596800 || seconds >= 253402300800 {
		return time.Time{}, false
	}
	return time.Unix(seconds, 0).UTC(), true
}

func first(values url.Values, names ...string) string {
	for _, name := range names {
		if values.Has(name) {
			return values.Get(name)
		}
	}
	return ""
}

func mailboxList(value string) []string {
	result := []string{}
	var depth, start int
	var quoted, escaped bool
	for i, character := range value {
		if escaped {
			escaped = false
			continue
		}
		if character == '\\' && quoted {
			escaped = true
			continue
		}
		if character == '"' {
			quoted = !quoted
		}
		if quoted {
			continue
		}
		switch character {
		case '<':
			depth++
		case '>':
			depth = max(0, depth-1)
		case ',':
			if depth == 0 {
				if mailbox := strings.TrimSpace(value[start:i]); mailbox != "" {
					result = append(result, mailbox)
				}
				start = i + 1
			}
		}
	}
	if mailbox := strings.TrimSpace(value[start:]); mailbox != "" {
		result = append(result, mailbox)
	}
	return result
}

func messageHeaders(raw string) map[string]emailsinbound.HeaderValues {
	headers := make(map[string]emailsinbound.HeaderValues)
	var tuples []json.RawMessage
	if json.Unmarshal([]byte(raw), &tuples) != nil {
		return headers
	}
	for _, tuple := range tuples {
		var pair []json.RawMessage
		if json.Unmarshal(tuple, &pair) != nil || len(pair) < 2 {
			continue
		}
		var name, value *string
		if json.Unmarshal(pair[0], &name) == nil && json.Unmarshal(pair[1], &value) == nil && name != nil && value != nil {
			key := strings.ToLower(*name)
			headers[key] = append(headers[key], *value)
		}
	}
	return headers
}

func attachments(values url.Values) []emailsinbound.Attachment {
	count, err := strconv.Atoi(values.Get("attachment-count"))
	if err != nil || count <= 0 {
		return nil
	}
	var indices []int
	for key := range values {
		if suffix, ok := strings.CutPrefix(key, "attachment-"); ok {
			index, err := strconv.Atoi(suffix)
			if err == nil && index > 0 && index <= count && strconv.Itoa(index) == suffix {
				indices = append(indices, index)
			}
		}
	}
	sort.Ints(indices)
	var result []emailsinbound.Attachment
	for _, index := range indices {
		key := "attachment-" + strconv.Itoa(index)
		var entry map[string]json.RawMessage
		if json.Unmarshal([]byte(values.Get(key)), &entry) != nil || entry == nil {
			continue
		}
		attachment := emailsinbound.Attachment{Name: key, ContentType: "application/octet-stream"}
		_ = json.Unmarshal(entry["name"], &attachment.Name)
		_ = json.Unmarshal(entry["content-type"], &attachment.ContentType)
		_ = json.Unmarshal(entry["size"], &attachment.SizeBytes)
		_ = json.Unmarshal(entry["content"], &attachment.ContentBase64)
		_ = json.Unmarshal(entry["content-id"], &attachment.ContentID)
		result = append(result, attachment)
	}
	return result
}
