// Package opencompat implements OpenAI-compatible chat and Responses protocols.
package opencompat

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"maps"
	"mime"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// API selects the wire protocol of a configured endpoint.
type API string

const (
	ChatCompletions API = "chat-completions"
	Responses       API = "responses"
)

// Config chooses the provider's endpoint and model options.
type Config struct {
	Name, Endpoint, DefaultModel string
	APIKey                       string `json:"-"`
	API                          API
	MaxTokens                    int
	AllowAnonymous               bool
	IncludeUsage                 bool
	UseCompletionTokenLimit      bool
	// DisableServerTools supports Zhipu model rehosts that accept only function tools.
	DisableServerTools bool
	// WaitForCredit retries DeepSeek account-balance rejections with a cancelable caller context.
	WaitForCredit  bool
	ModelAliases   map[string]string
	QuotaSemantics QuotaSemantics
	Retry          RetryPolicy
	OnRateLimit    func(ai.RateLimitEvent)
	StreamTimeouts StreamTimeouts
	OnStreamStall  func(ai.StreamStallEvent)
	Timeout        time.Duration
	Client         httpclient.StreamingClient `json:"-"`
	localContract  bool
	chatPath       string
}

// Provider implements one OpenAI-compatible chat endpoint.
type Provider struct {
	cfg            Config
	client         httpclient.StreamingClient
	host           string
	nativeDeepSeek bool
	toolResponses  string
}

var _ ai.Provider = (*Provider)(nil)

// New validates an endpoint and assembles the transport.
func New(cfg Config) (*Provider, error) {
	address, err := url.Parse(cfg.Endpoint)
	if err != nil || address.Hostname() == "" || address.User != nil || address.RawQuery != "" || address.ForceQuery || address.Fragment != "" ||
		(address.Scheme != "http" && address.Scheme != "https") || cfg.Name == "" || cfg.DefaultModel == "" ||
		cfg.WaitForCredit && cfg.Name != "deepseek" {
		return nil, ai.ErrProviderConfig
	}
	if cfg.APIKey == "" && !cfg.AllowAnonymous {
		return nil, missingProfileKey(cfg.Name)
	}
	if cfg.API == "" {
		cfg.API = ChatCompletions
	}
	if cfg.API != ChatCompletions && (cfg.API != Responses || cfg.localContract) || cfg.MaxTokens < 0 {
		return nil, ai.ErrProviderConfig
	}
	if vendorChatConventions(cfg.Name) {
		cfg.UseCompletionTokenLimit = cfg.Name != "deepseek"
		if cfg.MaxTokens == 0 {
			cfg.MaxTokens = 4096
		}
	}
	if cfg.Name == "minimax" || cfg.Name == "alibaba" || cfg.Name == "moonshot" {
		cfg.IncludeUsage = true
	}
	if cfg.QuotaSemantics == "" {
		cfg.QuotaSemantics = RetryableQuota
		host := strings.ToLower(strings.TrimSuffix(address.Hostname(), "."))
		if cfg.Name == "openai" && (openAIHost(host) || strings.HasSuffix(host, ".openai.azure.com")) {
			cfg.QuotaSemantics = OpenAIQuota
		}
		if cfg.Name == "moonshot" {
			cfg.QuotaSemantics = MoonshotQuota
		}
		if cfg.Name == "alibaba" {
			cfg.QuotaSemantics = AlibabaQuota
		}
		if cfg.Name == "zhipu" {
			cfg.QuotaSemantics = ZhipuQuota
		}
	}
	switch cfg.QuotaSemantics {
	case OpenAIQuota, MoonshotQuota, AlibabaQuota, ZhipuQuota, RetryableQuota:
	default:
		return nil, ai.ErrProviderConfig
	}
	if cfg.API == Responses {
		if _, err := hostedwire.BaseURL(cfg.Endpoint); err != nil {
			return nil, ai.ErrProviderConfig
		}
		if cfg.MaxTokens == 0 {
			cfg.MaxTokens = 4096
		}
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 2 * time.Minute
	}
	if cfg.Timeout < 0 || cfg.StreamTimeouts.FirstContent < 0 || cfg.StreamTimeouts.BetweenChunks < 0 {
		return nil, ai.ErrProviderConfig
	}
	cfg.Retry, err = cfg.Retry.withDefaults(cfg.Name == "moonshot")
	if err != nil {
		return nil, err
	}
	if cfg.Client == nil {
		cfg.Client, err = nethttp.New(nethttp.Config{BaseURL: address.Scheme + "://" + address.Host,
			Timeout: cfg.Timeout, MaxResponseBytes: 16 << 20, RejectRedirects: cfg.API == Responses || cfg.localContract || vendorChatConventions(cfg.Name)})
		if err != nil {
			return nil, err
		}
	}
	cfg.ModelAliases = maps.Clone(cfg.ModelAliases)
	nativeDeepSeek := cfg.API == ChatCompletions && cfg.Name == "deepseek" && address.Scheme == "https" && strings.EqualFold(address.Hostname(), "api.deepseek.com") &&
		(address.Port() == "" || address.Port() == "443") && (address.EscapedPath() == "/chat/completions" || address.EscapedPath() == "/v1/chat/completions")
	return &Provider{cfg: cfg, client: cfg.Client, host: address.Hostname(), nativeDeepSeek: nativeDeepSeek,
		toolResponses: toolResponsesEndpoint(cfg, address)}, nil
}

func usesToolResponses(name string) bool {
	switch name {
	case "moonshot", "xai", "alibaba", "minimax":
		return true
	default:
		return false
	}
}

func vendorChatConventions(name string) bool {
	return name == "deepseek" || name == "zhipu" || usesToolResponses(name)
}

func toolResponsesEndpoint(config Config, endpoint *url.URL) string {
	name := config.Name
	if endpoint.Scheme != "https" || endpoint.Port() != "" && endpoint.Port() != "443" {
		return ""
	}
	host := strings.ToLower(strings.TrimSuffix(endpoint.Hostname(), "."))
	path := "/v1/responses"
	switch name {
	case "moonshot", "minimax", "alibaba":
		if !canUseToolResponsesHost(name, host) {
			return ""
		}
		chatPath := config.chatPath
		if chatPath == "" {
			chatPath = "/v1/chat/completions"
		}
		if prefix, found := strings.CutSuffix(endpoint.EscapedPath(), chatPath); found {
			address := *endpoint
			address.RawPath = prefix + path
			address.Path, _ = url.PathUnescape(address.RawPath)
			return address.String()
		}
		if name == "alibaba" {
			return ""
		}
	case "xai":
		const completionsPath = "/v1/chat/completions"
		if !canUseToolResponsesHost(name, host) || !strings.HasSuffix(endpoint.Path, completionsPath) {
			return ""
		}
		path = strings.TrimSuffix(endpoint.Path, completionsPath) + path
	default:
		return ""
	}
	return (&url.URL{Scheme: "https", Host: endpoint.Host, Path: path}).String()
}

func canUseToolResponsesHost(name, host string) bool {
	switch name {
	case "xai":
		return host == "api.x.ai"
	case "moonshot":
		return host == "api.moonshot.ai" || host == "api.moonshot.cn"
	case "minimax":
		return host == "api.minimax.io" || host == "api.minimaxi.com"
	case "alibaba":
		switch host {
		case "dashscope.aliyuncs.com", "cn-hongkong.dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "dashscope-us.aliyuncs.com":
			return true
		}
		return strings.HasSuffix(host, ".maas.aliyuncs.com")
	default:
		return false
	}
}

// Name identifies the registered service.
func (p *Provider) Name() string { return p.cfg.Name }

func (Config) String() string        { return "OpenAI-compatible chat configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "OpenAI-compatible chat provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) upstreamModel(catalogModel string) string {
	if upstream, found := p.cfg.ModelAliases[catalogModel]; found {
		return upstream
	}
	return catalogModel
}

// EstimateImageInputTokens uses DeepSeek's documented per-image limit only
// for its own supported endpoint, models, and media types.
func (p *Provider) EstimateImageInputTokens(image ai.ImageInputSize) (int, bool) {
	if !p.nativeDeepSeek {
		return 0, false
	}
	switch p.upstreamModel(image.Model) {
	case "deepseek-flash", "deepseek-v4-flash-vision-exp":
	default:
		return 0, false
	}
	switch strings.ToLower(image.MediaType) {
	case "image/jpeg", "image/png", "image/gif", "image/webp":
		return 1024, true
	default:
		return 0, false
	}
}

// Chat normalizes a one-shot or SSE completion while preserving event order.
func (p *Provider) Chat(ctx context.Context, input ai.Chat, emit ai.Emit) error {
	if emit == nil {
		return errors.New("ai: event consumer is required")
	}
	if p.cfg.Retry.UntilAborted && ctx.Done() == nil {
		return errors.New("ai: Moonshot unlimited retries require a cancelable context")
	}
	if usesToolResponses(p.cfg.Name) && p.cfg.API == ChatCompletions && len(input.ServerTools) > 0 {
		if p.toolResponses == "" {
			slog.Warn("AI server tools are unavailable on this endpoint", "provider", p.cfg.Name)
			input.ServerTools = nil
		} else {
			active := *p
			active.cfg.API, active.cfg.Endpoint = Responses, p.toolResponses
			p = &active
		}
	}
	if p.cfg.Name == "zhipu" && p.cfg.DisableServerTools {
		input.ServerTools = nil
	}
	if input.RequestID == "" {
		input.RequestID = uuid.New()
	}
	input, err := (ai.Config{DefaultModel: p.cfg.DefaultModel, MaxTokens: p.cfg.MaxTokens}).Apply(input)
	if err != nil {
		return err
	}
	model := p.upstreamModel(input.Model)
	request, err := p.request(input, model)
	if err != nil {
		return err
	}
	if p.cfg.WaitForCredit && ctx.Done() == nil {
		active := *p
		active.cfg.WaitForCredit = false
		p = &active
	}
	if !p.cfg.Retry.UntilAborted && p.cfg.Name != "deepseek" {
		bounded, cancel := context.WithTimeout(ctx, p.cfg.Timeout)
		defer cancel()
		ctx = bounded
	}
	if p.cfg.localContract && p.cfg.API == ChatCompletions {
		return p.chatLocal(ctx, input, model, request, emit)
	}
	metadata := ai.Meta{RequestID: input.RequestID, Endpoint: p.host}
	if input.NonStreaming {
		var decoded json.RawMessage
		var response httpclient.Response
		err := p.retry(ctx, input, model, func() (int, http.Header, func(), error) {
			value, reply, err := httpclient.JSON[json.RawMessage](ctx, p.client, request)
			decoded, response = value, reply
			if p.quotaStatus(reply.Status) && p.quotaExhausted(reply.Body) {
				err = errors.Join(ErrQuotaExhausted, &httpclient.Error{Code: "UPSTREAM_STATUS", Status: reply.Status})
			}
			return reply.Status, reply.Header, nil, err
		})
		if disambiguatesBadRequest(p.cfg.Name) && response.Status == http.StatusBadRequest {
			return emitVendorBadRequest(ctx, p.cfg.Name, input, response.Body, emit)
		}
		if err != nil {
			var upstream *httpclient.Error
			if errors.As(err, &upstream) {
				input.ReportHTTPRejection(upstream.Status)
			}
			return errors.Join(ai.ErrProvider, err)
		}
		metadata.TraceID = traceID(response.Header)
		return p.complete(decoded, input, model, metadata, emit)
	}
	for attempt := 1; ; attempt++ {
		stall, err := p.streamAttempt(ctx, input, model, request, metadata, emit)
		if stall == nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if p.cfg.Name == "deepseek" {
			stall.Attempt = attempt
			stall.WillRetry = stall.Phase == ai.BeforeContent && attempt == 1
		}
		ai.ReportStreamStall(p.cfg.OnStreamStall, *stall)
		if !stall.WillRetry {
			return errors.Join(ai.ErrStreamStalled, err)
		}
	}
}

func (p *Provider) streamAttempt(ctx context.Context, input ai.Chat, model string, request httpclient.Request, metadata ai.Meta,
	emit ai.Emit,
) (stall *ai.StreamStallEvent, result error) {
	streamContext, cancelStream := context.WithCancelCause(ctx)
	defer cancelStream(nil)
	var response httpclient.StreamResponse
	var watch *streamWatch
	defer func() {
		if watch != nil {
			stall = watch.finish()
		}
	}()
	bounds := p.cfg.StreamTimeouts
	attempts := 0
	err := p.retry(streamContext, input, model, func() (int, http.Header, func(), error) {
		attempts++
		if p.cfg.Name == "deepseek" && bounds != (StreamTimeouts{}) {
			watch = newStreamWatch(bounds, cancelStream, ai.StreamStallEvent{Provider: p.cfg.Name, Model: model, Phase: ai.BeforeContent})
		}
		reply, err := p.client.Open(streamContext, request)
		response = reply
		if watch != nil && reply.Status != 0 && (reply.Status < 200 || reply.Status >= 300) {
			watch.finish()
			watch = nil
		}
		if p.quotaStatus(reply.Status) && reply.Body != nil {
			payload, readErr := io.ReadAll(io.LimitReader(reply.Body, maxQuotaBody+1))
			if readErr == nil && p.quotaExhausted(payload) {
				err = errors.Join(ErrQuotaExhausted, &httpclient.Error{Code: "UPSTREAM_STATUS", Status: reply.Status})
			}
		}
		return reply.Status, reply.Header, func() {
			if reply.Body != nil {
				_ = reply.Body.Close()
			}
		}, err
	})
	if response.Body != nil {
		defer response.Body.Close()
	}
	if disambiguatesBadRequest(p.cfg.Name) && response.Status == http.StatusBadRequest {
		var body []byte
		if response.Body != nil {
			body, _ = io.ReadAll(io.LimitReader(response.Body, maxVendorErrorBody+1))
		}
		return nil, emitVendorBadRequest(streamContext, p.cfg.Name, input, body, emit)
	}
	if err != nil {
		var upstream *httpclient.Error
		if errors.As(err, &upstream) {
			input.ReportHTTPRejection(upstream.Status)
		}
		return nil, errors.Join(ai.ErrProvider, err)
	}
	if response.Status < 200 || response.Status >= 300 {
		input.ReportHTTPRejection(response.Status)
		return nil, errors.Join(ai.ErrProvider, &httpclient.Error{Code: "UPSTREAM_STATUS", Status: response.Status})
	}
	kind, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if err != nil || kind != "text/event-stream" || response.Body == nil {
		return nil, errors.New("ai: provider did not return an SSE stream")
	}
	metadata.TraceID = traceID(response.Header)
	consumer := emit
	if watch == nil && bounds != (StreamTimeouts{}) {
		watch = newStreamWatch(bounds, cancelStream, ai.StreamStallEvent{
			Provider: p.cfg.Name, Model: model, Attempt: attempts, Phase: ai.BeforeContent,
		})
	}
	if watch != nil {
		consumer = func(event ai.Event) error { return watch.deliver(event, emit) }
	}
	if p.cfg.API == Responses {
		state := newResponsesState(input, model, metadata, consumer, p.cfg.Name)
		err = state.read(response.Body)
	} else {
		state := p.chatStream(input, metadata, consumer)
		err = state.read(response.Body)
	}
	return nil, err
}

func (p *Provider) complete(decoded json.RawMessage, input ai.Chat, model string, metadata ai.Meta, emit ai.Emit) error {
	if p.cfg.API == Responses {
		var response responsesEnvelope
		if json.Unmarshal(decoded, &response) != nil {
			return ai.ErrProvider
		}
		state := newResponsesState(input, model, metadata, emit, p.cfg.Name)
		return state.complete(response)
	}
	var response chunk
	if json.Unmarshal(decoded, &response) != nil {
		return ai.ErrProvider
	}
	state := p.chatStream(input, metadata, emit)
	if err := state.accept(response); err != nil {
		return err
	}
	if !state.finished {
		return ai.ErrIncomplete
	}
	return state.done()
}

func traceID(header http.Header) string {
	for _, name := range []string{"X-Request-Id", "X-Ds-Trace-Id", "Request-Id"} {
		if value := header.Get(name); value != "" {
			return value
		}
	}
	return ""
}

func (p *Provider) chatStream(input ai.Chat, meta ai.Meta, emit ai.Emit) streamState {
	conventions := vendorChatConventions(p.cfg.Name)
	return streamState{meta: meta, emit: emit, tools: make(map[int]*toolState), reasoningFirst: conventions,
		checkIdentity: conventions, alibaba: p.cfg.Name == "alibaba", deepSeek: p.cfg.Name == "deepseek",
		zhipu: p.cfg.Name == "zhipu", xai: p.cfg.Name == "xai", minimax: p.cfg.Name == "minimax",
		moonshot: p.cfg.Name == "moonshot", user: input.EndUserID.Value()}
}

func (p *Provider) request(input ai.Chat, model string) (httpclient.Request, error) {
	if input.MaxTokens < 0 || strings.TrimSpace(model) != model || model == "" {
		return httpclient.Request{}, errors.New("ai: invalid model or token limit")
	}
	if len(input.RequestID) > 128 || strings.ContainsAny(input.RequestID, "\r\n\x00") {
		return httpclient.Request{}, errors.New("ai: invalid request identity")
	}
	line := miniMaxText
	if p.cfg.Name == "minimax" {
		var err error
		line, err = miniMaxModelLine(input.Model)
		if err != nil {
			return httpclient.Request{}, err
		}
	}
	if p.cfg.API == Responses {
		body, err := responsesBody(input, model, p.cfg.Name)
		if err != nil {
			return httpclient.Request{}, err
		}
		return p.postRequest(input, body), nil
	}
	moonshot := p.cfg.Name == "moonshot"
	messages, err := p.history(input.Messages, line, input.Thinking != nil)
	if err != nil {
		return httpclient.Request{}, err
	}
	if input.System != "" {
		var content any = input.System
		if input.CachePrompt && (p.cfg.Name == "alibaba" || p.cfg.Name == "minimax") {
			content = []map[string]any{{"type": "text", "text": input.System, "cache_control": map[string]string{"type": "ephemeral"}}}
		}
		messages = append([]map[string]any{{"role": ai.System, "content": content}}, messages...)
	}
	payload := make(map[string]any, len(input.ExtraBody)+8)
	for key, value := range input.ExtraBody {
		switch strings.ToLower(key) {
		case "model", "messages", "stream", "tools", "tool_choice", "stop", "user", "max_tokens", "max_completion_tokens", "stream_options":
			continue
		}
		if key == "" || strings.TrimSpace(key) != key || !json.Valid(value) {
			return httpclient.Request{}, errors.New("ai: invalid provider request extension")
		}
		payload[key] = value
	}
	payload["model"], payload["messages"], payload["stream"] = model, messages, !input.NonStreaming
	if p.cfg.Name == "zhipu" && (strings.EqualFold(p.host, "api.z.ai") || strings.EqualFold(p.host, "open.bigmodel.cn")) {
		// The native API otherwise creates its own request_id even when the
		// correlation header is present. Bind the value we verify in the reply.
		payload["request_id"] = input.RequestID
	}
	if input.MaxTokens > 0 {
		field := "max_tokens"
		if p.cfg.UseCompletionTokenLimit {
			field = "max_completion_tokens"
		}
		payload[field] = input.MaxTokens
	}
	if input.Temperature != nil && (input.Thinking == nil || moonshot || !vendorChatConventions(p.cfg.Name)) {
		payload["temperature"] = *input.Temperature
	}
	if moonshot {
		applyMoonshotReasoning(payload, input)
	} else if p.cfg.Name == "deepseek" {
		applyDeepSeekThinking(payload, input.Thinking)
	} else if p.cfg.Name == "alibaba" {
		applyAlibabaThinking(payload, input)
	} else if p.cfg.Name == "minimax" {
		applyMiniMaxThinking(payload, input.Thinking, line)
	} else if (p.cfg.Name == "xai" || p.cfg.Name == "zhipu") && input.Thinking != nil {
		effort := input.Thinking.Effort
		if effort == "" {
			effort = "low"
			if input.Thinking.BudgetTokens >= 8000 {
				effort = "high"
			}
		}
		payload["reasoning_effort"] = effort
	} else if input.Thinking != nil && input.Thinking.Effort != "" {
		payload["reasoning_effort"] = input.Thinking.Effort
	}
	if id := input.EndUserID.Value(); id != "" {
		payload["user"] = id
	}
	if stop := input.Stop; len(stop) != 0 {
		limit := 4
		if p.cfg.Name == "deepseek" {
			limit = 16
			stop = slices.DeleteFunc(slices.Clone(stop), func(value string) bool { return value == "" })
		}
		stop = stop[:min(limit, len(stop))]
		for _, sequence := range stop {
			if sequence == "" || len(sequence) > 1000 {
				return httpclient.Request{}, errors.New("ai: invalid stop sequence")
			}
		}
		if len(stop) != 0 {
			payload["stop"] = stop
		}
	}
	if p.cfg.IncludeUsage && !input.NonStreaming {
		payload["stream_options"] = map[string]bool{"include_usage": true}
	}
	if len(input.Tools) > 0 || len(input.ServerTools) > 0 {
		tools := make([]map[string]any, 0, len(input.Tools)+len(input.ServerTools))
		for _, item := range input.Tools {
			if item.Name == "" || !json.Valid(item.Schema) {
				return httpclient.Request{}, errors.New("ai: tool name and JSON schema are required")
			}
			tools = append(tools, map[string]any{"type": "function", "function": map[string]any{
				"name": item.Name, "description": item.Description, "parameters": item.Schema,
			}})
		}
		for _, server := range input.ServerTools {
			wire, err := server.WireOptions()
			if err != nil {
				return httpclient.Request{}, err
			}
			if p.cfg.Name == "zhipu" {
				if _, ok := wire["enable"]; !ok {
					wire["enable"] = true
				}
				if _, ok := wire["search_result"]; !ok {
					wire["search_result"] = true
				}
				tools = append(tools, map[string]any{"type": server.Type, server.Type: wire})
				continue
			}
			if p.cfg.Name != "deepseek" {
				return httpclient.Request{}, errors.New("ai: requested server tool is unavailable on this chat endpoint")
			}
			wire["type"] = server.Type
			if server.Type == "web_search" || server.Type == "deepseek_web_search" {
				if len(input.Tools) > 0 && input.Thinking == nil {
					slog.Warn("DeepSeek requires thinking to search alongside function tools")
					continue
				}
				wire["type"] = "deepseek_web_search"
			}
			tools = append(tools, wire)
		}
		payload["tools"] = tools
	}
	if choice := input.ToolChoice; choice != nil {
		if err := choice.Validate(input.Tools); err != nil {
			return httpclient.Request{}, err
		}
		if p.cfg.Name == "deepseek" && input.Thinking != nil && choice.Mode != ai.ToolAuto {
			slog.Warn("DeepSeek cannot force a function tool while thinking")
		} else if choice.Mode == ai.ToolNamed {
			payload["tool_choice"] = map[string]any{"type": "function", "function": map[string]string{"name": choice.Name}}
		} else if !p.cfg.localContract && !vendorChatConventions(p.cfg.Name) || choice.Mode == ai.ToolRequired {
			payload["tool_choice"] = choice.Mode
		}
	}
	return p.postRequest(input, payload), nil
}

func applyDeepSeekThinking(payload map[string]any, thinking *ai.Thinking) {
	delete(payload, "reasoning_effort")
	if thinking == nil {
		payload["thinking"] = map[string]string{"type": "disabled"}
		return
	}
	effort := thinking.Effort
	if effort == "" {
		effort = "high"
		if thinking.BudgetTokens >= 12000 {
			effort = "max"
		}
	}
	payload["thinking"], payload["reasoning_effort"] = map[string]string{"type": "enabled"}, effort
}

func applyAlibabaThinking(payload map[string]any, input ai.Chat) {
	if input.Thinking != nil {
		payload["enable_thinking"], payload["thinking_budget"] = true, input.Thinking.BudgetTokens
		return
	}
	choice := input.ToolChoice
	if len(input.Tools) > 0 && choice != nil && (choice.Mode == ai.ToolRequired || choice.Mode == ai.ToolNamed) {
		payload["enable_thinking"] = false
		payload["chat_template_kwargs"] = map[string]bool{"enable_thinking": false}
	}
}

type miniMaxLine uint8

const (
	miniMaxText miniMaxLine = iota
	miniMaxAdaptive
	miniMaxEffort
)

func miniMaxModelLine(canonicalModel string) (miniMaxLine, error) {
	model := strings.ToLower(canonicalModel)
	switch {
	case strings.HasPrefix(model, "minimax-m4"), strings.HasPrefix(model, "minimax-m3.1"):
		return miniMaxEffort, nil
	case strings.HasPrefix(model, "minimax-m3"):
		return miniMaxAdaptive, nil
	case strings.HasPrefix(model, "minimax-m2"):
		return miniMaxText, nil
	}
	if suffix, found := strings.CutPrefix(model, "minimax-m"); found && len(suffix) > 0 && suffix[0] >= '0' && suffix[0] <= '9' {
		return miniMaxText, errors.New("ai: MiniMax model line needs an explicit capability mapping")
	}
	return miniMaxText, nil
}

func applyMiniMaxThinking(payload map[string]any, thinking *ai.Thinking, line miniMaxLine) {
	payload["reasoning_split"] = true
	switch line {
	case miniMaxEffort:
		payload["thinking"] = map[string]string{"type": "adaptive"}
		if thinking != nil && thinking.Effort != "" {
			payload["reasoning_effort"] = thinking.Effort
		}
	case miniMaxAdaptive:
		mode := "adaptive"
		if thinking == nil {
			mode = "disabled"
			payload["chat_template_kwargs"] = map[string]bool{"enable_thinking": false}
		}
		payload["thinking"] = map[string]string{"type": mode}
	}
}

func (p *Provider) postRequest(input ai.Chat, payload map[string]any) httpclient.Request {
	header := make(http.Header)
	if p.cfg.APIKey != "" {
		header.Set("Authorization", "Bearer "+p.cfg.APIKey)
	}
	if input.RequestID != "" {
		if p.cfg.localContract || vendorChatConventions(p.cfg.Name) {
			header.Set("X-Mol-Request-Id", input.RequestID)
		} else {
			header.Set("X-Client-Request-Id", input.RequestID)
			if p.cfg.Name == "openai" {
				header.Set("X-Mol-Request-Id", input.RequestID)
			}
		}
	}
	if !input.NonStreaming {
		header.Set("Accept", "text/event-stream")
	}
	return httpclient.Request{URL: p.cfg.Endpoint, Method: http.MethodPost, Body: payload, Header: header, Timeout: p.cfg.Timeout}
}

// moonshotEffortLevels returns the reasoning_effort levels a Kimi K3 model accepts,
// ascending. catalogModel is the catalog id, not a mapped upstream one.
//
// Source: the provider's own Model Parameter Reference
// (platform.kimi.ai/docs/api/models-overview), read 2026-12-28; every level served
// live the same day. kimi-k3.2-flash adds medium and xhigh to the three levels of
// every other kimi-k3 id. Only a listed level is ever sent: the endpoint answers an
// undocumented level with 200 and ignores it, so the turn would run at the upstream
// default, max, instead of the one the caller picked.
func moonshotEffortLevels(catalogModel string) []string {
	if catalogModel == "kimi-k3.2-flash" {
		return []string{"low", "medium", "high", "xhigh", "max"}
	}
	return []string{"low", "high", "max"}
}

func applyMoonshotReasoning(payload map[string]any, input ai.Chat) {
	// Model aliases only affect the outbound ID. Apply capability rules to the catalog model.
	delete(payload, "thinking")
	delete(payload, "reasoning_effort")
	effort := ""
	if input.Thinking != nil {
		effort = input.Thinking.Effort
	}
	switch {
	case strings.HasPrefix(input.Model, "kimi-k3"):
		supported := moonshotEffortLevels(input.Model)
		if !slices.Contains(supported, effort) {
			var native string
			if json.Unmarshal(input.ExtraBody["reasoning_effort"], &native) == nil {
				effort = native
			}
		}
		if slices.Contains(supported, effort) {
			payload["reasoning_effort"] = effort
		}
	case strings.HasPrefix(input.Model, "kimi-k2.7-code"):
		// This family always reasons and accepts neither thinking control.
	case input.Thinking != nil:
		if effort == "" {
			effort = "low"
			if input.Thinking.BudgetTokens >= 8000 {
				effort = "high"
			}
		}
		payload["reasoning_effort"] = effort
	default:
		switch effort = strings.ToLower(os.Getenv("KIMI_REASONING_EFFORT")); effort {
		case "minimal", "low", "medium", "high":
			payload["reasoning_effort"] = effort
		default:
			payload["thinking"] = map[string]string{"type": "disabled"}
		}
	}
}

func (p *Provider) history(input []ai.Message, line miniMaxLine, thinking bool) ([]map[string]any, error) {
	local, moonshot := p.cfg.localContract, p.cfg.Name == "moonshot"
	deepSeek := p.cfg.Name == "deepseek"
	attachments := moonshot || p.cfg.Name == "alibaba" || p.cfg.Name == "minimax" || p.cfg.Name == "zhipu" || deepSeek
	textOnly := p.cfg.Name == "minimax" && line == miniMaxText
	if local {
		input = localMessages(input)
	}
	result := make([]map[string]any, 0, len(input))
	for _, item := range input {
		if item.Role != ai.User && item.Role != ai.Assistant && item.Role != ai.System ||
			item.Text != nil && len(item.Blocks) > 0 {
			return nil, errors.New("ai: invalid message role or content")
		}
		message := map[string]any{"role": item.Role}
		if item.Role == ai.Assistant && (deepSeek && thinking || !deepSeek && item.Reasoning != "") {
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
				if textOnly {
					continue
				}
				if part.MediaType != "image/png" && part.MediaType != "image/jpeg" && part.MediaType != "image/webp" && part.MediaType != "image/gif" {
					return nil, errors.New("ai: unsupported image content type")
				}
				content = append(content, map[string]any{"type": "image_url", "image_url": map[string]string{"url": "data:" + part.MediaType + ";base64," + part.Data}})
			case "document", "audio", "video":
				if !attachments {
					return nil, errors.New("ai: unsupported rich content block")
				}
				content = append(content, map[string]any{"type": "text", "text": unsupportedAttachment(part)})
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
		if local || attachments {
			result = append(result, results...)
		}
		if len(content) > 0 || len(calls) > 0 || len(results) == 0 {
			message["content"] = content
			if (local || attachments) && len(content) == 1 && content[0]["type"] == "text" && len(calls) == 0 && len(results) == 0 {
				message["content"] = content[0]["text"]
			}
			if len(calls) > 0 {
				message["tool_calls"] = calls
				if (local || attachments) && len(content) == 0 {
					message["content"] = nil
				}
				if moonshot {
					message["reasoning_content"] = item.Reasoning
				}
			}
			result = append(result, message)
		}
		if !local && !attachments {
			result = append(result, results...)
		}
	}
	if len(result) == 0 {
		return nil, errors.New("ai: conversation messages are required")
	}
	return result, nil
}
