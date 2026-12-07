// Package emails defines a provider-neutral transactional email transport.
package emails

import (
	"context"
	"net/mail"
)

// Category is the email provider bond category.
const Category = "email"

// Attachment is an encoded inline or downloadable email part.
type Attachment struct {
	Filename  string
	Content   []byte
	MIMEType  string
	ContentID string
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
