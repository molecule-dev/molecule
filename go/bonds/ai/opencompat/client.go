// Package opencompat implements the OpenAI-compatible chat-completions protocol.
package opencompat

import (
	"context"
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Config chooses the provider's chat-completions endpoint and model options.
type Config struct {
	Name, Endpoint, APIKey, DefaultModel string
	AllowAnonymous                       bool
	IncludeUsage                         bool
	UseCompletionTokenLimit              bool
	Timeout                              time.Duration
	Client                               httpclient.StreamingClient
}

// Provider implements one OpenAI-compatible chat endpoint.
type Provider struct {
	cfg    Config
	client httpclient.StreamingClient
	host   string
}

var _ ai.Provider = (*Provider)(nil)

// New validates an endpoint and assembles the transport.
func New(cfg Config) (*Provider, error) {
	address, err := url.Parse(cfg.Endpoint)
	if err != nil || address.Hostname() == "" || address.User != nil || address.RawQuery != "" || address.Fragment != "" ||
		(address.Scheme != "http" && address.Scheme != "https") || cfg.Name == "" || cfg.DefaultModel == "" ||
		cfg.APIKey == "" && !cfg.AllowAnonymous {
		return nil, ai.ErrProviderConfig
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 2 * time.Minute
	}
	if cfg.Timeout < 0 {
		return nil, ai.ErrProviderConfig
	}
	if cfg.Client == nil {
		cfg.Client, err = nethttp.New(nethttp.Config{BaseURL: address.Scheme + "://" + address.Host, Timeout: cfg.Timeout, MaxResponseBytes: 16 << 20})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{cfg: cfg, client: cfg.Client, host: address.Hostname()}, nil
}

// Name identifies the registered service.
func (p *Provider) Name() string { return p.cfg.Name }

// Chat normalizes a one-shot or SSE completion while preserving event order.
func (p *Provider) Chat(ctx context.Context, input ai.Chat, emit ai.Emit) error {
	if emit == nil {
		return errors.New("ai: event consumer is required")
	}
	request, err := p.request(input)
	if err != nil {
		return err
	}
	metadata := ai.Meta{RequestID: input.RequestID, Endpoint: p.host}
	if metadata.RequestID == "" {
		metadata.RequestID = uuid.New()
	}
	if input.NonStreaming {
		decoded, response, err := httpclient.JSON[chunk](ctx, p.client, request)
		if err != nil {
			return errors.Join(ai.ErrProvider, err)
		}
		state := streamState{meta: metadata, emit: emit, tools: make(map[int]*toolState)}
		state.meta.TraceID = traceID(response.Header)
		if err = state.accept(decoded); err != nil {
			return err
		}
		if !state.finished {
			return ai.ErrIncomplete
		}
		return state.done()
	}
	response, err := p.client.Open(ctx, request)
	if err != nil {
		return errors.Join(ai.ErrProvider, err)
	}
	defer response.Body.Close()
	if response.Status < 200 || response.Status >= 300 {
		return errors.Join(ai.ErrProvider, &httpclient.Error{Code: "UPSTREAM_STATUS", Status: response.Status})
	}
	kind, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if err != nil || kind != "text/event-stream" {
		return errors.New("ai: provider did not return an SSE stream")
	}
	state := streamState{meta: metadata, emit: emit, tools: make(map[int]*toolState)}
	state.meta.TraceID = traceID(response.Header)
	return state.read(response.Body)
}

func traceID(header http.Header) string {
	for _, name := range []string{"X-Request-Id", "X-Ds-Trace-Id", "Request-Id"} {
		if value := header.Get(name); value != "" {
			return value
		}
	}
	return ""
}

func (p *Provider) request(input ai.Chat) (httpclient.Request, error) {
	messages, err := history(input.Messages)
	if err != nil {
		return httpclient.Request{}, err
	}
	model := input.Model
	if model == "" {
		model = p.cfg.DefaultModel
	}
	if input.MaxTokens < 0 || strings.TrimSpace(model) != model || model == "" {
		return httpclient.Request{}, errors.New("ai: invalid model or token limit")
	}
	payload := map[string]any{"model": model, "messages": messages, "stream": !input.NonStreaming}
	if input.MaxTokens > 0 {
		field := "max_tokens"
		if p.cfg.UseCompletionTokenLimit {
			field = "max_completion_tokens"
		}
		payload[field] = input.MaxTokens
	}
	if input.Temperature != nil {
		payload["temperature"] = *input.Temperature
	}
	if p.cfg.IncludeUsage && !input.NonStreaming {
		payload["stream_options"] = map[string]bool{"include_usage": true}
	}
	if len(input.Tools) > 0 {
		tools := make([]map[string]any, 0, len(input.Tools))
		for _, item := range input.Tools {
			if item.Name == "" || !json.Valid(item.Schema) {
				return httpclient.Request{}, errors.New("ai: tool name and JSON schema are required")
			}
			tools = append(tools, map[string]any{"type": "function", "function": map[string]any{
				"name": item.Name, "description": item.Description, "parameters": item.Schema,
			}})
		}
		payload["tools"] = tools
	}
	header := make(http.Header)
	if p.cfg.APIKey != "" {
		header.Set("Authorization", "Bearer "+p.cfg.APIKey)
	}
	if input.RequestID != "" {
		header.Set("X-Client-Request-Id", input.RequestID)
	}
	if !input.NonStreaming {
		header.Set("Accept", "text/event-stream")
	}
	return httpclient.Request{URL: p.cfg.Endpoint, Method: http.MethodPost, Body: payload, Header: header, Timeout: p.cfg.Timeout}, nil
}

func history(input []ai.Message) ([]map[string]any, error) {
	result := make([]map[string]any, 0, len(input))
	for _, item := range input {
		if item.Role != ai.User && item.Role != ai.Assistant && item.Role != ai.System ||
			item.Text != nil && len(item.Blocks) > 0 {
			return nil, errors.New("ai: invalid message role or content")
		}
		message := map[string]any{"role": item.Role}
		if item.Reasoning != "" && item.Role == ai.Assistant {
			message["reasoning_content"] = item.Reasoning
		}
		if item.Text != nil {
			message["content"] = *item.Text
			result = append(result, message)
			continue
		}
		content := make([]map[string]any, 0, len(item.Blocks))
		calls := make([]map[string]any, 0)
		results := make([]map[string]any, 0)
		for _, part := range item.Blocks {
			switch part.Type {
			case "text":
				content = append(content, map[string]any{"type": "text", "text": part.Text})
			case "image":
				if part.MediaType != "image/png" && part.MediaType != "image/jpeg" && part.MediaType != "image/webp" && part.MediaType != "image/gif" {
					return nil, errors.New("ai: unsupported image content type")
				}
				content = append(content, map[string]any{"type": "image_url", "image_url": map[string]string{"url": "data:" + part.MediaType + ";base64," + part.Data}})
			case "tool_use":
				if item.Role != ai.Assistant || part.ID == "" || part.Name == "" || !json.Valid(part.Input) {
					return nil, errors.New("ai: invalid prior tool call")
				}
				calls = append(calls, map[string]any{"id": part.ID, "type": "function", "function": map[string]string{
					"name": part.Name, "arguments": string(part.Input),
				}})
			case "tool_result":
				if part.ToolUseID == "" || !json.Valid(part.Result) {
					return nil, errors.New("ai: invalid tool result")
				}
				text := string(part.Result)
				var plain string
				if json.Unmarshal(part.Result, &plain) == nil {
					text = plain
				}
				results = append(results, map[string]any{"role": "tool", "tool_call_id": part.ToolUseID, "content": text})
			default:
				return nil, errors.New("ai: unsupported rich content block")
			}
		}
		if len(content) > 0 || len(calls) > 0 || len(results) == 0 {
			message["content"] = content
			if len(calls) > 0 {
				message["tool_calls"] = calls
			}
			result = append(result, message)
		}
		result = append(result, results...)
	}
	if len(result) == 0 {
		return nil, errors.New("ai: conversation messages are required")
	}
	return result, nil
}
