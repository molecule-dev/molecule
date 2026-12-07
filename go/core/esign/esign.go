// Package esign defines vendor-independent signature requests and event receipts.
package esign

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "esign"

var ErrUnbonded = errors.New("e-signature provider is not configured")

type SignerStatus string

const (
	SignerPending  SignerStatus = "pending"
	SignerSigned   SignerStatus = "signed"
	SignerDeclined SignerStatus = "declined"
	SignerExpired  SignerStatus = "expired"
)

type Status string

const (
	AwaitingSignatures Status = "awaiting_signatures"
	Signed             Status = "signed"
	Declined           Status = "declined"
	Cancelled          Status = "cancelled"
	Expired            Status = "expired"
)

type Signer struct {
	Name  string `json:"name"`
	Email string `json:"email"`
	Role  string `json:"role,omitempty"`
}

type SignerWithStatus struct {
	Signer
	Status   SignerStatus `json:"status"`
	SignedAt string       `json:"signedAt,omitempty"`
}

type Document interface{ esignDocument() }

type Bytes []byte

func (Bytes) esignDocument() {}

type Hosted struct {
	URL      string
	Filename string
}

func (Hosted) esignDocument() {}

type Template struct {
	ID      string
	Prefill map[string]any
}

func (Template) esignDocument() {}

type CreateInput struct {
	Title    string
	Signers  []Signer
	Document Document
	CCs      []string
	Message  string
}

type SignatureRequest struct {
	ID       string             `json:"id"`
	Status   Status             `json:"status"`
	Signers  []SignerWithStatus `json:"signers"`
	SignedAt string             `json:"signedAt,omitempty"`
}

type EventType string

const (
	RequestSigned    EventType = "signature_request_signed"
	RequestAllSigned EventType = "signature_request_all_signed"
	RequestDeclined  EventType = "signature_request_declined"
	RequestCancelled EventType = "signature_request_cancelled"
	RequestExpired   EventType = "signature_request_expired"
	EventUnknown     EventType = "unknown"
)

type Event struct {
	Type               EventType       `json:"type"`
	SignatureRequestID string          `json:"signatureRequestId"`
	SignerEmail        string          `json:"signerEmail,omitempty"`
	Raw                json.RawMessage `json:"raw"`
}

type Provider interface {
	CreateSignatureRequest(context.Context, CreateInput) (SignatureRequest, error)
	GetSignatureRequest(context.Context, string) (SignatureRequest, error)
	CancelSignatureRequest(context.Context, string) error
	GetSignedDocument(context.Context, string) ([]byte, error)
	ProcessWebhook(context.Context, http.Header, json.RawMessage) (Event, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}
