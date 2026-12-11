// Package emails defines a provider-neutral transactional email transport.
package emails

import (
	"context"
	"errors"
	"io"
	"math"
	"net/mail"

	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the email provider bond category.
const Category = "email"

var (
	ErrUnbonded        = errors.New("email transport is not configured")
	ErrAttachmentSize  = errors.New("email attachment exceeds the configured limit")
	ErrAttachmentInput = errors.New("email attachment requires a source and a positive byte limit")
)

// Attachment is an encoded inline or downloadable email part.
type Attachment struct {
	Filename  string
	Content   []byte
	MIMEType  string
	ContentID string
}

// ReadAttachment reads a stream into the common attachment type under a caller-supplied byte limit.
func ReadAttachment(filename, mimeType, contentID string, source io.Reader, maxBytes int64) (Attachment, error) {
	if source == nil || maxBytes <= 0 || maxBytes == math.MaxInt64 {
		return Attachment{}, ErrAttachmentInput
	}
	content, err := io.ReadAll(io.LimitReader(source, maxBytes+1))
	if err != nil {
		return Attachment{}, err
	}
	if int64(len(content)) > maxBytes {
		return Attachment{}, ErrAttachmentSize
	}
	return Attachment{Filename: filename, Content: content, MIMEType: mimeType, ContentID: contentID}, nil
}

// Message contains RFC 5322 addresses and either or both body formats.
type Message struct {
	From                         mail.Address
	To, CC, BCC                  []mail.Address
	ReplyTo                      *mail.Address
	Subject, Text, HTML          string
	Attachments                  []Attachment
	Headers                      map[string]string
	SubjectKey, TextKey, HTMLKey string
}

// Result is the transport's delivery acceptance, separate from eventual delivery.
type Result struct {
	Accepted  []string `json:"accepted"`
	Rejected  []string `json:"rejected"`
	MessageID string   `json:"messageId,omitempty"`
	Response  string   `json:"response,omitempty"`
}

// Transport sends an email through the chosen backend.
type Transport interface {
	SendMail(context.Context, Message) (Result, error)
}

func SetTransport(registry *bond.Registry, transport Transport) error {
	return bond.Replace(registry, Category, transport)
}

func GetTransport(registry *bond.Registry) (Transport, error) {
	transport, err := bond.RequireSingleton[Transport](registry, Category)
	if err == nil {
		return transport, nil
	}
	translator, _ := bond.GetSingleton[i18n.Provider](registry, i18n.Category)
	message := i18n.Translate(translator, "emails.error.noProvider", nil, i18n.Options{
		Fallback: "Email transport not configured. Call setTransport() first.",
	})
	return nil, transportError{message: message, cause: err}
}

func HasTransport(registry *bond.Registry) bool {
	_, found := bond.GetSingleton[Transport](registry, Category)
	return found
}

// SendMail delegates one message to the application's configured mail transport.
func SendMail(ctx context.Context, registry *bond.Registry, message Message) (Result, error) {
	transport, err := GetTransport(registry)
	if err != nil {
		return Result{}, err
	}
	return transport.SendMail(ctx, message)
}

type transportError struct {
	message string
	cause   error
}

func (e transportError) Error() string        { return e.message }
func (e transportError) Unwrap() error        { return e.cause }
func (e transportError) Is(target error) bool { return target == ErrUnbonded }
