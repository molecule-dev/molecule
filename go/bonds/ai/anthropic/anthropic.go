// Package anthropic implements the native Anthropic Messages API.
package anthropic

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/bonds/ai/internal/retry"
	"github.com/molecule-dev/molecule/go/bonds/ai/internal/sse"
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Config chooses the Anthropic endpoint, model, and transport.
type Config struct {
	APIKey, BaseURL, Model string
	MaxTokens              int
	Timeout                time.Duration
	Transport              httpclient.StreamingClient
	OnRateLimit            func(ai.RateLimitEvent)
}

// Provider translates native Anthropic messages into normalized chat events.
type Provider struct {
	cfg  Config
	host string
}

var _ ai.Provider = (*Provider)(nil)

var errIdentity = errors.New("anthropic: response request identifier mismatch")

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
		// The TypeScript bond's default (@molecule/api-ai-anthropic): the current
		// Opus in the ai-models catalog. Move both in the same change.
		cfg.Model = "claude-opus-5-6"
	}
	address, err := url.Parse(cfg.BaseURL)
	if err != nil || address.Hostname() == "" || address.User != nil || address.RawQuery != "" || address.ForceQuery || address.Fragment != "" ||
		(address.Scheme != "http" && address.Scheme != "https") ||
		cfg.APIKey == "" && strings.EqualFold(strings.TrimSuffix(address.Hostname(), "."), "api.anthropic.com") {
		return nil, ai.ErrProviderConfig
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 5 * time.Minute
	}
	if cfg.MaxTokens == 0 {
		cfg.MaxTokens = 4096
	}
	if cfg.Timeout < 0 || cfg.MaxTokens < 1 {
		return nil, ai.ErrProviderConfig
	}
	if cfg.Transport == nil {
		cfg.Transport, err = nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 16 << 20, RejectRedirects: true})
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
	ctx, cancel := context.WithTimeout(ctx, p.cfg.Timeout)
	defer cancel()
	model := input.Model
	if model == "" {
		model = p.cfg.Model
	}
	const statusOverloaded = 529
	policy := retry.Policy{Provider: p.Name(), Model: model, OnRateLimit: p.cfg.OnRateLimit, OnWait: input.OnProviderWait,
		Statuses: []int{http.StatusTooManyRequests, http.StatusServiceUnavailable, statusOverloaded}}
	state := stream{emit: emit, tools: make(map[int]*tool), serverTools: make(map[int]struct{}), metadata: ai.Meta{RequestID: input.RequestID, Endpoint: p.host}}
	if input.NonStreaming {
		var body response
		var reply httpclient.Response
		err = policy.Run(ctx, func() (int, http.Header, func(), error) {
			var failure error
			body, reply, failure = httpclient.JSON[response](ctx, p.cfg.Transport, request)
			return reply.Status, reply.Header, nil, failure
		})
		if err != nil {
			input.ReportHTTPRejection(reply.Status)
			return errors.Join(ai.ErrProvider, err)
		}
		state.metadata.TraceID = traceID(reply.Header)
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
	var reply httpclient.StreamResponse
	err = policy.Run(ctx, func() (int, http.Header, func(), error) {
		var failure error
		reply, failure = p.cfg.Transport.Open(ctx, request)
		return reply.Status, reply.Header, func() {
			if reply.Body != nil {
				_ = reply.Body.Close()
				reply.Body = nil
			}
		}, failure
	})
	if reply.Body != nil {
		defer reply.Body.Close()
	}
	if err != nil {
		input.ReportHTTPRejection(reply.Status)
		return errors.Join(ai.ErrProvider, err)
	}
	if reply.Status < 200 || reply.Status >= 300 {
		input.ReportHTTPRejection(reply.Status)
		return errors.Join(ai.ErrProvider, &httpclient.Error{Code: "UPSTREAM_STATUS", Status: reply.Status})
	}
	if reply.Body == nil {
		return ai.ErrIncomplete
	}
	state.metadata.TraceID = traceID(reply.Header)
	return state.read(reply.Body)
}

func traceID(header http.Header) string {
	if id := header.Get("Request-Id"); id != "" {
		return id
	}
	return header.Get("X-Request-Id")
}

func (p *Provider) request(input ai.Chat) (httpclient.Request, error) {
	input, err := (ai.Config{DefaultModel: p.cfg.Model, MaxTokens: p.cfg.MaxTokens}).Apply(input)
	if err != nil {
		return httpclient.Request{}, err
	}
	messages := make([]map[string]any, 0, len(input.Messages))
	system := make([]string, 0)
	if input.System != "" {
		system = append(system, input.System)
	}
	for _, message := range input.Messages {
		if message.Role != ai.User && message.Role != ai.Assistant && message.Role != ai.System ||
			message.Text != nil && len(message.Blocks) > 0 {
			return httpclient.Request{}, errors.New("anthropic: invalid message role or content")
		}
		if message.Role == ai.System {
			if message.Text != nil {
				system = append(system, *message.Text)
			}
			for _, block := range message.Blocks {
				if block.Type == "text" {
					system = append(system, block.Text)
				}
			}
			continue
		}
		var content any
		if message.Text != nil {
			content = *message.Text
		} else {
			blocks, err := format(message.Blocks)
			if err != nil {
				return httpclient.Request{}, err
			}
			content = blocks
		}
		messages = append(messages, map[string]any{"role": message.Role, "content": content})
	}
	if len(messages) == 0 || input.MaxTokens < 1 {
		return httpclient.Request{}, errors.New("anthropic: conversation and token limit required")
	}
	payload := make(map[string]any, len(input.ExtraBody)+10)
	for key, value := range input.ExtraBody {
		switch key {
		case "model", "messages", "max_tokens", "stream", "cache_control", "system", "tools", "tool_choice", "metadata", "speed", "thinking",
			"output_config", "temperature", "stop_sequences":
			continue
		}
		if !json.Valid(value) {
			return httpclient.Request{}, errors.New("anthropic: invalid native parameter JSON")
		}
		payload[key] = value
	}
	payload["model"], payload["messages"], payload["max_tokens"], payload["stream"] = input.Model, messages, input.MaxTokens, !input.NonStreaming
	if input.CachePrompt {
		payload["cache_control"] = map[string]string{"type": "ephemeral"}
	}
	if prompt := strings.Join(system, "\n\n"); prompt != "" {
		if input.CachePrompt {
			payload["system"] = []map[string]any{{"type": "text", "text": prompt, "cache_control": payload["cache_control"]}}
		} else {
			payload["system"] = prompt
		}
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
	if choice := input.ToolChoice; choice != nil && choice.Mode != ai.ToolAuto {
		if err := choice.Validate(input.Tools); err != nil {
			return httpclient.Request{}, err
		}
		if input.Thinking != nil {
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
	if p.cfg.APIKey != "" {
		header.Set("X-Api-Key", p.cfg.APIKey)
	}
	if len(input.RequestID) > 128 || strings.ContainsAny(input.RequestID, "\r\n") {
		return httpclient.Request{}, errors.New("anthropic: invalid request identifier")
	}
	header.Set("X-Mol-Request-Id", input.RequestID)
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

func format(blocks []ai.Block) ([]map[string]any, error) {
	out := make([]map[string]any, 0, len(blocks))
	for _, item := range blocks {
		block := map[string]any{"type": item.Type}
		switch item.Type {
		case "text":
			block["text"] = item.Text
		case "image", "document":
			if item.Data == "" || item.MediaType == "" {
				return nil, errors.New("anthropic: omitted attachment bytes or type")
			}
			block["source"] = map[string]string{"type": "base64", "media_type": item.MediaType, "data": item.Data}
		case "audio":
			block["type"], block["text"] = "text", "[Audio attachment ("+item.MediaType+") — not supported by this provider]"
		case "video":
			block["type"], block["text"] = "text", "[Video attachment ("+item.MediaType+") — not supported by this provider]"
		case "tool_use":
			if item.ID == "" || item.Name == "" || !json.Valid(item.Input) {
				return nil, errors.New("anthropic: invalid tool history")
			}
			block["id"], block["name"], block["input"] = toolID(item.ID), item.Name, item.Input
		case "tool_result":
			if item.ToolUseID == "" || !json.Valid(item.Result) {
				return nil, errors.New("anthropic: invalid tool output history")
			}
			var content any = item.Result
			if first := strings.TrimSpace(string(item.Result))[0]; first != '"' && first != '[' {
				content = string(item.Result)
			}
			block["tool_use_id"], block["content"] = toolID(item.ToolUseID), content
		default:
			return nil, errors.New("anthropic: unsupported content block")
		}
		out = append(out, block)
	}
	return out, nil
}

// toolID uses the same UTF-16 FNV-1a mapping for tool calls and their results.
func toolID(id string) string {
	units := utf16.Encode([]rune(id))
	const offset, prime = 0x811c9dc5, 0x01000193
	hash := uint32(offset)
	var normalized strings.Builder
	valid := true
	for _, unit := range units {
		hash = (hash ^ uint32(unit)) * prime
		if unit >= 'a' && unit <= 'z' || unit >= 'A' && unit <= 'Z' || unit >= '0' && unit <= '9' || unit == '_' || unit == '-' {
			normalized.WriteByte(byte(unit))
		} else {
			valid = false
			normalized.WriteByte('_')
		}
	}
	if valid {
		return id
	}
	return fmt.Sprintf("%s_%08x", normalized.String(), hash)
}

type usage struct {
	Input         *int   `json:"input_tokens"`
	Output        *int   `json:"output_tokens"`
	Cached        *int   `json:"cache_read_input_tokens"`
	CacheCreation *int   `json:"cache_creation_input_tokens"`
	Speed         string `json:"speed"`
	Tier          string `json:"service_tier"`
	OutputDetails struct {
		Thinking *int `json:"thinking_tokens"`
	} `json:"output_tokens_details"`
	Server struct {
		Searches *int `json:"web_search_requests"`
	} `json:"server_tool_use"`
}

type response struct {
	ID, Model string
	identity
	StopReason string `json:"stop_reason"`
	Content    []contentBlock
	Usage      *usage
}

type identity struct {
	Snake *string `json:"request_id"`
	Camel *string `json:"requestId"`
}

func (i identity) matches(expected string) bool {
	return (i.Snake == nil || *i.Snake == expected) && (i.Camel == nil || *i.Camel == expected)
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
	metadata    ai.Meta
	serverTools map[int]struct{}
	usage       ai.Usage
	tools       map[int]*tool
	emit        ai.Emit
	finished    bool
}

func (s *stream) start(input response) error {
	if !input.identity.matches(s.metadata.RequestID) {
		return errors.Join(ai.ErrProvider, errIdentity)
	}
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
	assign(&s.usage.ReasoningTokens, update.OutputDetails.Thinking)
	assign(&s.usage.CachedTokens, update.Cached)
	assign(&s.usage.CacheCreationTokens, update.CacheCreation)
	assign(&s.usage.WebSearchRequests, update.Server.Searches)
	speed := update.Speed
	if speed == "" {
		speed = update.Tier
	}
	if speed == "fast" || speed == "standard" {
		s.usage.Speed = speed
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
	case "server_tool_use":
		if index < 0 || index >= 64 || s.tools[index] != nil {
			return ai.ErrIncomplete
		}
		s.serverTools[index] = struct{}{}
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
	delete(s.serverTools, index)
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
			identity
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
		if !event.identity.matches(s.metadata.RequestID) {
			return false, errors.Join(ai.ErrProvider, errIdentity)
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
				if _, ok := s.serverTools[event.Index]; ok {
					return false, s.emit(ai.Event{Type: "keep_alive"})
				}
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
	if len(s.tools) > 0 || len(s.serverTools) > 0 || s.metadata.ResponseID == "" {
		return ai.ErrIncomplete
	}
	return s.emit(ai.Event{Type: "done", Usage: &s.usage, Provider: &s.metadata})
}
