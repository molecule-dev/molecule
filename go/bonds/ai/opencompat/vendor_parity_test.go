package opencompat_test

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestAlibabaBadRequestQuotaAndRetryAfter(t *testing.T) {
	// HTTP 400 disambiguation (streaming and non-streaming) without retrying.
	for _, tc := range []struct {
		name, detail, want string
	}{
		{"range-of-input", "Range of input length should be [1, 129024]", "Input too long for model context window."},
		{"invalid-parameter", "InvalidParameter: token count exceeded", "Input too long for model context window."},
		{"generic-400", "unsupported model option", "AI request was invalid — check the model and request parameters."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var hits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `{"error":{"message":`+strconv.Quote(tc.detail)+`}}`)
			}))
			t.Cleanup(srv.Close)

			provider, err := opencompat.New(opencompat.Config{
				Name: "alibaba", APIKey: "go-test-only", DefaultModel: "qwen4-max",
				Endpoint: srv.URL + "/v1/chat/completions",
				Retry:    opencompat.RetryPolicy{MaxRetries: 2, BaseDelay: time.Millisecond, MaxDelay: 5 * time.Millisecond},
			})
			if err != nil {
				t.Fatal(err)
			}
			want := []ai.Event{{Type: "error", ErrorKey: "ai.error.apiError", Message: tc.want}}
			for _, nonStreaming := range []bool{false, true} {
				var got []ai.Event
				var rejected int
				err := provider.Chat(t.Context(), ai.Chat{
					NonStreaming: nonStreaming,
					Messages:     []ai.Message{{Role: ai.User, Text: new("hello")}},
					OnProviderHTTPError: func(status int, _ string) {
						if status == http.StatusBadRequest {
							rejected++
						}
					},
				}, func(event ai.Event) error {
					got = append(got, event)
					return nil
				})
				if err != nil || !reflect.DeepEqual(got, want) || rejected != 1 {
					t.Fatalf("alibaba 400 (nonStreaming=%t): err=%v got=%+v rejected=%d", nonStreaming, err, got, rejected)
				}
			}
			if hits.Load() != 2 {
				t.Fatalf("alibaba retried HTTP 400: hits=%d", hits.Load())
			}
		})
	}

	// Default AlibabaQuota stops retries on 429 BudgetLimitExceeded even on a non-official host.
	var quotaHits atomic.Int32
	quotaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		quotaHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"error":{"type":"BudgetLimitExceeded","message":"budget reached"}}`)
	}))
	t.Cleanup(quotaSrv.Close)

	quotaProvider, err := opencompat.New(opencompat.Config{
		Name: "alibaba", APIKey: "go-test-only", DefaultModel: "qwen4-max",
		Endpoint: quotaSrv.URL + "/v1/chat/completions",
		Retry:    opencompat.RetryPolicy{MaxRetries: 2, BaseDelay: time.Millisecond, MaxDelay: 5 * time.Millisecond},
	})
	if err != nil {
		t.Fatal(err)
	}
	err = quotaProvider.Chat(t.Context(), ai.Chat{
		NonStreaming: true,
		Messages:     []ai.Message{{Role: ai.User, Text: new("hello")}},
	}, func(ai.Event) error { return nil })
	if !errors.Is(err, opencompat.ErrQuotaExhausted) || quotaHits.Load() != 1 {
		t.Fatalf("alibaba did not apply default BudgetLimitExceeded quota on custom host: err=%v hits=%d", err, quotaHits.Load())
	}

	// Retry-After: HTTP-date falls back to exponential backoff (RetryAfterSeconds == nil),
	// delta-seconds "0" sets RetryAfterSeconds == 0, and streaming includes stream_options.include_usage.
	var attempt atomic.Int32
	var sawIncludeUsage bool
	retrySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if json.NewDecoder(r.Body).Decode(&body) == nil {
			if opts, ok := body["stream_options"].(map[string]any); ok && opts["include_usage"] == true {
				sawIncludeUsage = true
			}
		}
		n := attempt.Add(1)
		switch n {
		case 1:
			w.Header().Set("Retry-After", time.Now().Add(time.Hour).UTC().Format(http.TimeFormat))
			w.WriteHeader(http.StatusTooManyRequests)
		case 2:
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusTooManyRequests)
		default:
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: {\"id\":\"ali-1\",\"choices\":[{\"index\":0,\"finish_reason\":\"stop\",\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
		}
	}))
	t.Cleanup(retrySrv.Close)

	var rateEvents []ai.RateLimitEvent
	retryProvider, err := opencompat.New(opencompat.Config{
		Name: "alibaba", APIKey: "go-test-only", DefaultModel: "qwen4-max",
		Endpoint:    retrySrv.URL + "/v1/chat/completions",
		Retry:       opencompat.RetryPolicy{MaxRetries: 3, BaseDelay: time.Millisecond, MaxDelay: 10 * time.Millisecond},
		OnRateLimit: func(ev ai.RateLimitEvent) { rateEvents = append(rateEvents, ev) },
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := retryProvider.Chat(t.Context(), ai.Chat{
		Messages: []ai.Message{{Role: ai.User, Text: new("hello")}},
	}, func(ai.Event) error { return nil }); err != nil {
		t.Fatalf("alibaba retry failed: %v", err)
	}
	if !sawIncludeUsage {
		t.Fatal("alibaba direct opencompat.New did not default IncludeUsage to true")
	}
	if len(rateEvents) != 2 || rateEvents[0].RetryAfterSeconds != nil || !rateEvents[0].WillRetry ||
		rateEvents[1].RetryAfterSeconds == nil || *rateEvents[1].RetryAfterSeconds != 0 || !rateEvents[1].WillRetry {
		t.Fatalf("unexpected alibaba Retry-After events: %+v", rateEvents)
	}
}

func TestAlibabaResponsesReasoningRoutingAndMalformedArgs(t *testing.T) {
	// Custom DASHSCOPE_COMPLETIONS_PATH preserves /compatible-mode prefix for /v1/responses.
	cfg, err := opencompat.ConfigurationWithLookup("alibaba", func(key string) string {
		return map[string]string{
			"DASHSCOPE_API_KEY":          "go-test-only",
			"DASHSCOPE_BASE_URL":         "https://dashscope-us.aliyuncs.com/compatible-mode",
			"DASHSCOPE_COMPLETIONS_PATH": "/custom-chat",
		}[key]
	})
	if err != nil {
		t.Fatal(err)
	}
	var urls []string
	cfg.Client = moonshotResponsesFixture{
		do: func(req httpclient.Request) (httpclient.Response, error) {
			urls = append(urls, req.URL)
			if strings.HasSuffix(req.URL, "/v1/responses") {
				return httpclient.Response{
					Status: http.StatusOK,
					Body: []byte(`{"id":"ali-r1","status":"completed","output":[` +
						`{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"step-one"}]},` +
						`{"type":"function_call","id":"fc_1","call_id":"call_1","name":"lookup","arguments":"{broken"},` +
						`{"type":"message","content":[{"type":"output_text","text":"done"}]}],` +
						`"usage":{"input_tokens":5,"output_tokens":3}}`),
				}, nil
			}
			return httpclient.Response{
				Status: http.StatusOK,
				Body:   []byte(`{"id":"ali-c1","choices":[{"index":0,"finish_reason":"tool_calls","message":{"tool_calls":[{"id":"c1","function":{"name":"lookup","arguments":"{bad"}}]}}],"usage":{"prompt_tokens":4,"completion_tokens":2}}`),
			}, nil
		},
		open: func(req httpclient.Request) (httpclient.StreamResponse, error) {
			urls = append(urls, req.URL)
			sseBody := strings.Join([]string{
				`data: {"type":"response.created","response":{"id":"ali-s1","model":"qwen4-max"}}`,
				`data: {"type":"response.reasoning_text.delta","delta":"thinking-chunk"}`,
				`data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_s","call_id":"call_s","name":"lookup"}}`,
				`data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_s","call_id":"call_s","name":"lookup","arguments":"not-json"}}`,
				`data: {"type":"response.output_text.delta","delta":"answer"}`,
				`data: {"type":"response.completed","response":{"id":"ali-s1","usage":{"input_tokens":3,"output_tokens":2}}}`,
			}, "\n\n") + "\n\n"
			return httpclient.StreamResponse{
				Status: http.StatusOK,
				Header: http.Header{"Content-Type": {"text/event-stream"}},
				Body:   io.NopCloser(strings.NewReader(sseBody)),
			}, nil
		},
	}
	provider, err := opencompat.New(cfg)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Chat completions with malformed tool args -> fallback to {}.
	var chatInput json.RawMessage
	if err := provider.Chat(t.Context(), ai.Chat{
		NonStreaming: true,
		Messages:     []ai.Message{{Role: ai.User, Text: new("chat")}},
	}, func(ev ai.Event) error {
		if ev.Type == "tool_use" {
			chatInput = ev.Input
		}
		return nil
	}); err != nil || string(chatInput) != "{}" {
		t.Fatalf("alibaba chat malformed args did not fall back to {}: err=%v input=%q", err, chatInput)
	}

	// 2. Non-streaming Responses with reasoning summary_text + replay + malformed args fallback.
	var nonStreamThinking []string
	var respTool ai.Event
	if err := provider.Chat(t.Context(), ai.Chat{
		NonStreaming: true,
		Messages:     []ai.Message{{Role: ai.User, Text: new("search")}},
		ServerTools:  []ai.ServerTool{{Type: "web_search", Name: "web_search"}},
	}, func(ev ai.Event) error {
		if ev.Type == "thinking" {
			nonStreamThinking = append(nonStreamThinking, ev.Content)
		}
		if ev.Type == "tool_use" {
			respTool = ev
		}
		return nil
	}); err != nil || !slices.Equal(nonStreamThinking, []string{"step-one"}) ||
		string(respTool.Input) != "{}" || !strings.HasPrefix(respTool.Signature, "alibaba-responses-items:v1:") {
		t.Fatalf("alibaba non-streaming responses parity failed: err=%v thinking=%v tool=%+v", err, nonStreamThinking, respTool)
	}

	// 3. Streaming Responses with response.reasoning_text.delta + malformed args fallback.
	var streamThinking []string
	var streamToolInput json.RawMessage
	if err := provider.Chat(t.Context(), ai.Chat{
		Messages:    []ai.Message{{Role: ai.User, Text: new("search stream")}},
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "web_search"}},
	}, func(ev ai.Event) error {
		if ev.Type == "thinking" {
			streamThinking = append(streamThinking, ev.Content)
		}
		if ev.Type == "tool_use" {
			streamToolInput = ev.Input
		}
		return nil
	}); err != nil || !slices.Equal(streamThinking, []string{"thinking-chunk"}) || string(streamToolInput) != "{}" {
		t.Fatalf("alibaba streaming responses parity failed: err=%v thinking=%v input=%q", err, streamThinking, streamToolInput)
	}

	wantURLs := []string{
		"https://dashscope-us.aliyuncs.com/compatible-mode/custom-chat",
		"https://dashscope-us.aliyuncs.com/compatible-mode/v1/responses",
		"https://dashscope-us.aliyuncs.com/compatible-mode/v1/responses",
	}
	if !slices.Equal(urls, wantURLs) {
		t.Fatalf("alibaba responses routing mismatch: got=%v want=%v", urls, wantURLs)
	}
}

func TestMiniMaxResponsesReasoningAndMalformedArgs(t *testing.T) {
	transport := moonshotResponsesFixture{
		do: func(_ httpclient.Request) (httpclient.Response, error) {
			return httpclient.Response{
				Status: http.StatusOK,
				Body: []byte(`{"id":"mm-r1","status":"completed","output":[` +
					`{"type":"reasoning","id":"rs_mm","content":[{"type":"reasoning_text","text":"mm-thought"}]},` +
					`{"type":"function_call","id":"fc_mm","call_id":"call_mm","name":"lookup","arguments":"{bad"},` +
					`{"type":"message","content":[{"type":"output_text","text":"mm-answer"}]}],` +
					`"usage":{"input_tokens":6,"output_tokens":4}}`),
			}, nil
		},
		open: func(_ httpclient.Request) (httpclient.StreamResponse, error) {
			sseBody := strings.Join([]string{
				`data: {"type":"response.created","response":{"id":"mm-s1","model":"minimax-m4"}}`,
				`data: {"type":"response.reasoning_text.delta","delta":"mm-stream-thought"}`,
				`data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_mms","call_id":"call_mms","name":"lookup"}}`,
				`data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_mms","call_id":"call_mms","name":"lookup","arguments":"broken"}}`,
				`data: {"type":"response.completed","response":{"id":"mm-s1","usage":{"input_tokens":4,"output_tokens":2}}}`,
			}, "\n\n") + "\n\n"
			return httpclient.StreamResponse{
				Status: http.StatusOK,
				Header: http.Header{"Content-Type": {"text/event-stream"}},
				Body:   io.NopCloser(strings.NewReader(sseBody)),
			}, nil
		},
	}
	provider, err := opencompat.New(opencompat.Config{
		Name: "minimax", Endpoint: "https://api.minimax.io/v1/chat/completions",
		DefaultModel: "minimax-m4", APIKey: "go-test-only", Client: transport,
	})
	if err != nil {
		t.Fatal(err)
	}

	var nonStreamThinking []string
	var nonStreamTool ai.Event
	if err := provider.Chat(t.Context(), ai.Chat{
		NonStreaming: true,
		Messages:     []ai.Message{{Role: ai.User, Text: new("query")}},
		ServerTools:  []ai.ServerTool{{Type: "web_search", Name: "web_search"}},
	}, func(ev ai.Event) error {
		if ev.Type == "thinking" {
			nonStreamThinking = append(nonStreamThinking, ev.Content)
		}
		if ev.Type == "tool_use" {
			nonStreamTool = ev
		}
		return nil
	}); err != nil || !slices.Equal(nonStreamThinking, []string{"mm-thought"}) ||
		string(nonStreamTool.Input) != "{}" || nonStreamTool.Signature != "" {
		t.Fatalf("minimax non-streaming responses parity failed: err=%v thinking=%v tool=%+v", err, nonStreamThinking, nonStreamTool)
	}

	var streamThinking []string
	var streamToolInput json.RawMessage
	if err := provider.Chat(t.Context(), ai.Chat{
		Messages:    []ai.Message{{Role: ai.User, Text: new("query")}},
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "web_search"}},
	}, func(ev ai.Event) error {
		if ev.Type == "thinking" {
			streamThinking = append(streamThinking, ev.Content)
		}
		if ev.Type == "tool_use" {
			streamToolInput = ev.Input
		}
		return nil
	}); err != nil || !slices.Equal(streamThinking, []string{"mm-stream-thought"}) || string(streamToolInput) != "{}" {
		t.Fatalf("minimax streaming responses parity failed: err=%v thinking=%v input=%q", err, streamThinking, streamToolInput)
	}
}

func TestMoonshotBadRequestQuotaCodeRoutingAndResponsesParity(t *testing.T) {
	// 1. HTTP 400 disambiguation (streaming & non-streaming), non-retried.
	for _, tc := range []struct {
		name, detail, want string
	}{
		{"context-limit", "prompt is too long for context", "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."},
		{"generic-400", "invalid temperature", "AI request was invalid — check the model and request parameters."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var hits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				hits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `{"error":{"message":`+strconv.Quote(tc.detail)+`}}`)
			}))
			t.Cleanup(srv.Close)

			provider, err := opencompat.New(opencompat.Config{
				Name: "moonshot", APIKey: "go-test-only", DefaultModel: "kimi-k3.1-pro-highspeed",
				Endpoint: srv.URL + "/v1/chat/completions",
				Retry:    opencompat.RetryPolicy{MaxRetries: 2, BaseDelay: time.Millisecond, MaxDelay: 5 * time.Millisecond},
			})
			if err != nil {
				t.Fatal(err)
			}
			want := []ai.Event{{Type: "error", ErrorKey: "ai.error.apiError", Message: tc.want}}
			for _, nonStreaming := range []bool{false, true} {
				var got []ai.Event
				if err := provider.Chat(t.Context(), ai.Chat{
					NonStreaming: nonStreaming,
					Messages:     []ai.Message{{Role: ai.User, Text: new("hello")}},
				}, func(ev ai.Event) error {
					got = append(got, ev)
					return nil
				}); err != nil || !reflect.DeepEqual(got, want) {
					t.Fatalf("moonshot 400 (nonStreaming=%t): err=%v got=%+v", nonStreaming, err, got)
				}
			}
			if hits.Load() != 2 {
				t.Fatalf("moonshot retried HTTP 400: hits=%d", hits.Load())
			}
		})
	}

	// 2. MoonshotQuota checks error.code fallback when error.type is absent, and does NOT match when type is explicitly "".
	for _, tc := range []struct {
		name      string
		body      string
		wantQuota bool
	}{
		{"code-only", `{"error":{"code":"exceeded_current_quota_error"}}`, true},
		{"empty-type-blocks-code", `{"error":{"type":"","code":"exceeded_current_quota_error"}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var hits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				hits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = io.WriteString(w, tc.body)
			}))
			t.Cleanup(srv.Close)

			provider, err := opencompat.New(opencompat.Config{
				Name: "moonshot", APIKey: "go-test-only", DefaultModel: "kimi-k3.1-pro-highspeed",
				Endpoint: srv.URL + "/v1/chat/completions",
				Retry:    opencompat.RetryPolicy{MaxRetries: 1, BaseDelay: time.Millisecond, MaxDelay: 5 * time.Millisecond},
			})
			if err != nil {
				t.Fatal(err)
			}
			err = provider.Chat(t.Context(), ai.Chat{
				NonStreaming: true,
				Messages:     []ai.Message{{Role: ai.User, Text: new("hello")}},
			}, func(ai.Event) error { return nil })
			if gotQuota := errors.Is(err, opencompat.ErrQuotaExhausted); gotQuota != tc.wantQuota {
				t.Fatalf("%s: gotQuota=%t want=%t (err=%v hits=%d)", tc.name, gotQuota, tc.wantQuota, err, hits.Load())
			}
		})
	}

	// 3. Custom MOONSHOT_COMPLETIONS_PATH preserves base prefix for /v1/responses,
	//    streaming reasoning_summary_text.delta emits thinking, malformed args -> {},
	//    and IncludeUsage defaults to true.
	cfg, err := opencompat.ConfigurationWithLookup("moonshot", func(key string) string {
		return map[string]string{
			"MOONSHOT_API_KEY":          "go-test-only",
			"MOONSHOT_BASE_URL":         "https://api.moonshot.ai/proxy",
			"MOONSHOT_COMPLETIONS_PATH": "/custom-chat",
		}[key]
	})
	if err != nil {
		t.Fatal(err)
	}
	var urls []string
	var sawIncludeUsage bool
	cfg.Client = moonshotResponsesFixture{
		open: func(req httpclient.Request) (httpclient.StreamResponse, error) {
			urls = append(urls, req.URL)
			body := req.Body.(map[string]any)
			if strings.HasSuffix(req.URL, "/custom-chat") {
				if opts, ok := body["stream_options"].(map[string]bool); ok && opts["include_usage"] {
					sawIncludeUsage = true
				}
				sseBody := "data: {\"id\":\"ms-c1\",\"choices\":[{\"index\":0,\"finish_reason\":\"tool_calls\",\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"lookup\",\"arguments\":\"{broken\"}}]}}]}\n\ndata: [DONE]\n\n"
				return httpclient.StreamResponse{
					Status: http.StatusOK,
					Header: http.Header{"Content-Type": {"text/event-stream"}},
					Body:   io.NopCloser(strings.NewReader(sseBody)),
				}, nil
			}
			sseBody := strings.Join([]string{
				`data: {"type":"response.created","response":{"id":"ms-r1","model":"kimi-k3.1-pro-highspeed"}}`,
				`data: {"type":"response.reasoning_summary_text.delta","delta":"kimi-summary"}`,
				`data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_k","call_id":"call_k","name":"lookup"}}`,
				`data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_k","call_id":"call_k","name":"lookup","arguments":"{bad"}}`,
				`data: {"type":"response.completed","response":{"id":"ms-r1","usage":{"input_tokens":5,"output_tokens":3}}}`,
			}, "\n\n") + "\n\n"
			return httpclient.StreamResponse{
				Status: http.StatusOK,
				Header: http.Header{"Content-Type": {"text/event-stream"}},
				Body:   io.NopCloser(strings.NewReader(sseBody)),
			}, nil
		},
	}
	provider, err := opencompat.New(cfg)
	if err != nil {
		t.Fatal(err)
	}

	var chatArgs json.RawMessage
	if err := provider.Chat(t.Context(), ai.Chat{
		Messages: []ai.Message{{Role: ai.User, Text: new("chat")}},
	}, func(ev ai.Event) error {
		if ev.Type == "tool_use" {
			chatArgs = ev.Input
		}
		return nil
	}); err != nil || !sawIncludeUsage || string(chatArgs) != "{}" {
		t.Fatalf("moonshot chat streaming failed: err=%v includeUsage=%t args=%q", err, sawIncludeUsage, chatArgs)
	}

	var respThinking []string
	var respArgs json.RawMessage
	if err := provider.Chat(t.Context(), ai.Chat{
		Messages:    []ai.Message{{Role: ai.User, Text: new("search")}},
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "web_search"}},
	}, func(ev ai.Event) error {
		if ev.Type == "thinking" {
			respThinking = append(respThinking, ev.Content)
		}
		if ev.Type == "tool_use" {
			respArgs = ev.Input
		}
		return nil
	}); err != nil || !slices.Equal(respThinking, []string{"kimi-summary"}) || string(respArgs) != "{}" {
		t.Fatalf("moonshot responses streaming failed: err=%v thinking=%v args=%q", err, respThinking, respArgs)
	}
	if !slices.Equal(urls, []string{"https://api.moonshot.ai/proxy/custom-chat", "https://api.moonshot.ai/proxy/v1/responses"}) {
		t.Fatalf("moonshot responses routing mismatch: %v", urls)
	}

	// 4. Direct Responses API without ServerTools does NOT meter unsolicited web_search_call items.
	noToolTransport := moonshotResponsesFixture{
		do: func(_ httpclient.Request) (httpclient.Response, error) {
			return httpclient.Response{
				Status: http.StatusOK,
				Body:   []byte(`{"id":"ms-ns","status":"completed","output":[{"type":"web_search_call","id":"ws_1"}],"usage":{"input_tokens":5,"output_tokens":2}}`),
			}, nil
		},
		open: func(_ httpclient.Request) (httpclient.StreamResponse, error) {
			sseBody := strings.Join([]string{
				`data: {"type":"response.created","response":{"id":"ms-st","model":"kimi-k3.1-pro-highspeed"}}`,
				`data: {"type":"response.output_item.added","item":{"type":"web_search_call","id":"ws_2"}}`,
				`data: {"type":"response.completed","response":{"id":"ms-st","usage":{"input_tokens":5,"output_tokens":2}}}`,
			}, "\n\n") + "\n\n"
			return httpclient.StreamResponse{
				Status: http.StatusOK,
				Header: http.Header{"Content-Type": {"text/event-stream"}},
				Body:   io.NopCloser(strings.NewReader(sseBody)),
			}, nil
		},
	}
	directResp, err := opencompat.New(opencompat.Config{
		Name: "moonshot", API: opencompat.Responses, Endpoint: "https://api.moonshot.ai/v1/responses",
		DefaultModel: "kimi-k3.1-pro-highspeed", APIKey: "go-test-only", Client: noToolTransport,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, nonStreaming := range []bool{false, true} {
		var maxSearches int
		if err := directResp.Chat(t.Context(), ai.Chat{
			NonStreaming: nonStreaming,
			Messages:     []ai.Message{{Role: ai.User, Text: new("no server tools")}},
		}, func(ev ai.Event) error {
			if ev.Usage != nil && ev.Usage.WebSearchRequests > maxSearches {
				maxSearches = ev.Usage.WebSearchRequests
			}
			return nil
		}); err != nil || maxSearches != 0 {
			t.Fatalf("moonshot metered web_search_call without ServerTools (nonStreaming=%t): err=%v searches=%d", nonStreaming, err, maxSearches)
		}
	}
}
