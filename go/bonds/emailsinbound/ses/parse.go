package ses

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"

	email "github.com/emersion/go-message"
	_ "github.com/emersion/go-message/charset" // Decode legacy mail character sets.
	"github.com/emersion/go-message/mail"

	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/internal/inboundmail"
)

type mailMetadata struct {
	Timestamp     string
	MessageID     string `json:"messageId"`
	Source        string
	Destination   []string
	Headers       []struct{ Name, Value string }
	CommonHeaders struct {
		From, To, CC                              []string
		Subject, MessageID, InReplyTo, References *string
	}
}

func (p *Provider) ParseWebhookPayload(ctx context.Context, _ http.Header, body []byte) (emailsinbound.Message, error) {
	if err := ctx.Err(); err != nil {
		return emailsinbound.Message{}, err
	}
	sns, err := parseNotification(body)
	if err != nil {
		return emailsinbound.Message{}, err
	}
	if sns.Type == "SubscriptionConfirmation" || sns.Type == "UnsubscribeConfirmation" {
		date, err := time.Parse(time.RFC3339Nano, sns.Timestamp)
		if err != nil {
			return emailsinbound.Message{}, emailsinbound.ErrPayload
		}
		headers := make(map[string]emailsinbound.HeaderValues)
		if sns.SubscribeURL != nil {
			headers["x-sns-subscribe-url"] = []string{*sns.SubscribeURL}
		}
		return emailsinbound.Message{ID: sns.MessageID, To: []string{}, Subject: "__sns:" + sns.Type, ReceivedAt: date.UTC(), Headers: headers}, nil
	}
	if sns.Type != "Notification" {
		return emailsinbound.Message{}, emailsinbound.ErrPayload
	}
	var payload struct {
		Mail    *mailMetadata
		Content string
	}
	if json.Unmarshal([]byte(*sns.Message), &payload) != nil || payload.Mail == nil || payload.Mail.MessageID == "" {
		return emailsinbound.Message{}, emailsinbound.ErrPayload
	}
	date, err := time.Parse(time.RFC3339Nano, payload.Mail.Timestamp)
	if err != nil {
		return emailsinbound.Message{}, emailsinbound.ErrPayload
	}
	if payload.Content == "" {
		return headerOnly(payload.Mail, date.UTC()), nil
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(payload.Content))
	if err != nil {
		return emailsinbound.Message{}, emailsinbound.ErrPayload
	}
	parsed, err := ParseRawMIME(ctx, raw)
	if err != nil {
		return emailsinbound.Message{}, err
	}
	parsed.ID = payload.Mail.MessageID
	parsed.ReceivedAt = date.UTC()
	if parsed.MessageID == "" {
		parsed.MessageID = payload.Mail.MessageID
	}
	return parsed, nil
}

func headerOnly(mail *mailMetadata, date time.Time) emailsinbound.Message {
	to := make([]string, len(mail.Destination))
	copy(to, mail.Destination)
	message := emailsinbound.Message{ID: mail.MessageID, From: mail.Source, To: to,
		Headers: make(map[string]emailsinbound.HeaderValues), ReceivedAt: date}
	for _, header := range mail.Headers {
		if header.Name != "" {
			name := strings.ToLower(header.Name)
			message.Headers[name] = append(message.Headers[name], header.Value)
		}
	}
	common := mail.CommonHeaders
	for name, value := range map[string]*string{"subject": common.Subject, "message-id": common.MessageID, "in-reply-to": common.InReplyTo, "references": common.References} {
		if value != nil && message.Headers[name] == nil {
			message.Headers[name] = []string{*value}
		}
	}
	if len(common.From) > 0 {
		message.From = common.From[0]
	}
	if len(common.To) > 0 {
		message.To = common.To
	}
	message.CC = common.CC
	if common.Subject != nil {
		message.Subject = *common.Subject
	}
	message.MessageID = mail.MessageID
	if common.MessageID != nil {
		if id := inboundmail.MessageID(*common.MessageID); id != "" {
			message.MessageID = id
		}
	}
	if common.InReplyTo != nil {
		message.InReplyTo = inboundmail.MessageID(*common.InReplyTo)
	}
	if common.References != nil {
		message.References = inboundmail.References(*common.References)
	}
	return message
}

// ParseRawMIME normalizes an RFC 822 message, including mail routed to S3.
func ParseRawMIME(ctx context.Context, raw []byte) (emailsinbound.Message, error) {
	if err := ctx.Err(); err != nil {
		return emailsinbound.Message{}, err
	}
	if len(raw) == 0 || len(raw) > inboundmail.MaxRequestBytes {
		return emailsinbound.Message{}, emailsinbound.ErrPayload
	}
	reader, err := mail.CreateReader(bytes.NewReader(raw))
	if err != nil && !email.IsUnknownCharset(err) {
		return emailsinbound.Message{}, emailsinbound.ErrPayload
	}
	defer reader.Close()
	message := emailsinbound.Message{To: []string{}, Headers: make(map[string]emailsinbound.HeaderValues)}
	for fields := reader.Header.Fields(); fields.Next(); {
		value, _ := fields.Text()
		name := strings.ToLower(fields.Key())
		message.Headers[name] = append(message.Headers[name], value)
	}
	message.From, _ = reader.Header.Text("From")
	if addresses, _ := reader.Header.AddressList("To"); len(addresses) > 0 {
		for _, address := range addresses {
			message.To = append(message.To, address.Address)
		}
	}
	if addresses, _ := reader.Header.AddressList("Cc"); len(addresses) > 0 {
		for _, address := range addresses {
			message.CC = append(message.CC, address.Address)
		}
	}
	message.Subject, _ = reader.Header.Subject()
	message.ReceivedAt, _ = reader.Header.Date()
	if message.ReceivedAt.IsZero() {
		message.ReceivedAt = time.Now()
	}
	message.ReceivedAt = message.ReceivedAt.UTC()
	message.MessageID = inboundmail.MessageID(reader.Header.Get("Message-ID"))
	message.InReplyTo = inboundmail.MessageID(reader.Header.Get("In-Reply-To"))
	message.References = inboundmail.References(reader.Header.Get("References"))
	message.ID = message.MessageID
	if message.ID == "" {
		digest := sha256.Sum256(raw)
		message.ID = "ses-" + hex.EncodeToString(digest[:16])
	}
	if err := readParts(ctx, reader, &message); err != nil {
		return emailsinbound.Message{}, err
	}
	return message, nil
}

func readParts(ctx context.Context, reader *mail.Reader, message *emailsinbound.Message) error {
	remaining := int64(inboundmail.MaxRequestBytes)
	var plain, html strings.Builder
	var hasPlain, hasHTML bool
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil && !email.IsUnknownCharset(err) {
			return emailsinbound.ErrPayload
		}
		body, err := io.ReadAll(io.LimitReader(part.Body, remaining+1))
		if err != nil || int64(len(body)) > remaining {
			return emailsinbound.ErrPayload
		}
		remaining -= int64(len(body))
		kind, params, _ := mime.ParseMediaType(part.Header.Get("Content-Type"))
		disposition, attributes, _ := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
		name := attributes["filename"]
		if name == "" {
			name = params["name"]
		}
		contentID := inboundmail.MessageID(part.Header.Get("Content-ID"))
		if disposition != "attachment" && name == "" && contentID == "" {
			if kind == "" {
				kind = "text/plain"
			}
			switch kind {
			case "text/plain":
				hasPlain = true
				plain.Write(body)
				continue
			case "text/html":
				hasHTML = true
				html.Write(body)
				continue
			}
		}
		if kind == "" {
			kind = "application/octet-stream"
		}
		if name == "" {
			name = "attachment"
		}
		size := int64(len(body))
		message.Attachments = append(message.Attachments, emailsinbound.Attachment{Name: name, ContentType: kind,
			ContentBase64: base64.StdEncoding.EncodeToString(body), SizeBytes: &size, ContentID: contentID})
	}
	if hasPlain {
		value := plain.String()
		message.TextBody = &value
	}
	if hasHTML {
		value := html.String()
		message.HTMLBody = &value
	}
	return nil
}
