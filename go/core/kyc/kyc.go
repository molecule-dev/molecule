// Package kyc defines a provider-neutral identity verification lifecycle.
package kyc

import (
	"context"
	"encoding/json"
	"net/http"
)

const Category = "kyc"

type VerificationType string

const (
	Document VerificationType = "document"
	IDNumber VerificationType = "id_number"
	Address  VerificationType = "address"
)

type Status string

const (
	Pending       Status = "pending"
	RequiresInput Status = "requires_input"
	Processing    Status = "processing"
	Verified      Status = "verified"
	Canceled      Status = "canceled"
)

type CreateOptions struct {
	UserID         string            `json:"userId"`
	Type           VerificationType  `json:"type"`
	ReturnURL      string            `json:"returnUrl,omitempty"`
	Metadata       map[string]string `json:"metadata,omitempty"`
	IdempotencyKey string            `json:"-"`
}

type Session struct {
	SessionID string  `json:"sessionId"`
	URL       *string `json:"url"`
	ExpiresAt *int64  `json:"expiresAt,omitempty"`
}

type SessionStatus struct {
	SessionID       string           `json:"sessionId"`
	Status          Status           `json:"status"`
	Type            VerificationType `json:"type,omitempty"`
	LastErrorCode   string           `json:"lastErrorCode,omitempty"`
	LastErrorReason string           `json:"lastErrorReason,omitempty"`
}

type EventType string

const (
	EventVerified      EventType = "verification.verified"
	EventRequiresInput EventType = "verification.requires_input"
	EventCanceled      EventType = "verification.canceled"
)

type Event struct {
	Type             EventType         `json:"type"`
	SessionID        string            `json:"sessionId"`
	UserID           string            `json:"userId,omitempty"`
	VerificationType VerificationType  `json:"verificationType,omitempty"`
	Metadata         map[string]string `json:"metadata,omitempty"`
	LastErrorCode    string            `json:"lastErrorCode,omitempty"`
	LastErrorReason  string            `json:"lastErrorReason,omitempty"`
	Raw              json.RawMessage   `json:"raw,omitempty"`
}

type Provider interface {
	CreateVerificationSession(context.Context, CreateOptions) (Session, error)
	GetVerificationStatus(context.Context, string) (SessionStatus, error)
	CancelVerificationSession(context.Context, string) (SessionStatus, error)
	ProcessWebhook(context.Context, http.Header, []byte) (Event, error)
}
