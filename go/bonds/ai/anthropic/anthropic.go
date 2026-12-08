// Package anthropic implements the native Anthropic Messages API.
package anthropic

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/internal/sse"
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Config chooses the Anthropic endpoint, model, and transport.
type Config struct {
	APIKey, BaseURL, Model string
	Timeout                time.Duration
	Transport              httpclient.StreamingClient
}

// Provider translates native Anthropic messages into normalized chat events.
type Provider struct {
	cfg  Config
	host string
}

var _ ai.Provider = (*Provider)(nil)

// New resolves the provider using explicit options followed by environment bindings.
func New(cfg Config) (*Provider, error) {
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("ANTHROPIC_API_KEY")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("ANTHROPIC_BASE_URL")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://api.anthropic.com"
	}
	if cfg.Model == "" {
		cfg.Model = "claude-opus-5-5"
	}
	address, err := url.Parse(cfg.BaseURL)
	if err != nil || address.Hostname() == "" || address.User != nil || address.RawQuery != "" || address.Fragment != "" ||
		(address.Scheme != "http" && address.Scheme != "https") || cfg.APIKey == "" {
		return nil, ai.ErrProviderConfig
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 2 * time.Minute
	}
	if cfg.Timeout < 0 {
		return nil, ai.ErrProviderConfig
	}
	if cfg.Transport == nil {
		cfg.Transport, err = nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 16 << 20})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{cfg: cfg, host: address.Hostname()}, nil
}

// Name identifies Anthropic.
func (*Provider) Name() string { return "anthropic" }

// Chat sends the native request and decodes Anthropic's incremental events.
func (p *Provider) Chat(ctx context.Context, input ai.Chat, emit ai.Emit) error {
	if emit == nil {
		return errors.New("ai: event consumer is required")
	}
	if input.RequestID == "" {
		input.RequestID = uuid.New()
	}
	request, err := p.request(input)
	if err != nil {
		return err
	}
	state := stream{emit: emit, tools: make(map[int]*tool), metadata: ai.Meta{RequestID: input.RequestID, Endpoint: p.host}}
	if input.NonStreaming {
		body, reply, err := httpclient.JSON[response](ctx, p.cfg.Transport, request)
		if err != nil {
			var upstream *httpclient.Error
			if errors.As(err, &upstream) {
				input.ReportHTTPRejection(upstream.Status)
			}
			return errors.Join(ai.ErrProvider, err)
		}
		state.metadata.TraceID = reply.Header.Get("Request-Id")
		if err = state.start(body); err != nil {
			return err
		}
		for index, block := range body.Content {
			if err = state.block(index, block); err != nil {
				return err
			}
			if err = state.finishTool(index); err != nil {
				return err
			}
		}
		if body.StopReason == "" {
			return ai.ErrIncomplete
		}
		return state.done()
	}
	reply, err := p.cfg.Transport.Open(ctx, request)
	if err != nil {
		return errors.Join(ai.ErrProvider, err)
	}
	defer reply.Body.Close()
	if reply.Status < 200 || reply.Status >= 300 {
		input.ReportHTTPRejection(reply.Status)
		return errors.Join(ai.ErrProvider, &httpclient.Error{Code: "UPSTREAM_STATUS", Status: reply.Status})
	}
	state.metadata.TraceID = reply.Header.Get("Request-Id")
	return state.read(reply.Body)
}

func (p *Provider) request(input ai.Chat) (httpclient.Request, error) {
	input, err := (ai.Config{DefaultModel: p.cfg.Model, MaxTokens: 4096}).Apply(input)
	if err != nil {
		return httpclient.Request{}, err
	}
	messages := make([]map[string]any, 0, len(input.Messages))
	system := make([]map[string]any, 0)
	if input.System != "" {
		system = append(system, map[string]any{"type": "text", "text": input.System})
	}
	for _, message := range input.Messages {
		if message.Role != ai.User && message.Role != ai.Assistant && message.Role != ai.System ||
			message.Text != nil && len(message.Blocks) > 0 {
			return httpclient.Request{}, errors.New("anthropic: invalid message role or content")
		}
		blocks, err := format(message)
		if err != nil {
			return httpclient.Request{}, err
		}
		if message.Role == ai.System {
			for _, block := range blocks {
				if block["type"] != "text" {
					return httpclient.Request{}, errors.New("anthropic: system blocks must be text")
				}
			}
			system = append(system, blocks...)
		} else {
			messages = append(messages, map[string]any{"role": message.Role, "content": blocks})
		}
	}
	if len(messages) == 0 || input.MaxTokens < 1 {
		return httpclient.Request{}, errors.New("anthropic: conversation and token limit required")
	}
	payload := map[string]any{"model": input.Model, "messages": messages, "max_tokens": input.MaxTokens, "stream": !input.NonStreaming}
	if input.CachePrompt {
		payload["cache_control"] = map[string]string{"type": "ephemeral"}
	}
	if len(system) > 0 {
		if input.CachePrompt {
			system[len(system)-1]["cache_control"] = payload["cache_control"]
		}
		payload["system"] = system
	}
	manualThinking := false
	if input.Thinking != nil {
		if input.Thinking.Effort != "" {
			payload["thinking"] = map[string]string{"type": "adaptive"}
			payload["output_config"] = map[string]string{"effort": input.Thinking.Effort}
		} else {
			if input.Thinking.BudgetTokens < 1 {
				return httpclient.Request{}, errors.New("anthropic: thinking requires a positive token budget")
			}
			payload["thinking"] = map[string]any{"type": "enabled", "budget_tokens": input.Thinking.BudgetTokens}
			manualThinking = true
		}
	} else if input.Temperature != nil {
		payload["temperature"] = *input.Temperature
	}
	if len(input.Tools) > 0 || len(input.ServerTools) > 0 {
		tools := make([]map[string]any, 0, len(input.Tools)+len(input.ServerTools))
		for _, tool := range input.Tools {
			if tool.Name == "" || !json.Valid(tool.Schema) {
				return httpclient.Request{}, errors.New("anthropic: invalid tool schema")
			}
			tools = append(tools, map[string]any{"name": tool.Name, "description": tool.Description, "input_schema": tool.Schema})
		}
		for _, server := range input.ServerTools {
			wire, err := server.WireOptions()
			if err != nil || server.Name == "" {
				return httpclient.Request{}, errors.New("anthropic: server tools require a name and valid options")
			}
			wire["type"], wire["name"] = server.Type, server.Name
			tools = append(tools, wire)
		}
		if input.CachePrompt {
			tools[len(tools)-1]["cache_control"] = payload["cache_control"]
		}
		payload["tools"] = tools
	}
	if choice := input.ToolChoice; choice != nil {
		if err := choice.Validate(input.Tools); err != nil {
			return httpclient.Request{}, err
		}
		if input.Thinking != nil && choice.Mode != ai.ToolAuto {
			return httpclient.Request{}, errors.New("anthropic: thinking requires automatic tool choice")
		}
		mode := string(choice.Mode)
		if choice.Mode == ai.ToolRequired {
			mode = "any"
		}
		wire := map[string]string{"type": mode}
		if choice.Name != "" {
			wire["name"] = choice.Name
		}
		payload["tool_choice"] = wire
	}
	if len(input.Stop) > 0 {
		payload["stop_sequences"] = input.Stop
	}
	if user := input.EndUserID.Value(); user != "" {
		payload["metadata"] = map[string]string{"user_id": user}
	}
	header := make(http.Header)
	header.Set("X-Api-Key", p.cfg.APIKey)
	header.Set("Anthropic-Version", "2023-06-01")
	var features []string
	if manualThinking {
		features = append(features, "interleaved-thinking-2025-05-14")
	}
	if input.Speed == ai.Fast {
		payload["speed"] = ai.Fast
		features = append(features, "fast-mode-2026-02-01")
	}
	if len(features) > 0 {
		header.Set("Anthropic-Beta", strings.Join(features, ","))
	}
	if !input.NonStreaming {
		header.Set("Accept", "text/event-stream")
	}
	return httpclient.Request{URL: strings.TrimRight(p.cfg.BaseURL, "/") + "/v1/messages", Method: http.MethodPost,
		Header: header, Body: payload, Timeout: p.cfg.Timeout}, nil
}

func format(message ai.Message) ([]map[string]any, error) {
	if message.Text != nil {
		return []map[string]any{{"type": "text", "text": *message.Text}}, nil
	}
	out := make([]map[string]any, 0, len(message.Blocks))
	for _, item := range message.Blocks {
		block := map[string]any{"type": item.Type}
		switch item.Type {
		case "text":
			block["text"] = item.Text
		case "image", "document":
			if item.Data == "" || item.MediaType == "" {
				return nil, errors.New("anthropic: omitted attachment bytes or type")
			}
			block["source"] = map[string]string{"type": "base64", "media_type": item.MediaType, "data": item.Data}
		case "tool_use":
			if item.ID == "" || item.Name == "" || !json.Valid(item.Input) {
				return nil, errors.New("anthropic: invalid tool history")
			}
			block["id"], block["name"], block["input"] = item.ID, item.Name, item.Input
		case "tool_result":
			if item.ToolUseID == "" || !json.Valid(item.Result) {
				return nil, errors.New("anthropic: invalid tool output history")
			}
			content := string(item.Result)
			var plain string
			if json.Unmarshal(item.Result, &plain) == nil {
				content = plain
			}
			block["tool_use_id"], block["content"] = item.ToolUseID, content
		default:
			return nil, errors.New("anthropic: unsupported content block")
		}
		out = append(out, block)
	}
	return out, nil
}

type usage struct {
	Input         *int   `json:"input_tokens"`
	Output        *int   `json:"output_tokens"`
	Cached        *int   `json:"cache_read_input_tokens"`
	CacheCreation *int   `json:"cache_creation_input_tokens"`
	Speed         string `json:"speed"`
	Tier          string `json:"service_tier"`
	Server        struct {
		Searches *int `json:"web_search_requests"`
	} `json:"server_tool_use"`
}

type response struct {
	ID, Model  string
	StopReason string `json:"stop_reason"`
	Content    []contentBlock
	Usage      *usage
}

type contentBlock struct {
	Type, Text, Thinking, ID, Name string
	Input                          json.RawMessage
}

type tool struct {
	id, name string
	initial  json.RawMessage
	input    strings.Builder
}

type stream struct {
	metadata ai.Meta
	usage    ai.Usage
	tools    map[int]*tool
	emit     ai.Emit
	finished bool
}

func (s *stream) start(input response) error {
	if input.ID == "" {
		return errors.New("anthropic: missing completion ID")
	}
	if s.metadata.ResponseID != "" && s.metadata.ResponseID != input.ID {
		return ai.ErrIncomplete
	}
	s.metadata.ResponseID, s.metadata.Model = input.ID, input.Model
	return s.meter(input.Usage)
}

func (s *stream) meter(update *usage) error {
	if update == nil {
		return nil
	}
	assign := func(target *int, value *int) {
		if value != nil {
			*target = *value
		}
	}
	assign(&s.usage.InputTokens, update.Input)
	assign(&s.usage.OutputTokens, update.Output)
	assign(&s.usage.CachedTokens, update.Cached)
	assign(&s.usage.CacheCreationTokens, update.CacheCreation)
	assign(&s.usage.WebSearchRequests, update.Server.Searches)
	if update.Speed == "fast" || update.Tier == "fast" {
		s.usage.Speed = "fast"
	}
	if update.Speed == "standard" || update.Tier == "standard" {
		s.usage.Speed = "standard"
	}
	snapshot := s.usage
	return s.emit(ai.Event{Type: "usage", Usage: &snapshot})
}

func (s *stream) block(index int, part contentBlock) error {
	switch part.Type {
	case "text":
		if part.Text != "" {
			return s.emit(ai.Event{Type: "text", Content: part.Text})
		}
	case "thinking":
		if part.Thinking != "" {
			return s.emit(ai.Event{Type: "thinking", Content: part.Thinking})
		}
	case "tool_use":
		if index < 0 || index >= 64 || part.ID == "" || part.Name == "" || s.tools[index] != nil {
			return ai.ErrIncomplete
		}
		s.tools[index] = &tool{id: part.ID, name: part.Name, initial: part.Input}
		return s.emit(ai.Event{Type: "tool_use_start", ID: part.ID, Name: part.Name})
	}
	return s.emit(ai.Event{Type: "keep_alive"})
}

func (s *stream) finishTool(index int) error {
	call := s.tools[index]
	if call == nil {
		return nil
	}
	delete(s.tools, index)
	input := call.initial
	if call.input.Len() > 0 {
		input = json.RawMessage(call.input.String())
	}
	if !json.Valid(input) {
		return ai.ErrIncomplete
	}
	return s.emit(ai.Event{Type: "tool_use", ID: call.id, Name: call.name, Input: input})
}

func (s *stream) read(source io.Reader) error {
	err := sse.Read(source, func(item sse.Entry) (bool, error) {
		if item.Heartbeat || item.Name == "ping" {
			return false, s.emit(ai.Event{Type: "keep_alive"})
		}
		var event struct {
			Type    string
			Index   int
			Message response
			Block   contentBlock `json:"content_block"`
			Usage   *usage
			Delta   struct {
				Type, Text, Thinking string
				PartialJSON          string `json:"partial_json"`
			}
		}
		if err := json.Unmarshal([]byte(item.Data), &event); err != nil {
			return false, errors.New("anthropic: invalid event")
		}
		switch event.Type {
		case "message_start":
			return false, s.start(event.Message)
		case "message_delta":
			return false, s.meter(event.Usage)
		case "content_block_start":
			return false, s.block(event.Index, event.Block)
		case "content_block_delta":
			switch event.Delta.Type {
			case "text_delta":
				return false, s.emit(ai.Event{Type: "text", Content: event.Delta.Text})
			case "thinking_delta":
				return false, s.emit(ai.Event{Type: "thinking", Content: event.Delta.Thinking})
			case "input_json_delta":
				call := s.tools[event.Index]
				if call == nil || call.input.Len()+len(event.Delta.PartialJSON) > 1<<20 {
					return false, ai.ErrIncomplete
				}
				call.input.WriteString(event.Delta.PartialJSON)
				return false, s.emit(ai.Event{Type: "tool_input_delta", ID: call.id, Chars: len(event.Delta.PartialJSON), InputDelta: event.Delta.PartialJSON})
			}
		case "content_block_stop":
			return false, s.finishTool(event.Index)
		case "message_stop":
			s.finished = true
			return true, nil
		case "error":
			return false, ai.ErrProvider
		}
		return false, s.emit(ai.Event{Type: "keep_alive"})
	})
	if err != nil {
		return err
	}
	if !s.finished {
		return ai.ErrIncomplete
	}
	return s.done()
}

func (s *stream) done() error {
	if len(s.tools) > 0 || s.metadata.ResponseID == "" {
		return ai.ErrIncomplete
	}
	return s.emit(ai.Event{Type: "done", Usage: &s.usage, Provider: &s.metadata})
}
