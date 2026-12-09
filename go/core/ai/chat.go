// Package ai defines provider-independent chat streams and tool calls.
package ai

import (
	"context"
	"encoding/json"
	"errors"
)

// Category is the AI provider bond category.
const Category = "ai"

var (
	ErrProviderConfig = errors.New("ai: provider configuration is incomplete")
	ErrIncomplete     = errors.New("ai: upstream completion ended before its terminal event")
	ErrProvider       = errors.New("ai: upstream completion failed")
	ErrStreamStalled  = errors.New("ai: upstream completion stopped making progress")
)

// Role distinguishes user, assistant, and application instructions.
type Role string

const (
	User      Role = "user"
	Assistant Role = "assistant"
	System    Role = "system"
)

// Block is a structured chat part. Only fields appropriate to Type are used.
type Block struct {
	Type      string          `json:"type"`
	Text      string          `json:"text,omitempty"`
	MediaType string          `json:"mediaType,omitempty"`
	Data      string          `json:"data,omitempty"`
	Filename  string          `json:"filename,omitempty"`
	ID        string          `json:"id,omitempty"`
	Name      string          `json:"name,omitempty"`
	Input     json.RawMessage `json:"input,omitempty"`
	Signature string          `json:"signature,omitempty"`
	ToolUseID string          `json:"tool_use_id,omitempty"`
	Result    json.RawMessage `json:"content,omitempty"`
}

// Message contains exactly one main content representation.
type Message struct {
	Role      Role
	Text      *string
	Blocks    []Block
	Reasoning string
}

// Tool declares a model-callable function and its JSON parameter schema.
type Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Schema      json.RawMessage `json:"parameters"`
	// Execute belongs to the application that owns the tool.
	Execute func(context.Context, json.RawMessage) (json.RawMessage, error) `json:"-"`
}

// Thinking requests a native effort level or an explicit token budget.
type Thinking struct {
	BudgetTokens int
	Effort       string
}

// Chat configures one model request.
type Chat struct {
	Model        string
	Messages     []Message
	Tools        []Tool
	ServerTools  []ServerTool
	System       string
	Temperature  *float64
	MaxTokens    int
	RequestID    string
	NonStreaming bool
	Thinking     *Thinking
	Speed        Speed
	ToolChoice   *ToolChoice
	Stop         []string
	EndUserID    EndUserID
	ExtraBody    map[string]json.RawMessage
	// OnProviderWait reports a deliberate backoff for this request.
	OnProviderWait func(RateLimitEvent)
	// OnProviderHTTPError receives a safe diagnostic when the transport rejects a call.
	OnProviderHTTPError func(status int, detail string)
	// CachePrompt requests ephemeral caching where the selected provider supports it.
	CachePrompt bool
}

// Usage is the latest metering snapshot.
type Usage struct {
	InputTokens         int    `json:"inputTokens"`
	OutputTokens        int    `json:"outputTokens"`
	MeteredOutputTokens *int   `json:"meteredOutputTokens,omitempty"`
	ReasoningTokens     int    `json:"reasoningOutputTokens,omitempty"`
	CachedTokens        int    `json:"cacheReadInputTokens,omitempty"`
	CacheCreationTokens int    `json:"cacheCreationInputTokens,omitempty"`
	WebSearchRequests   int    `json:"webSearchRequests,omitempty"`
	Speed               string `json:"speed,omitempty"`
}

// Meta reports safe response identity and provider correlation information.
type Meta struct {
	RequestID  string `json:"requestId,omitempty"`
	ResponseID string `json:"responseId,omitempty"`
	TraceID    string `json:"traceId,omitempty"`
	Model      string `json:"model,omitempty"`
	Endpoint   string `json:"endpoint,omitempty"`
}

// Event is one part of a chat stream.
type Event struct {
	Type      string          `json:"type"`
	Message   string          `json:"message,omitempty"`
	ErrorKey  string          `json:"errorKey,omitempty"`
	Content   string          `json:"content,omitempty"`
	ID        string          `json:"id,omitempty"`
	Name      string          `json:"name,omitempty"`
	Input     json.RawMessage `json:"input,omitempty"`
	Chars     int             `json:"chars,omitempty"`
	Usage     *Usage          `json:"usage,omitempty"`
	Provider  *Meta           `json:"provider,omitempty"`
	Signature string          `json:"signature,omitempty"`
	// InputDelta is for server-side stream consumers. It never appears in JSON events.
	InputDelta string `json:"-"`
}

// Emit applies backpressure to the upstream and can cancel the current request.
type Emit func(Event) error

// Provider transforms an upstream response to normalized chat events.
// A completed response emits a terminal done or provider error event.
type Provider interface {
	Name() string
	Chat(context.Context, Chat, Emit) error
}
