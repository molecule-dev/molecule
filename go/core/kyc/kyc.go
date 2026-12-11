// Package kyc defines a provider-neutral identity verification lifecycle.
package kyc

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "kyc"

var ErrUnbonded = errors.New("identity verification provider is not configured")

// SetProvider installs the identity verification provider for an application.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// GetOptionalProvider reports whether the application has an identity verification provider.
func GetOptionalProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

// GetProvider returns the provider or ErrUnbonded.
func GetProvider(registry *bond.Registry) (Provider, error) {
	provider, ok := GetOptionalProvider(registry)
	if !ok {
		return nil, ErrUnbonded
	}
	return provider, nil
}

func HasProvider(registry *bond.Registry) bool {
	_, ok := GetOptionalProvider(registry)
	return ok
}

func CreateVerificationSession(ctx context.Context, registry *bond.Registry, options CreateOptions) (Session, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Session{}, err
	}
	return provider.CreateVerificationSession(ctx, options)
}

func GetVerificationStatus(ctx context.Context, registry *bond.Registry, sessionID string) (SessionStatus, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return SessionStatus{}, err
	}
	return provider.GetVerificationStatus(ctx, sessionID)
}

func CancelVerificationSession(ctx context.Context, registry *bond.Registry, sessionID string) (SessionStatus, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return SessionStatus{}, err
	}
	return provider.CancelVerificationSession(ctx, sessionID)
}

// ProcessWebhook passes the original request headers and signed body to the provider.
func ProcessWebhook(ctx context.Context, registry *bond.Registry, headers http.Header, body []byte) (Event, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Event{}, err
	}
	return provider.ProcessWebhook(ctx, headers, body)
}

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
