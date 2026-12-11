package opencompat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/ai"
)

func TestLocalChatConfigurationAndRequest(t *testing.T) {
	for _, key := range []string{"LOCAL_AI_BASE_URL", "OLLAMA_BASE_URL", "LOCAL_AI_API_KEY", "LOCAL_AI_MODEL"} {
		t.Setenv(key, "")
	}
	cfg, err := Configuration("local")
	if err != nil || cfg.Endpoint != "http://localhost:11434/v1/chat/completions" || cfg.DefaultModel != "llama3.1" ||
		cfg.APIKey != "" || !cfg.AllowAnonymous || !cfg.IncludeUsage || cfg.MaxTokens != 4096 || cfg.Timeout != 5*time.Minute || cfg.Retry.MaxRetries != 3 {
		t.Fatal("invalid keyless defaults")
	}
	definitions := LocalSecretDefinitions()
	if len(definitions) != 2 || definitions[0].Key != "LOCAL_AI_BASE_URL" || definitions[0].Default == nil ||
		*definitions[0].Default != "http://localhost:11434/v1" || definitions[1].Key != "LOCAL_AI_API_KEY" {
		t.Fatal("invalid optional config definitions")
	}
	for _, definition := range definitions {
		if definition.Required == nil || *definition.Required {
			t.Fatal("keyless configuration unexpectedly requires a setting")
		}
	}
	t.Setenv("OLLAMA_BASE_URL", "http://localhost:22114/v1")
	t.Setenv("LOCAL_AI_MODEL", "go-fixture-env-model")
	t.Setenv("LOCAL_AI_API_KEY", "go-fixture-env-auth")
	cfg, err = Configuration("local")
	if err != nil || cfg.Endpoint != "http://localhost:22114/v1/chat/completions" || cfg.DefaultModel != "go-fixture-env-model" ||
		cfg.APIKey != "go-fixture-env-auth" {
		t.Fatal("local environment fallback was not applied")
	}

	type request struct {
		Path, Method, Auth, Correlation, ContentType string
		Body                                         map[string]json.RawMessage
	}
	observed := make(chan request, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got := request{Path: r.URL.Path, Method: r.Method, Auth: r.Header.Get("Authorization"),
			Correlation: r.Header.Get("X-Mol-Request-Id"), ContentType: r.Header.Get("Content-Type")}
		_ = json.NewDecoder(r.Body).Decode(&got.Body)
		observed <- got
		w.Header().Set("Request-Id", "go-fixture-trace")
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"id":"go-fixture-response","model":"go-fixture-actual","choices":[{"message":{"reasoning":"thought","content":"text","tool_calls":[{"id":"go-fixture-call","function":{"name":"lookup","arguments":"broken"}}]}}],"usage":{"prompt_tokens":12,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":3},"completion_tokens_details":{"reasoning_tokens":4}}}`)
	}))
	defer server.Close()
	t.Setenv("LOCAL_AI_BASE_URL", server.URL+"/v1")
	p, err := NewLocal(LocalConfig{Model: "go-fixture-explicit-model"})
	if err != nil || p.Name() != "local" {
		t.Fatal("could not create the local provider")
	}
	call := ai.Chat{Messages: []ai.Message{
		{Role: ai.Assistant, Blocks: []ai.Block{{Type: "tool_use", ID: "go-fixture-call", Name: "lookup", Input: json.RawMessage("{}")}}},
		{Role: ai.User, Blocks: []ai.Block{
			{Type: "tool_result", ToolUseID: "go-fixture-call", Result: json.RawMessage(`{"result":"go-fixture"}`)},
			{Type: "image", MediaType: "image/png", Data: "Z28="},
			{Type: "document", MediaType: "application/pdf"},
		}},
	},
		System: "fixture system", Model: "go-fixture-call-model", RequestID: "go-fixture-request", NonStreaming: true,
		Temperature: new(0.3), Thinking: &ai.Thinking{Effort: "low"}, Stop: []string{"a", "b", "c", "d", "e"},
		Tools:      []ai.Tool{{Name: "lookup", Description: "fixture", Schema: json.RawMessage(`{"type":"object"}`)}},
		ToolChoice: &ai.ToolChoice{Mode: ai.ToolNamed, Name: "lookup"},
		ExtraBody: map[string]json.RawMessage{
			"tools": json.RawMessage(`"untrusted"`), "model": json.RawMessage(`"untrusted"`),
			"stream_options": json.RawMessage(`"untrusted"`), "fixture": json.RawMessage(`true`),
		},
	}
	events := localCollect(t, p, call)
	got := <-observed
	if got.Path != "/v1/chat/completions" || got.Method != http.MethodPost || got.Auth != "Bearer go-fixture-env-auth" ||
		got.Correlation != "go-fixture-request" || got.ContentType != "application/json" {
		t.Fatal("invalid local chat headers")
	}
	for field, expected := range map[string]string{"model": `"go-fixture-call-model"`, "fixture": "true", "max_tokens": "4096",
		"stream": "false", "temperature": "0.3", "reasoning_effort": `"low"`, "stop": `["a","b","c","d"]`} {
		if string(got.Body[field]) != expected {
			t.Errorf("request field %s differs from contract", field)
		}
	}
	var messages []map[string]json.RawMessage
	if json.Unmarshal(got.Body["messages"], &messages) != nil || len(messages) != 4 ||
		string(messages[0]["role"]) != `"system"` || string(messages[1]["content"]) != "null" ||
		len(messages[1]["tool_calls"]) == 0 || string(messages[2]["role"]) != `"tool"` ||
		!strings.Contains(string(messages[3]["content"]), "data:image/png;base64,Z28=") ||
		!strings.Contains(string(messages[3]["content"]), "[Document attachment ") ||
		len(got.Body["stream_options"]) != 0 || !strings.Contains(string(got.Body["tool_choice"]), "lookup") {
		t.Fatal("invalid structured message or tool request")
	}
	if !slices.Equal(localTypes(events), []string{"thinking", "text", "tool_use", "done"}) ||
		string(events[2].Input) != "{}" {
		t.Fatal("unexpected non-streaming event sequence")
	}
	done := events[3]
	if done.Usage.InputTokens != 9 || done.Usage.CachedTokens != 3 || done.Usage.OutputTokens != 7 || done.Usage.ReasoningTokens != 4 ||
		done.Provider.TraceID != "go-fixture-trace" || done.Provider.ResponseID != "go-fixture-response" ||
		done.Provider.Model != "go-fixture-actual" || done.Provider.Endpoint != server.URL+"/v1" {
		t.Fatal("completion usage or provenance was lost")
	}

	explicitEmpty := ""
	p, err = NewLocal(LocalConfig{BaseURL: server.URL + "/v1", APIKey: &explicitEmpty})
	if err != nil {
		t.Fatal("explicit keyless config was rejected")
	}
	localCollect(t, p, call)
	if got = <-observed; got.Auth != "" {
		t.Fatal("explicit keyless config used an environment credential")
	}
	t.Setenv("LOCAL_AI_BASE_URL", "http://localhost:22115/v1")
	p, err = NewLocal(LocalConfig{BaseURL: server.URL + "/v1"})
	if err != nil {
		t.Fatal("explicit endpoint was rejected")
	}
	localCollect(t, p, call)
	if got = <-observed; got.Auth != "" {
		t.Fatal("environment credential moved to a different endpoint")
	}
}

func TestLocalChatStreamingParity(t *testing.T) {
	input := ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: new("hello")}}, RequestID: "go-stream-request"}
	run := func(t *testing.T, frames []string) []ai.Event {
		t.Helper()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body map[string]json.RawMessage
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil ||
				string(body["stream_options"]) != `{"include_usage":true}` || string(body["stream"]) != "true" {
				t.Error("stream request omitted usage options")
			}
			w.Header().Set("Content-Type", "text/event-stream")
			for _, line := range frames {
				fmt.Fprintln(w, line)
				w.(http.Flusher).Flush()
			}
		}))
		defer server.Close()
		p, err := NewLocal(LocalConfig{BaseURL: server.URL})
		if err != nil {
			t.Fatal(err)
		}
		return localCollect(t, p, input)
	}
	t.Run("fragmented_tools_usage_and_liveness", func(t *testing.T) {
		events := run(t, []string{
			`: ping`,
			`data: malformed JSON`,
			`data: {"id":"go-chunk","request_id":"go-stream-request","choices":[{"delta":{"reasoning_content":"plan","content":"text","tool_calls":[{"index":1,"id":"go-tool","function":{"name":"lookup","arguments":"{\"query\":\""}}]}}]}`,
			`data: {"id":"go-chunk","model":"go-local-answer","choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"🚀\"}"}}]}}],"usage":{"prompt_tokens":14,"prompt_tokens_details":{"cached_tokens":3},"completion_tokens_details":{"reasoning_tokens":4}}}`,
			`data: {"usage":{"completion_tokens":9}}`,
			`data: [DONE]`,
		})
		want := []string{"keep_alive", "keep_alive", "thinking", "text", "tool_use_start", "tool_input_delta", "tool_input_delta", "keep_alive", "tool_use", "done"}
		if !slices.Equal(localTypes(events), want) {
			t.Fatalf("unexpected stream event types %v", localTypes(events))
		}
		if events[6].Chars != 4 || events[6].InputDelta != `🚀"}` || string(events[8].Input) != `{"query":"🚀"}` {
			t.Fatal("tool argument fragments or UTF-16 length changed")
		}
		done := events[9]
		if done.Provider.Model != "go-local-answer" || done.Usage.InputTokens != 11 || done.Usage.OutputTokens != 9 ||
			done.Usage.CachedTokens != 3 || done.Usage.ReasoningTokens != 4 {
			t.Fatal("partial usage snapshots were dropped")
		}
	})
	for name, frame := range map[string]string{
		"capacity":     `{"error":{"code":"overloaded","message":"go-private-fixture"}}`,
		"rate_limit":   `{"error":{"code":"rate_limit","message":"go-private-fixture"}}`,
		"wrongRequest": `{"requestId":"go-unrelated-fixture","choices":[{"delta":{"content":"go-private-fixture"}}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			events := run(t, []string{`data: {"choices":[{"delta":{"content":"partial"}}]}`, "data: " + frame, "data: [DONE]"})
			if !slices.Equal(localTypes(events), []string{"text", "error"}) || events[1].ErrorKey != localErrorKey ||
				strings.Contains(events[1].Message, "go-private-fixture") {
				t.Fatal("stream surfaced private content or completed despite a terminal upstream failure")
			}
		})
	}
}

func TestLocalChatStatusCancellationAndRetry(t *testing.T) {
	for _, tc := range []struct {
		status        int
		body, message string
	}{
		{401, "go-fixture-auth", "AI service configuration error."},
		{403, "go-fixture-policy", "AI service configuration error."},
		{404, "go-fixture-model", "Local AI endpoint or model not found. Is the server running and the model pulled?"},
		{400, `{"error":{"message":"request exceeds maximum context length"}}`, "Conversation too long for the model's context window."},
		{400, `{"error":{"message":"go-fixture-bad-parameters"}}`, "AI request was invalid — check the model and request parameters."},
		{429, "go-fixture-quota", localRateLimit},
		{502, "go-fixture-overload", localOverloaded},
		{503, "go-fixture-overload", localOverloaded},
		{500, "go-fixture-internal", localFailure},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tc.status)
			fmt.Fprint(w, tc.body)
		}))
		p := localTestProvider(t, server.URL)
		seen := 0
		call := ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: new("fixture")}},
			OnProviderHTTPError: func(status int, _ string) { seen = status }}
		for _, nonStreaming := range []bool{true, false} {
			call.NonStreaming = nonStreaming
			events := localCollect(t, p, call)
			if len(events) != 1 || events[0].Type != "error" || events[0].ErrorKey != localErrorKey ||
				events[0].Message != tc.message || seen != tc.status {
				t.Errorf("unexpected normalized status event for %d", tc.status)
			}
		}
		server.Close()
	}

	t.Run("retry and callback isolation", func(t *testing.T) {
		attempts := 0
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			attempts++
			if attempts == 1 {
				w.Header().Set("Retry-After", time.Now().Add(time.Hour).UTC().Format(http.TimeFormat))
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			if attempts < 3 {
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			fmt.Fprint(w, `{"choices":[{"message":{"content":"retried"}}]}`)
		}))
		defer server.Close()
		var reported []ai.RateLimitEvent
		cfg := Config{Name: "local", Endpoint: server.URL + "/chat/completions", DefaultModel: "fixture", AllowAnonymous: true, localContract: true,
			Retry: RetryPolicy{MaxRetries: 2, BaseDelay: time.Millisecond},
			OnRateLimit: func(event ai.RateLimitEvent) {
				reported = append(reported, event)
				panic("go-fixture-observer")
			}}
		p, err := New(cfg)
		if err != nil {
			t.Fatal(err)
		}
		events := localCollect(t, p, ai.Chat{NonStreaming: true, Messages: []ai.Message{{Role: ai.User, Text: new("fixture")}}})
		if !slices.Equal(localTypes(events), []string{"text", "done"}) || len(reported) != 2 ||
			reported[0].Status != 429 || reported[0].RetryAfterSeconds != nil || reported[0].RetryInMS < 1 ||
			reported[1].Attempt != 2 || reported[1].Status != 503 || !reported[1].WillRetry ||
			reported[1].RetryAfterSeconds == nil || *reported[1].RetryAfterSeconds != 0 {
			t.Fatal("local backoff callback interrupted a successful retry")
		}
	})

	t.Run("cancellation and consumer failure", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"active\"}}]}\n")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		}))
		defer server.Close()
		p := localTestProvider(t, server.URL)
		call := ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: new("fixture")}}}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		seen := []string{}
		err := p.Chat(ctx, call, func(event ai.Event) error {
			seen = append(seen, event.Type)
			cancel()
			return nil
		})
		if !errors.Is(err, context.Canceled) || !slices.Equal(seen, []string{"text"}) {
			t.Fatal("request cancellation emitted an unexpected terminal event")
		}
		failed := errors.New("go-fixture closed event consumer")
		err = p.Chat(t.Context(), call, func(ai.Event) error { return failed })
		if !errors.Is(err, failed) {
			t.Fatal("consumer failure was swallowed")
		}
	})
}

func localTestProvider(t *testing.T, endpoint string) *Provider {
	t.Helper()
	p, err := New(Config{Name: "local", Endpoint: endpoint + "/chat/completions", DefaultModel: "fixture", AllowAnonymous: true, localContract: true})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func localCollect(t *testing.T, provider *Provider, input ai.Chat) []ai.Event {
	t.Helper()
	var events []ai.Event
	if err := provider.Chat(t.Context(), input, func(event ai.Event) error {
		events = append(events, event)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return events
}

func localTypes(events []ai.Event) []string {
	types := make([]string, len(events))
	for index, event := range events {
		types[index] = event.Type
	}
	return types
}
