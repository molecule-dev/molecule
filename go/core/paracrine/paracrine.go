// Package paracrine defines the local mailbox contract.
package paracrine

import (
	"context"
	"errors"
	"regexp"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const (
	Category  = "paracrine"
	Broadcast = "*"
)

var ErrUnbonded = errors.New("paracrine: no store is bonded")

type AgentID string

var agentID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$`)

// ValidAgentID accepts a flat identifier that is safe to treat as opaque data.
func ValidAgentID(id AgentID) bool { return agentID.MatchString(string(id)) }

type SendInput struct {
	From     AgentID `json:"from"`
	To       AgentID `json:"to"`
	Subject  *string `json:"subject,omitempty"`
	Body     string  `json:"body"`
	ThreadID *string `json:"threadId,omitempty"`
}

type Message struct {
	ID     string `json:"id"`
	SentAt string `json:"sentAt"`
	SendInput
}

type Query struct {
	For           AgentID
	Since         time.Time
	UnreadOnly    bool
	SubjectPrefix string
}

type Read struct {
	MessageID string  `json:"messageId"`
	By        AgentID `json:"by"`
	At        string  `json:"at"`
}

type PurgeOptions struct {
	Before          time.Time
	IncludeReceipts bool
}

// Provider reports messages without consuming them. Retention is caller-owned.
type Provider interface {
	Name() string
	Send(context.Context, SendInput) (Message, error)
	Receive(context.Context, Query) ([]Message, error)
	Ack(context.Context, string, AgentID) error
	Reads(context.Context, string) ([]Read, error)
	Purge(context.Context, PurgeOptions) (int64, error)
}

// SetProvider binds the configured mailbox in this application's registry.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, ok := GetProvider(registry)
	return ok
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	if provider, ok := GetProvider(registry); ok {
		return provider, nil
	}
	return nil, ErrUnbonded
}
