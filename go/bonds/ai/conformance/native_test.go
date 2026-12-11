package conformance_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/anthropic"
	"github.com/molecule-dev/molecule/go/bonds/ai/google"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestAnthropicNativeProtocol(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" || r.Header.Get("X-Api-Key") != "go-native-fixture" || r.Header.Get("Anthropic-Version") != "2023-06-01" {
			t.Error("unexpected native Anthropic path or headers")
		}
		var payload struct {
			Messages  []map[string]any
			System    string
			Tools     []map[string]any
			Speed     string
			MaxTokens int `json:"max_tokens"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || len(payload.Messages) != 1 || payload.System != "go instructions" ||
			payload.Messages[0]["content"] != "go user turn" || r.Header.Get("X-Mol-Request-Id") == "" ||
			payload.MaxTokens != 16 || payload.Speed != "fast" || !strings.Contains(r.Header.Get("Anthropic-Beta"), "fast-mode-2026-02-01") ||
			len(payload.Tools) != 1 || payload.Tools[0]["type"] != "web_search_20250305" || payload.Tools[0]["name"] != "web_search" {
			t.Error("Anthropic did not receive the expected request contract")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Request-Id", "go-trace")
		for _, part := range []string{
			`{"type":"message_start","message":{"id":"msg_go","model":"go-anthropic-model","usage":{"input_tokens":8,"cache_read_input_tokens":3}}}`,
			`{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"go-tool","name":"read","input":{}}}`,
			`{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"a\":2}"}}`,
			`{"type":"content_block_stop","index":1}`,
			`{"type":"content_block_start","index":2,"content_block":{"type":"server_tool_use","id":"go-server-search","name":"web_search","input":{}}}`,
			`{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"go fixture\"}"}}`,
			`{"type":"content_block_stop","index":2}`,
			`{"type":"message_delta","usage":{"output_tokens":5,"service_tier":"fast","server_tool_use":{"web_search_requests":2}}}`,
			`{"type":"message_stop"}`,
		} {
			_, _ = io.WriteString(w, "data: "+part+"\n\n")
		}
	}))
	defer server.Close()
	p, err := anthropic.New(anthropic.Config{APIKey: "go-native-fixture", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	system, text := "go instructions", "go user turn"
	events, err := read(p, ai.Chat{MaxTokens: 16, Speed: ai.Fast,
		ServerTools: []ai.ServerTool{{Type: "web_search_20250305", Name: "web_search"}},
		Messages:    []ai.Message{{Role: ai.System, Text: &system}, {Role: ai.User, Text: &text}}}, t.Context())
	if err != nil {
		t.Fatal(err)
	}
	last := events[len(events)-1]
	if last.Type != "done" || last.Provider.TraceID != "go-trace" || last.Provider.ResponseID != "msg_go" ||
		last.Usage.InputTokens != 8 || last.Usage.OutputTokens != 5 || last.Usage.CachedTokens != 3 || last.Usage.Speed != "fast" || last.Usage.WebSearchRequests != 2 ||
		events[3].Type != "tool_use" || string(events[3].Input) != `{"a":2}` {
		t.Fatal("Anthropic completion lost tool arguments, metering, or identity")
	}
}

func TestGeminiNativeProtocol(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/models/go-model:streamGenerateContent" || r.URL.Query().Get("alt") != "sse" || r.Header.Get("X-Goog-Api-Key") != "go-native-fixture" {
			t.Error("unexpected native Gemini endpoint or credential placement")
		}
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || payload["systemInstruction"] == nil || payload["tools"] == nil {
			t.Error("Gemini request lost system instructions or tool declarations")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: "+`{"responseId":"go-response","modelVersion":"go-model-period","candidates":[{"content":{"parts":[{"text":"reason","thought":true},{"functionCall":{"id":"go-call","name":"lookup","args":{"x":2}},"thoughtSignature":"go-signature"}]}}]}`+"\n\n")
		_, _ = io.WriteString(w, "data: "+`{"responseId":"go-response","candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"cachedContentTokenCount":2,"candidatesTokenCount":3,"thoughtsTokenCount":2}}`+"\n\n")
	}))
	defer server.Close()
	p, err := google.New(google.Config{APIKey: "go-native-fixture", BaseURL: server.URL, Model: "go-model"})
	if err != nil {
		t.Fatal(err)
	}
	system, text := "go instructions", "go user turn"
	events, err := read(p, ai.Chat{MaxTokens: 16, Messages: []ai.Message{{Role: ai.System, Text: &system}, {Role: ai.User, Text: &text}},
		Tools: []ai.Tool{{Name: "lookup", Schema: json.RawMessage(`{"type":"object"}`)}}}, t.Context())
	if err != nil {
		t.Fatal(err)
	}
	last := events[len(events)-1]
	if events[0].Type != "thinking" || events[1].Type != "tool_use_start" || events[2].Type != "tool_use" || events[2].Signature != "go-signature" ||
		last.Type != "done" || last.Provider.ResponseID != "go-response" || last.Usage.OutputTokens != 5 || last.Usage.ReasoningTokens != 2 ||
		last.Usage.InputTokens != 3 || last.Usage.CachedTokens != 2 {
		t.Fatal("Gemini completion lost tool signature, usage, or response identity")
	}
}

func TestNativeVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_AI=1 for bounded native chat verification")
	}
	for _, vendor := range []struct {
		name, key string
		open      func() (ai.Provider, error)
	}{
		{"anthropic", "ANTHROPIC_API_KEY", func() (ai.Provider, error) { return anthropic.New(anthropic.Config{Timeout: 20 * time.Second}) }},
		{"google", "GOOGLE_AI_API_KEY", func() (ai.Provider, error) { return google.New(google.Config{Timeout: 20 * time.Second}) }},
	} {
		t.Run(vendor.name, func(t *testing.T) {
			t.Parallel()
			if os.Getenv(vendor.key) == "" {
				t.Skip("credential binding is absent")
			}
			client, err := vendor.open()
			if err != nil {
				t.Fatal("configured provider could not initialize")
			}
			ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
			defer cancel()
			text := "Reply with the single word OK."
			events, err := read(client, ai.Chat{MaxTokens: 32, RequestID: "go-live-native", NonStreaming: true,
				Messages: []ai.Message{{Role: ai.User, Text: &text}}}, ctx)
			if err != nil {
				var status *httpclient.Error
				if errors.As(err, &status) {
					t.Fatalf("native provider request failed: %s (%d)", status.Code, status.Status)
				}
				t.Fatalf("native completion did not finish (%T)", err)
			}
			last := events[len(events)-1]
			if last.Type != "done" || last.Usage == nil || last.Usage.InputTokens == 0 || last.Provider == nil ||
				!strings.HasPrefix(last.Provider.RequestID, "go-") {
				t.Fatal("native response did not contain usable completion metering")
			}
		})
	}
}

func read(provider ai.Provider, input ai.Chat, ctx context.Context) ([]ai.Event, error) {
	result := make([]ai.Event, 0)
	err := provider.Chat(ctx, input, func(event ai.Event) error {
		result = append(result, event)
		return nil
	})
	return result, err
}
