package ai

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
)

// ToolChoiceMode controls how a model selects one of the declared tools.
type ToolChoiceMode string

const (
	ToolAuto     ToolChoiceMode = "auto"
	ToolRequired ToolChoiceMode = "required"
	ToolNamed    ToolChoiceMode = "tool"
)

// ToolChoice names a tool only when Mode is ToolNamed.
type ToolChoice struct {
	Mode ToolChoiceMode
	Name string
}

// Validate checks that a tool selection can be satisfied by the declared tools.
func (choice ToolChoice) Validate(declared []Tool) error {
	switch choice.Mode {
	case ToolAuto:
		if choice.Name == "" {
			return nil
		}
	case ToolRequired:
		if len(declared) != 0 && choice.Name == "" {
			return nil
		}
	case ToolNamed:
		for _, tool := range declared {
			if choice.Name != "" && choice.Name == tool.Name {
				return nil
			}
		}
	}
	return errors.New("ai: tool choice requires a compatible declared tool")
}

// ReportHTTPRejection invokes the request callback with only public status detail.
func (chat Chat) ReportHTTPRejection(status int) {
	if chat.OnProviderHTTPError == nil || status < 400 || status > 599 {
		return
	}
	defer func() { _ = recover() }()
	chat.OnProviderHTTPError(status, http.StatusText(status))
}

// RateLimitEvent reports one confirmed upstream rejection and its retry plan.
type RateLimitEvent struct {
	Provider          string   `json:"provider"`
	Model             string   `json:"model"`
	Status            int      `json:"status"`
	Attempt           int      `json:"attempt"`
	WillRetry         bool     `json:"willRetry"`
	RetryInMS         int64    `json:"retryInMs"`
	RetryAfterSeconds *float64 `json:"retryAfterSeconds,omitempty"`
}

// ReportRateLimit isolates observability callbacks from the chat request.
func ReportRateLimit(callback func(RateLimitEvent), event RateLimitEvent) {
	if callback != nil {
		defer func() { _ = recover() }()
		callback(event)
	}
}

// EndUserID is an opaque, stable proxy identifier derived on the server.
type EndUserID struct{ value string }

// DeriveEndUserID uses an application-owned key. Only the HMAC reaches vendors.
func DeriveEndUserID(key []byte, localUserID string) (EndUserID, error) {
	if len(key) < 32 || localUserID == "" {
		return EndUserID{}, errors.New("ai: an attribution key and user identity are required")
	}
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte("molecule-ai-end-user/v1\x00" + localUserID))
	return EndUserID{value: hex.EncodeToString(mac.Sum(nil))}, nil
}

// Value is the pseudonymous identifier accepted by an upstream model provider.
func (id EndUserID) Value() string { return id.value }
