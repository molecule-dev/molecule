// Package google implements the Gemini GenerateContent API.
package google

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/internal/retry"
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
	OnRateLimit            func(ai.RateLimitEvent)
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
		cfg.Model = "gemini-helium"
	}
	address, err := url.Parse(cfg.BaseURL)
	if err != nil || address.Hostname() == "" || address.User != nil || address.RawQuery != "" || address.ForceQuery || address.Fragment != "" ||
		(address.Scheme != "http" && address.Scheme != "https") ||
		cfg.APIKey == "" && strings.EqualFold(strings.TrimSuffix(address.Hostname(), "."), "generativelanguage.googleapis.com") {
		return nil, ai.ErrProviderConfig
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 5 * time.Minute
	}
	if cfg.Timeout < 0 {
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

// Name identifies Google.
func (*Provider) Name() string { return "google" }

// Chat sends one Gemini request and delivers normalized completion events.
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
	policy := retry.Policy{Provider: p.Name(), Model: model, OnRateLimit: p.cfg.OnRateLimit, OnWait: input.OnProviderWait,
		Statuses: []int{http.StatusTooManyRequests, http.StatusInternalServerError, http.StatusServiceUnavailable}}
	metadata := ai.Meta{RequestID: input.RequestID, Endpoint: p.host}
	state := completion{emit: emit, meta: metadata, user: input.EndUserID.Value()}
	if input.NonStreaming {
		var body response
		var reply httpclient.Response
		err := policy.Run(ctx, func() (int, http.Header, func(), error) {
			var failure error
			body, reply, failure = httpclient.JSON[response](ctx, p.cfg.Transport, request)
			return reply.Status, reply.Header, nil, failure
		})
		if err != nil {
			input.ReportHTTPRejection(reply.Status)
			return errors.Join(ai.ErrProvider, err)
		}
		state.meta.TraceID = reply.Header.Get("X-Request-Id")
		if err = state.accept(body); err != nil {
			return err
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
	state.meta.TraceID = reply.Header.Get("X-Request-Id")
	err = sse.Read(reply.Body, func(event sse.Entry) (bool, error) {
		if event.Heartbeat {
			return false, state.emit(ai.Event{Type: "keep_alive"})
		}
		if event.Data == "[DONE]" {
			return true, nil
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

// An allow-list on purpose: an id it does not match only sends no thinking
// block, where a wrong match would fail the whole request. It matches by
// version number, and gemini-helium (the successor of gemini-4-hydrogen) has
// none, so it is named here — otherwise its effort levels were never sent.
var thinkingModel = regexp.MustCompile(`(?i)gemini-2\.5|gemini-[3-9]|gemini-helium|thinking`)
var thoughtSignature = regexp.MustCompile(`^[A-Za-z0-9+/_-]+={0,2}$`)

func (p *Provider) request(input ai.Chat) (httpclient.Request, error) {
	contents, system, err := formatHistory(input.Messages)
	if err != nil {
		return httpclient.Request{}, err
	}
	if len(contents) == 0 || input.MaxTokens < 0 {
		return httpclient.Request{}, errors.New("google ai: conversation and valid token limit required")
	}
	if len(input.RequestID) > 128 || strings.ContainsAny(input.RequestID, "\r\n\x00") {
		return httpclient.Request{}, errors.New("google ai: invalid request identity")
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
	generation := map[string]any{}
	for key, value := range input.ExtraBody {
		if key == "" || strings.TrimSpace(key) != key || !json.Valid(value) {
			return httpclient.Request{}, errors.New("google ai: invalid request option")
		}
		switch key {
		case "contents", "systemInstruction", "tools", "toolConfig":
		case "generationConfig":
			if json.Unmarshal(value, &generation) != nil || generation == nil {
				return httpclient.Request{}, errors.New("google ai: invalid generation options")
			}
		default:
			payload[key] = value
		}
	}
	if input.System != "" {
		system = append([]string{input.System}, system...)
	}
	if instructions := strings.Join(system, "\n\n"); instructions != "" {
		payload["systemInstruction"] = map[string]any{"parts": []map[string]string{{"text": instructions}}}
	}
	if input.MaxTokens > 0 {
		generation["maxOutputTokens"] = input.MaxTokens
	}
	if input.Temperature != nil {
		generation["temperature"] = *input.Temperature
	}
	if input.Thinking != nil && thinkingModel.MatchString(model) {
		thinking := map[string]any{"includeThoughts": true}
		if input.Thinking.Effort != "" {
			thinking["thinkingLevel"] = input.Thinking.Effort
		} else {
			thinking["thinkingBudget"] = input.Thinking.BudgetTokens
		}
		generation["thinkingConfig"] = thinking
	}
	if len(generation) > 0 {
		payload["generationConfig"] = generation
	}
	tools := make([]map[string]any, 0, 2)
	if len(input.Tools) > 0 {
		declarations := make([]map[string]any, 0, len(input.Tools))
		for _, tool := range input.Tools {
			if tool.Name == "" || !json.Valid(tool.Schema) {
				return httpclient.Request{}, errors.New("google ai: invalid tool declaration")
			}
			declarations = append(declarations, map[string]any{"name": tool.Name, "description": tool.Description, "parameters": tool.Schema})
		}
		tools = append(tools, map[string]any{"functionDeclarations": declarations})
	}
	config := map[string]any{}
	if choice := input.ToolChoice; choice != nil && len(input.Tools) > 0 {
		if err := choice.Validate(input.Tools); err != nil {
			return httpclient.Request{}, err
		}
		mode := "ANY"
		if choice.Mode == ai.ToolAuto {
			mode = "AUTO"
		}
		calling := map[string]any{"mode": mode}
		if choice.Mode == ai.ToolNamed {
			calling["allowedFunctionNames"] = []string{choice.Name}
		}
		config["functionCallingConfig"] = calling
	}
	for _, tool := range input.ServerTools {
		if tool.Type == "google_search" {
			tools = append(tools, map[string]any{"google_search": struct{}{}})
			if len(input.Tools) > 0 {
				config["includeServerSideToolInvocations"] = true
			}
			break
		}
	}
	if len(tools) > 0 {
		payload["tools"] = tools
	}
	if len(config) > 0 {
		payload["toolConfig"] = config
	}
	method := ":generateContent"
	var params url.Values
	if !input.NonStreaming {
		method = ":streamGenerateContent"
		params = url.Values{"alt": {"sse"}}
	}
	headers := make(http.Header)
	headers.Set("X-Mol-Request-Id", input.RequestID)
	if p.cfg.APIKey != "" {
		headers.Set("X-Goog-Api-Key", p.cfg.APIKey)
	}
	return httpclient.Request{URL: strings.TrimRight(p.cfg.BaseURL, "/") + "/models/" + url.PathEscape(model) + method,
		Method: http.MethodPost, Query: params, Header: headers, Body: payload, Timeout: p.cfg.Timeout}, nil
}

func formatHistory(messages []ai.Message) ([]map[string]any, []string, error) {
	var contents []map[string]any
	var system []string
	toolNames := make(map[string]string)
	for _, item := range messages {
		for _, block := range item.Blocks {
			if block.Type == "tool_use" {
				toolNames[block.ID] = block.Name
			}
		}
	}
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
			if item.Role == ai.System {
				if block.Type == "text" {
					system = append(system, block.Text)
				}
				continue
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
				part["functionCall"] = map[string]any{"name": block.Name, "args": block.Input}
				signature := block.Signature
				if !thoughtSignature.MatchString(signature) {
					signature = "skip_thought_signature_validator"
				}
				part["thoughtSignature"] = signature
			case "tool_result":
				name := toolNames[block.ToolUseID]
				if name == "" {
					name = block.ToolUseID
				}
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
				part["functionResponse"] = map[string]any{"name": name, "response": value}
			default:
				return nil, nil, errors.New("google ai: unsupported content")
			}
			parts = append(parts, part)
		}
		if item.Role == ai.System {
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
	User       string `json:"user"`
	Error      json.RawMessage
	Candidates []struct {
		FinishReason string
		Grounding    struct {
			Queries []string `json:"webSearchQueries"`
		} `json:"groundingMetadata"`
		Content struct {
			Parts []struct {
				Text             string
				Thought          bool
				ThoughtSignature string
				Function         *struct {
					ID, Name string
					Args     json.RawMessage
				} `json:"functionCall"`
				ServerTool *struct {
					ToolType string
					Args     struct{ Queries []json.RawMessage }
				} `json:"toolCall"`
			}
		}
	}
	Usage *struct {
		PromptTokenCount        *int
		CandidatesTokenCount    *int
		ThoughtsTokenCount      *int
		CachedContentTokenCount *int
	} `json:"usageMetadata"`
}

type completion struct {
	meta                                       ai.Meta
	usage                                      ai.Usage
	emit                                       ai.Emit
	finished                                   bool
	toolIndex                                  int
	user                                       string
	promptTokens, candidates, thoughts, cached int
	groundedQueries, invokedQueries            int
}

func (s *completion) accept(response response) error {
	if len(response.Error) > 0 && string(response.Error) != "null" || s.user != "" && response.User != "" && s.user != response.User {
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
	priorQueries := max(s.groundedQueries, s.invokedQueries)
	if len(response.Candidates) > 0 {
		candidate := response.Candidates[0]
		s.groundedQueries = max(s.groundedQueries, len(candidate.Grounding.Queries))
		if candidate.FinishReason != "" {
			switch candidate.FinishReason {
			case "STOP", "MAX_TOKENS":
				s.finished = true
			default:
				return ai.ErrProvider
			}
		}
		for _, part := range candidate.Content.Parts {
			if call := part.ServerTool; call != nil && call.ToolType == "GOOGLE_SEARCH_WEB" {
				if call.Args.Queries == nil {
					s.invokedQueries++
				} else {
					s.invokedQueries += len(call.Args.Queries)
				}
			}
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
				if len(call.Args) == 0 || string(call.Args) == "null" {
					call.Args = json.RawMessage(`{}`)
				}
				if call.Name == "" || !json.Valid(call.Args) {
					return ai.ErrIncomplete
				}
				ref := call.ID
				if ref == "" {
					s.toolIndex++
					ref = s.meta.RequestID + "-tool-" + strconv.Itoa(s.toolIndex)
				}
				if err := emit(ai.Event{Type: "tool_use_start", ID: ref, Name: call.Name}); err != nil {
					return err
				}
				if err := emit(ai.Event{Type: "tool_use", ID: ref, Name: call.Name, Input: call.Args, Signature: part.ThoughtSignature}); err != nil {
					return err
				}
			}
		}
	}
	if response.Usage != nil {
		now := response.Usage
		for _, counter := range []struct{ source, target *int }{
			{now.PromptTokenCount, &s.promptTokens}, {now.CandidatesTokenCount, &s.candidates},
			{now.ThoughtsTokenCount, &s.thoughts}, {now.CachedContentTokenCount, &s.cached},
		} {
			if counter.source != nil {
				*counter.target = max(0, *counter.source)
			}
		}
	}
	queries := max(s.groundedQueries, s.invokedQueries)
	if response.Usage != nil || queries > priorQueries {
		if s.thoughts > math.MaxInt-s.candidates {
			return ai.ErrProvider
		}
		s.usage = ai.Usage{InputTokens: ai.UncachedInputTokens(s.promptTokens, s.cached, 0), OutputTokens: s.candidates + s.thoughts,
			ReasoningTokens: s.thoughts, CachedTokens: s.cached, WebSearchRequests: queries}
		if s.thoughts > 0 {
			s.usage.MeteredOutputTokens = new(s.candidates)
		}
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
