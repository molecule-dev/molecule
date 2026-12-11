package agentmail

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"

	"github.com/molecule-dev/molecule/go/core/emailsinbound"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type APIError struct {
	Status     int
	RetryAfter *time.Duration
}

func (e *APIError) Error() string {
	return fmt.Sprintf("AgentMail request failed (HTTP %d)", e.Status)
}

type field struct{ value *string }

func (f *field) UnmarshalJSON(value []byte) error {
	var text string
	f.value = nil
	if len(value) != 0 && value[0] == '"' && json.Unmarshal(value, &text) == nil {
		f.value = &text
	}
	return nil
}

func (f field) text() string {
	if f.value != nil {
		return *f.value
	}
	return ""
}

type attachment struct {
	ID          string `json:"attachment_id"`
	Name        field  `json:"filename"`
	ContentType field  `json:"content_type"`
	ContentID   field  `json:"content_id"`
	Size        *int64 `json:"size"`
}

type message struct {
	ID          string            `json:"message_id"`
	Inbox       string            `json:"inbox_id"`
	From        json.RawMessage   `json:"from"`
	FromAlt     json.RawMessage   `json:"from_"`
	To          json.RawMessage   `json:"to"`
	CC          json.RawMessage   `json:"cc"`
	Subject     field             `json:"subject"`
	Text        field             `json:"text"`
	HTML        field             `json:"html"`
	Headers     json.RawMessage   `json:"headers"`
	Timestamp   field             `json:"timestamp"`
	CreatedAt   field             `json:"created_at"`
	InReplyTo   field             `json:"in_reply_to"`
	References  json.RawMessage   `json:"references"`
	Attachments []json.RawMessage `json:"attachments"`
}

func (p *Provider) request(ctx context.Context, method, path string, input, output any) error {
	if p.apiKey == "" {
		return secrets.New(nil).NotConfigured("AGENTMAIL_API_KEY", "inbound email")
	}
	header := make(http.Header)
	header.Set("Authorization", "Bearer "+p.apiKey)
	header.Set("Accept", "application/json")
	if input != nil {
		header.Set("Content-Type", "application/json")
	}
	response, err := p.api.Do(ctx, httpclient.Request{Method: method, URL: path, Header: header, Body: input})
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return &APIError{Status: response.Status, RetryAfter: vendorwire.RetryAfter(response.Header.Get("Retry-After"), p.now())}
	}
	if err := json.Unmarshal(response.Body, output); err != nil {
		return errors.New("AgentMail returned invalid JSON")
	}
	return nil
}

func pathField(value string) string {
	return strings.ReplaceAll(url.QueryEscape(value), "+", "%20")
}

func messagePath(inbox, id string) string {
	return "/v0/inboxes/" + pathField(inbox) + "/messages/" + pathField(id)
}

func validPathField(value string) bool {
	return value != "." && value != ".." && strings.TrimSpace(value) != "" && len(value) <= 1024 &&
		!strings.ContainsFunc(value, unicode.IsControl)
}

func stringsIn(raw json.RawMessage, trim bool) []string {
	var list []json.RawMessage
	if json.Unmarshal(raw, &list) != nil {
		list = []json.RawMessage{raw}
	}
	result := make([]string, 0, len(list))
	for _, item := range list {
		var value field
		_ = value.UnmarshalJSON(item)
		if value.value != nil {
			text := *value.value
			if trim {
				text = strings.TrimSpace(text)
				if text == "" {
					continue
				}
			}
			result = append(result, text)
		}
	}
	return result
}

func headers(raw json.RawMessage) map[string]emailsinbound.HeaderValues {
	canonical := make(map[string]emailsinbound.HeaderValues)
	var input map[string]json.RawMessage
	if json.Unmarshal(raw, &input) == nil {
		for name, value := range input {
			key := strings.ToLower(name)
			if values := stringsIn(value, false); len(values) > 0 {
				canonical[key] = append(canonical[key], values...)
			}
		}
	}
	return canonical
}

func unwrapped(value string) string {
	return strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(value), "<"), ">")
}

func timestamp(p *Provider, values ...field) time.Time {
	for _, value := range values {
		if date, err := time.Parse(time.RFC3339, value.text()); err == nil {
			return date.UTC()
		}
	}
	return p.now().UTC()
}

func (p *Provider) ParseWebhookPayload(ctx context.Context, _ http.Header, body []byte) (emailsinbound.Message, error) {
	if err := ctx.Err(); err != nil {
		return emailsinbound.Message{}, err
	}
	var event struct {
		Type    string  `json:"event_type"`
		Message message `json:"message"`
	}
	if len(body) > maxWebhookBytes || json.Unmarshal(body, &event) != nil || !strings.HasPrefix(event.Type, "message.received") ||
		!validPathField(event.Message.ID) || !validPathField(event.Message.Inbox) {
		return emailsinbound.Message{}, emailsinbound.ErrPayload
	}
	current := event.Message
	if p.inboxID != "" && p.inboxID != current.Inbox {
		return emailsinbound.Message{}, fmt.Errorf("%w: AgentMail inbox does not match its configuration", emailsinbound.ErrPayload)
	}
	path := messagePath(current.Inbox, current.ID)
	if current.Text.value == nil && current.HTML.value == nil {
		if err := p.request(ctx, http.MethodGet, path, nil, &current); err != nil {
			return emailsinbound.Message{}, err
		}
		current.ID, current.Inbox = event.Message.ID, event.Message.Inbox
	}
	result := emailsinbound.Message{
		ID: current.ID, To: stringsIn(current.To, true), CC: stringsIn(current.CC, true), Subject: current.Subject.text(),
		TextBody: current.Text.value, HTMLBody: current.HTML.value, Headers: headers(current.Headers),
		ReceivedAt: timestamp(p, current.Timestamp, current.CreatedAt), MessageID: unwrapped(current.ID),
		InReplyTo: unwrapped(current.InReplyTo.text()),
	}
	from := current.From
	if len(from) == 0 || string(from) == "null" {
		from = current.FromAlt
	}
	if list := stringsIn(from, true); len(list) > 0 {
		result.From = list[0]
	}
	for _, reference := range stringsIn(current.References, true) {
		if ref := unwrapped(reference); ref != "" {
			result.References = append(result.References, ref)
		}
	}
	remaining := int64(maxAttachmentBytes)
	for _, raw := range current.Attachments {
		var meta attachment
		if json.Unmarshal(raw, &meta) != nil || !validPathField(meta.ID) {
			continue
		}
		content, err := p.attachment(ctx, path+"/attachments/"+pathField(meta.ID), remaining)
		if err != nil {
			return emailsinbound.Message{}, err
		}
		remaining -= int64(len(content))
		item := emailsinbound.Attachment{
			Name: meta.Name.text(), ContentType: meta.ContentType.text(), ContentID: meta.ContentID.text(),
			SizeBytes: meta.Size, ContentBase64: base64.StdEncoding.EncodeToString(content),
		}
		if item.Name == "" {
			item.Name = meta.ID
		}
		if item.ContentType == "" {
			item.ContentType = "application/octet-stream"
		}
		result.Attachments = append(result.Attachments, item)
	}
	p.remember(current.ID, current.Inbox)
	return result, nil
}

func (p *Provider) attachment(ctx context.Context, path string, limit int64) ([]byte, error) {
	var meta struct {
		URL string `json:"download_url"`
	}
	if err := p.request(ctx, http.MethodGet, path, nil, &meta); err != nil {
		return nil, err
	}
	target, err := url.Parse(meta.URL)
	if err != nil || target.Hostname() == "" || target.User != nil || target.Fragment != "" || !p.trustedDownload(target) {
		return nil, errors.New("AgentMail returned an invalid attachment download URL")
	}
	request, cancel := context.WithTimeout(ctx, DownloadTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(request, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, errors.New("AgentMail returned an invalid attachment download URL")
	}
	resp, err := p.downloads.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("AgentMail attachment download failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &APIError{Status: resp.StatusCode, RetryAfter: vendorwire.RetryAfter(resp.Header.Get("Retry-After"), p.now())}
	}
	content, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || int64(len(content)) > limit {
		return nil, errors.New("AgentMail attachment could not be read within the size limit")
	}
	return content, nil
}

func (p *Provider) trustedDownload(target *url.URL) bool {
	if target.Scheme == "https" {
		return true
	}
	base, err := url.Parse(p.downloadURL)
	if err != nil || target.Scheme != "http" || base.Scheme != target.Scheme || !strings.EqualFold(base.Host, target.Host) {
		return false
	}
	ip := net.ParseIP(target.Hostname())
	return strings.EqualFold(target.Hostname(), "localhost") || ip != nil && ip.IsLoopback()
}

func (p *Provider) ReplyTo(ctx context.Context, original emailsinbound.Message, reply emailsinbound.Reply) (emailsinbound.ReplyResult, error) {
	inbox := p.replyInbox(original.ID)
	if !validPathField(inbox) || !validPathField(original.ID) {
		return emailsinbound.ReplyResult{}, fmt.Errorf("%w: configure the AgentMail receiving inbox to reply", emailsinbound.ErrReply)
	}
	type outgoingAttachment struct {
		Name        string `json:"filename"`
		ContentType string `json:"content_type"`
		Content     string `json:"content"`
		ContentID   string `json:"content_id,omitempty"`
		Disposition string `json:"content_disposition,omitempty"`
	}
	payload := struct {
		To          string               `json:"to,omitempty"`
		Text        string               `json:"text,omitempty"`
		HTML        string               `json:"html,omitempty"`
		Headers     map[string]string    `json:"headers,omitempty"`
		Attachments []outgoingAttachment `json:"attachments,omitempty"`
	}{To: original.From, Text: reply.TextBody, HTML: reply.HTMLBody, Headers: reply.Headers}
	for _, input := range reply.Attachments {
		item := outgoingAttachment{Name: input.Name, ContentType: input.ContentType, Content: input.ContentBase64, ContentID: input.ContentID}
		if input.ContentID != "" {
			item.Disposition = "inline"
		}
		payload.Attachments = append(payload.Attachments, item)
	}
	var response struct {
		ID string `json:"message_id"`
	}
	if err := p.request(ctx, http.MethodPost, messagePath(inbox, original.ID)+"/reply", payload, &response); err != nil {
		return emailsinbound.ReplyResult{}, err
	}
	if response.ID == "" {
		return emailsinbound.ReplyResult{}, errors.New("AgentMail returned a reply without an ID")
	}
	return emailsinbound.ReplyResult{ID: response.ID}, nil
}
