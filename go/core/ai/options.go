package ai

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strings"
)

// Config provides application defaults for common chat settings.
type Config struct {
	DefaultModel string
	MaxTokens    int
	Temperature  *float64
}

// Apply fills absent chat settings and validates numeric values before dispatch.
func (config Config) Apply(call Chat) (Chat, error) {
	if call.Model == "" {
		call.Model = config.DefaultModel
	}
	if call.MaxTokens == 0 {
		call.MaxTokens = config.MaxTokens
	}
	if call.Temperature == nil {
		call.Temperature = config.Temperature
	}
	if strings.TrimSpace(call.Model) != call.Model || call.MaxTokens < 0 ||
		call.Temperature != nil && (math.IsNaN(*call.Temperature) || math.IsInf(*call.Temperature, 0)) {
		return Chat{}, ErrProviderConfig
	}
	return call, nil
}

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

// Speed is a provider's requested or reported processing tier.
type Speed string

const (
	Standard Speed = "standard"
	Fast     Speed = "fast"
)

// ServerTool requests a native capability handled by the upstream provider.
type ServerTool struct {
	Type    string
	Name    string
	Options map[string]json.RawMessage
}

var serverToolPart = regexp.MustCompile(`^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$`)

// WireOptions validates extension values without allowing options to change identity.
func (tool ServerTool) WireOptions() (map[string]any, error) {
	if !serverToolPart.MatchString(tool.Type) || tool.Name != "" && !serverToolPart.MatchString(tool.Name) {
		return nil, errors.New("ai: invalid server tool identity")
	}
	options := make(map[string]any, len(tool.Options)+2)
	for key, value := range tool.Options {
		if !serverToolPart.MatchString(key) || !json.Valid(value) || strings.EqualFold(key, "type") || strings.EqualFold(key, "name") {
			return nil, errors.New("ai: invalid server tool option")
		}
		options[key] = value
	}
	return options, nil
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

// StreamPhase identifies whether the provider started generating content.
type StreamPhase string

const (
	BeforeContent StreamPhase = "before_content"
	AfterContent  StreamPhase = "after_content"
)

// StreamStallEvent describes a stream that stalled after upstream acceptance.
type StreamStallEvent struct {
	Provider      string      `json:"provider"`
	Model         string      `json:"model"`
	Phase         StreamPhase `json:"phase"`
	StallMS       int64       `json:"stallMs"`
	Attempt       int         `json:"attempt"`
	WillRetry     bool        `json:"willRetry"`
	StreamedChars int         `json:"streamedChars"`
	KeepAlives    int         `json:"keepAlives"`
}

// ReportStreamStall protects chat handling from an observability callback.
func ReportStreamStall(callback func(StreamStallEvent), event StreamStallEvent) {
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

// UncachedInputTokens removes cache reads and writes from a provider's input total.
func UncachedInputTokens(total, cached, written int) int {
	remaining := max(0, total)
	remaining -= min(remaining, max(0, cached))
	return remaining - min(remaining, max(0, written))
}
