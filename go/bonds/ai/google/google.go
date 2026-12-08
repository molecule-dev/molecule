// Package google implements the Gemini GenerateContent API.
package google

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/internal/sse"
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Config chooses the Gemini API endpoint, credentials, and default model.
type Config struct {
	APIKey, BaseURL, Model string
	Timeout                time.Duration
	Transport              httpclient.StreamingClient
}

// Provider normalizes native Gemini requests and streaming responses.
type Provider struct {
	cfg  Config
	host string
}

var _ ai.Provider = (*Provider)(nil)

// New resolves explicit configuration before environment defaults.
func New(cfg Config) (*Provider, error) {
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("GOOGLE_AI_API_KEY")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("GOOGLE_AI_BASE_URL")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://generativelanguage.googleapis.com/v1beta"
	}
	if cfg.Model == "" {
		cfg.Model = os.Getenv("GOOGLE_AI_MODEL")
	}
	if cfg.Model == "" {
		cfg.Model = "gemini-4-hydrogen"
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

// Name identifies Google.
func (*Provider) Name() string { return "google" }

// Chat sends one Gemini request and delivers normalized completion events.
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
	state := completion{emit: emit, meta: metadata}
	if input.NonStreaming {
		body, reply, err := httpclient.JSON[response](ctx, p.cfg.Transport, request)
		if err != nil {
			return errors.Join(ai.ErrProvider, err)
		}
		state.meta.TraceID = reply.Header.Get("X-Request-Id")
		if err = state.accept(body); err != nil {
			return err
		}
		return state.done()
	}
	reply, err := p.cfg.Transport.Open(ctx, request)
	if err != nil {
		return errors.Join(ai.ErrProvider, err)
	}
	defer reply.Body.Close()
	if reply.Status < 200 || reply.Status >= 300 {
		return errors.Join(ai.ErrProvider, &httpclient.Error{Code: "UPSTREAM_STATUS", Status: reply.Status})
	}
	state.meta.TraceID = reply.Header.Get("X-Request-Id")
	err = sse.Read(reply.Body, func(event sse.Entry) (bool, error) {
		if event.Heartbeat {
			return false, state.emit(ai.Event{Type: "keep_alive"})
		}
		var payload response
		if err := json.Unmarshal([]byte(event.Data), &payload); err != nil {
			return false, errors.New("google ai: invalid response event")
		}
		return false, state.accept(payload)
	})
	if err != nil {
		return err
	}
	return state.done()
}

func (p *Provider) request(input ai.Chat) (httpclient.Request, error) {
	contents, system, err := formatHistory(input.Messages)
	if err != nil {
		return httpclient.Request{}, err
	}
	if len(contents) == 0 || input.MaxTokens < 0 {
		return httpclient.Request{}, errors.New("google ai: conversation and valid token limit required")
	}
	model := input.Model
	if model == "" {
		model = p.cfg.Model
	}
	model = strings.TrimPrefix(model, "models/")
	if model == "" || strings.ContainsAny(model, "/:?#\x00\r\n") {
		return httpclient.Request{}, errors.New("google ai: invalid model")
	}
	payload := map[string]any{"contents": contents}
	if len(system) > 0 {
		payload["systemInstruction"] = map[string]any{"parts": system}
	}
	generation := map[string]any{}
	if input.MaxTokens > 0 {
		generation["maxOutputTokens"] = input.MaxTokens
	}
	if input.Temperature != nil {
		generation["temperature"] = *input.Temperature
	}
	if len(generation) > 0 {
		payload["generationConfig"] = generation
	}
	if len(input.Tools) > 0 {
		tools := make([]map[string]any, 0, len(input.Tools))
		for _, tool := range input.Tools {
			if tool.Name == "" || !json.Valid(tool.Schema) {
				return httpclient.Request{}, errors.New("google ai: invalid tool declaration")
			}
			tools = append(tools, map[string]any{"name": tool.Name, "description": tool.Description, "parametersJsonSchema": tool.Schema})
		}
		payload["tools"] = []map[string]any{{"functionDeclarations": tools}}
	}
	method := ":generateContent"
	var params url.Values
	if !input.NonStreaming {
		method = ":streamGenerateContent"
		params = url.Values{"alt": {"sse"}}
	}
	headers := make(http.Header)
	headers.Set("X-Goog-Api-Key", p.cfg.APIKey)
	return httpclient.Request{URL: strings.TrimRight(p.cfg.BaseURL, "/") + "/models/" + url.PathEscape(model) + method,
		Method: http.MethodPost, Query: params, Header: headers, Body: payload, Timeout: p.cfg.Timeout}, nil
}

func formatHistory(messages []ai.Message) ([]map[string]any, []map[string]any, error) {
	var contents, system []map[string]any
	toolNames := make(map[string]string)
	for _, item := range messages {
		if item.Role != ai.User && item.Role != ai.Assistant && item.Role != ai.System ||
			item.Text != nil && len(item.Blocks) > 0 {
			return nil, nil, errors.New("google ai: invalid message role or content")
		}
		if item.Text != nil {
			item.Blocks = []ai.Block{{Type: "text", Text: *item.Text}}
		}
		parts := make([]map[string]any, 0, len(item.Blocks))
		for _, block := range item.Blocks {
			if item.Role == ai.System && block.Type != "text" {
				return nil, nil, errors.New("google ai: system message must be text")
			}
			part := map[string]any{}
			switch block.Type {
			case "text":
				part["text"] = block.Text
			case "image", "document", "audio", "video":
				if block.Data == "" || block.MediaType == "" {
					return nil, nil, errors.New("google ai: malformed attachment")
				}
				part["inlineData"] = map[string]string{"mimeType": block.MediaType, "data": block.Data}
			case "tool_use":
				if block.ID == "" || block.Name == "" || !json.Valid(block.Input) {
					return nil, nil, errors.New("google ai: malformed tool call")
				}
				toolNames[block.ID] = block.Name
				part["functionCall"] = map[string]any{"id": block.ID, "name": block.Name, "args": block.Input}
				if block.Signature != "" {
					part["thoughtSignature"] = block.Signature
				}
			case "tool_result":
				name := toolNames[block.ToolUseID]
				if name == "" || !json.Valid(block.Result) {
					return nil, nil, errors.New("google ai: malformed tool result")
				}
				var value any
				if err := json.Unmarshal(block.Result, &value); err != nil {
					return nil, nil, errors.New("google ai: invalid output JSON")
				}
				if _, object := value.(map[string]any); !object {
					value = map[string]any{"result": value}
				}
				part["functionResponse"] = map[string]any{"id": block.ToolUseID, "name": name, "response": value}
			default:
				return nil, nil, errors.New("google ai: unsupported content")
			}
			parts = append(parts, part)
		}
		if item.Role == ai.System {
			system = append(system, parts...)
			continue
		}
		role := "user"
		if item.Role == ai.Assistant {
			role = "model"
		}
		contents = append(contents, map[string]any{"role": role, "parts": parts})
	}
	return contents, system, nil
}

type response struct {
	ID         string `json:"responseId"`
	Model      string `json:"modelVersion"`
	Error      json.RawMessage
	Candidates []struct {
		FinishReason string
		Content      struct {
			Parts []struct {
				Text             string
				Thought          bool
				ThoughtSignature string
				Function         *struct {
					ID, Name string
					Args     json.RawMessage
				} `json:"functionCall"`
			}
		}
	}
	Usage *struct {
		PromptTokenCount        int
		CandidatesTokenCount    int
		ThoughtsTokenCount      int
		CachedContentTokenCount int
	} `json:"usageMetadata"`
}

type completion struct {
	meta      ai.Meta
	usage     ai.Usage
	emit      ai.Emit
	finished  bool
	toolIndex int
}

func (s *completion) accept(response response) error {
	if len(response.Error) > 0 && string(response.Error) != "null" {
		return ai.ErrProvider
	}
	if response.ID != "" {
		if s.meta.ResponseID != "" && s.meta.ResponseID != response.ID {
			return ai.ErrIncomplete
		}
		s.meta.ResponseID = response.ID
	}
	if response.Model != "" {
		s.meta.Model = response.Model
	}
	emitted := false
	emit := func(event ai.Event) error { emitted = true; return s.emit(event) }
	if len(response.Candidates) > 0 {
		candidate := response.Candidates[0]
		if candidate.FinishReason != "" {
			switch candidate.FinishReason {
			case "STOP", "MAX_TOKENS":
				s.finished = true
			default:
				return ai.ErrProvider
			}
		}
		for _, part := range candidate.Content.Parts {
			if part.Text != "" {
				kind := "text"
				if part.Thought {
					kind = "thinking"
				}
				if err := emit(ai.Event{Type: kind, Content: part.Text}); err != nil {
					return err
				}
			}
			if part.Function != nil {
				call := part.Function
				if call.Name == "" || !json.Valid(call.Args) {
					return ai.ErrIncomplete
				}
				ref := call.ID
				if ref == "" {
					s.toolIndex++
					ref = s.meta.RequestID + "-tool-" + strconv.Itoa(s.toolIndex)
				}
				if err := emit(ai.Event{Type: "tool_use", ID: ref, Name: call.Name, Input: call.Args, Signature: part.ThoughtSignature}); err != nil {
					return err
				}
			}
		}
	}
	if response.Usage != nil {
		now := response.Usage
		s.usage = ai.Usage{InputTokens: ai.UncachedInputTokens(now.PromptTokenCount, now.CachedContentTokenCount, 0),
			OutputTokens:    now.CandidatesTokenCount + now.ThoughtsTokenCount,
			ReasoningTokens: now.ThoughtsTokenCount, CachedTokens: now.CachedContentTokenCount}
		snapshot := s.usage
		if err := emit(ai.Event{Type: "usage", Usage: &snapshot}); err != nil {
			return err
		}
	}
	if !emitted {
		return s.emit(ai.Event{Type: "keep_alive"})
	}
	return nil
}

func (s *completion) done() error {
	if !s.finished {
		return ai.ErrIncomplete
	}
	return s.emit(ai.Event{Type: "done", Usage: &s.usage, Provider: &s.meta})
}
