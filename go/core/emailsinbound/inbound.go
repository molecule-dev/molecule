// Package emailsinbound defines signed inbound email and reply dispatch.
package emailsinbound

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "emails-inbound"

var (
	ErrProvider     = errors.New("inbound email: configure a provider")
	ErrSignature    = errors.New("inbound email: signature rejected")
	ErrPayload      = errors.New("inbound email: invalid webhook payload")
	ErrReply        = errors.New("inbound email: invalid reply")
	ErrReplySupport = errors.New("inbound email: configure an outbound reply transport")
)

type Attachment struct {
	Name          string `json:"name"`
	ContentType   string `json:"contentType"`
	ContentBase64 string `json:"contentBase64"`
	SizeBytes     *int64 `json:"sizeBytes,omitempty"`
	ContentID     string `json:"contentId,omitempty"`
}

// HeaderValues encodes one header as a string and repeated fields as an array.
type HeaderValues []string

func (values HeaderValues) MarshalJSON() ([]byte, error) {
	if len(values) == 1 {
		return json.Marshal(values[0])
	}
	return json.Marshal([]string(values))
}

func (values *HeaderValues) UnmarshalJSON(data []byte) error {
	data = bytes.TrimSpace(data)
	var many []string
	if len(data) != 0 && data[0] == '"' {
		var single string
		if err := json.Unmarshal(data, &single); err != nil {
			return err
		}
		many = []string{single}
	} else if err := json.Unmarshal(data, &many); err != nil {
		return err
	}
	*values = many
	return nil
}

type Message struct {
	ID          string                  `json:"id"`
	From        string                  `json:"from"`
	To          []string                `json:"to"`
	CC          []string                `json:"cc,omitempty"`
	Subject     string                  `json:"subject"`
	TextBody    *string                 `json:"textBody,omitempty"`
	HTMLBody    *string                 `json:"htmlBody,omitempty"`
	Attachments []Attachment            `json:"attachments,omitempty"`
	Headers     map[string]HeaderValues `json:"headers"`
	ReceivedAt  time.Time               `json:"receivedAt"`
	MessageID   string                  `json:"messageId,omitempty"`
	InReplyTo   string                  `json:"inReplyTo,omitempty"`
	References  []string                `json:"references,omitempty"`
}

// MarshalJSON keeps the inbound timestamp compatible with Date.toJSON across runtimes.
func (message Message) MarshalJSON() ([]byte, error) {
	type fields Message
	return json.Marshal(struct {
		fields
		ReceivedAt string `json:"receivedAt"`
	}{fields(message), message.ReceivedAt.UTC().Format("2006-01-02T15:04:05.000Z")})
}

type Reply struct {
	Subject     *string           `json:"subject,omitempty"`
	TextBody    string            `json:"textBody,omitempty"`
	HTMLBody    string            `json:"htmlBody,omitempty"`
	Attachments []Attachment      `json:"attachments,omitempty"`
	From        *string           `json:"from,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
}

type ReplyResult struct {
	ID string `json:"id"`
}

type Provider interface {
	VerifySignature(context.Context, http.Header, []byte) (bool, error)
	ParseWebhookPayload(context.Context, http.Header, []byte) (Message, error)
}

type ReplyProvider interface {
	ReplyTo(context.Context, Message, Reply) (ReplyResult, error)
	SupportsReply() bool
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err == nil {
		return provider, nil
	}
	return nil, localizedError(registry, ErrProvider, err, "emailsInbound.error.noProvider",
		"Inbound-emails provider not configured. Bond one first using bond('emails-inbound', provider).")
}

func HasProvider(registry *bond.Registry) bool {
	_, found := bond.GetSingleton[Provider](registry, Category)
	return found
}

func VerifySignature(ctx context.Context, registry *bond.Registry, headers http.Header, body []byte) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	return provider.VerifySignature(ctx, headers, body)
}

func ParseWebhookPayload(ctx context.Context, registry *bond.Registry, headers http.Header, body []byte) (Message, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Message{}, err
	}
	return provider.ParseWebhookPayload(ctx, headers, body)
}

// Receive validates the raw webhook before exposing the parsed content.
func Receive(ctx context.Context, registry *bond.Registry, headers http.Header, body []byte) (Message, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Message{}, err
	}
	valid, err := provider.VerifySignature(ctx, headers, body)
	if err != nil {
		return Message{}, err
	}
	if !valid {
		return Message{}, ErrSignature
	}
	return provider.ParseWebhookPayload(ctx, headers, body)
}

func SupportsReply(registry *bond.Registry) bool {
	supported, _ := ReplyCapability(registry)
	return supported
}

// ReplyCapability distinguishes an unconfigured inbound provider from one that only receives messages.
func ReplyCapability(registry *bond.Registry) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	reply, ok := provider.(ReplyProvider)
	return ok && reply.SupportsReply(), nil
}

func ReplyTo(ctx context.Context, registry *bond.Registry, email Message, input Reply) (ReplyResult, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return ReplyResult{}, err
	}
	reply, ok := provider.(ReplyProvider)
	if !ok || !reply.SupportsReply() {
		return ReplyResult{}, localizedError(registry, ErrReplySupport, nil, "emailsInbound.error.replyNotSupported",
			"Bonded inbound-emails provider does not support reply dispatch. Use the outbound @molecule/api-emails bond instead.")
	}
	return reply.ReplyTo(ctx, email, input)
}

type configurationError struct {
	message  string
	category error
	cause    error
}

func (e configurationError) Error() string        { return e.message }
func (e configurationError) Unwrap() error        { return e.cause }
func (e configurationError) Is(target error) bool { return target == e.category }

func localizedError(registry *bond.Registry, category, cause error, key, fallback string) error {
	translator, _ := bond.GetSingleton[i18n.Provider](registry, i18n.Category)
	return configurationError{message: i18n.Translate(translator, key, nil, i18n.Options{Fallback: fallback}), category: category, cause: cause}
}
