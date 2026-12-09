package opencompat_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
)

func TestOpenAIProfileProtocolSelection(t *testing.T) {
	t.Setenv("OPENAI_API_KEY", "go-fixture")
	for _, fixture := range []struct {
		base, endpoint string
		api            opencompat.API
	}{
		{"", "https://api.openai.com/v1/responses", opencompat.Responses},
		{"https://api.openai.com/v1/", "https://api.openai.com/v1/responses", opencompat.Responses},
		{"https://proxy.example.test/v1/", "https://proxy.example.test/v1/chat/completions", opencompat.ChatCompletions},
	} {
		t.Setenv("OPENAI_BASE_URL", fixture.base)
		config, err := opencompat.Configuration("openai")
		if err != nil || config.API != fixture.api || config.Endpoint != fixture.endpoint {
			t.Fatal("OpenAI profile selected the wrong endpoint or protocol")
		}
	}
}

func TestOpenAIResponsesProtocol(t *testing.T) {
	user, err := ai.DeriveEndUserID([]byte("go-synthetic-user-identity-binding"), "go-user-1")
	if err != nil {
		t.Fatal("could not create isolated request identity")
	}
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Input       []json.RawMessage
			Tools       []map[string]any
			ToolChoice  map[string]string `json:"tool_choice"`
			Store       *bool
			Stream      bool
			Include     []string
			Max         int    `json:"max_output_tokens"`
			SafetyID    string `json:"safety_identifier"`
			PreviousID  string `json:"previous_response_id"`
			Temperature *float64
		}
		if r.URL.Path != "/v1/responses" || r.Header.Get("Authorization") != "Bearer go-fixture" ||
			r.Header.Get("X-Client-Request-Id") != "go-responses" || json.NewDecoder(r.Body).Decode(&body) != nil ||
			body.Store == nil || *body.Store || body.PreviousID != "" || body.SafetyID != user.Value() || body.Max != 4096 ||
			!slices.Equal(body.Include, []string{"reasoning.encrypted_content"}) || len(body.Input) < 2 {
			t.Error("Responses request lost route, bounded defaults, or privacy controls")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var first struct{ Role, Content string }
		if json.Unmarshal(body.Input[0], &first) != nil || first.Role != "developer" || first.Content != "go-instructions" {
			t.Error("Responses request did not place system instructions at the start")
		}
		switch call := requests.Add(1); call {
		case 1:
			if !body.Stream || len(body.Tools) != 2 || body.Tools[0]["strict"] != false || body.Tools[1]["type"] != "web_search" ||
				body.Tools[1]["name"] != nil || body.ToolChoice["name"] != "go_tool" || body.Temperature == nil {
				t.Error("Responses request lost the streaming or tool controls")
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("X-Request-Id", "go-trace")
			for _, frame := range []string{
				`{"type":"response.created","request_id":"go-responses","response":{"id":"go-response","model":"go-model"}}`,
				`{"type":"response.output_text.delta","delta":"go-text"}`,
				`{"type":"response.output_item.added","item":{"type":"web_search_call","id":"go-search"}}`,
				`{"type":"response.output_item.done","item":{"type":"web_search_call","id":"go-search"}}`,
				`{"type":"response.output_item.done","item":{"type":"reasoning","id":"go-reasoning","encrypted_content":"go-encrypted"}}`,
				`{"type":"response.output_item.added","item":{"type":"function_call","id":"go-item","call_id":"go-call","name":"go_tool"}}`,
				`{"type":"response.function_call_arguments.delta","item_id":"go-item","delta":"{\"name\":\"🍀\"}"}`,
				`{"type":"response.output_item.done","item":{"type":"function_call","id":"go-item","call_id":"go-call","name":"go_tool","arguments":"{\"name\":\"🍀\"}"}}`,
				`{"type":"response.completed","response":{"id":"go-response","model":"go-model","usage":{"input_tokens":10,"output_tokens":4,"input_tokens_details":{"cached_tokens":2,"cache_write_tokens":3},"output_tokens_details":{"reasoning_tokens":1}}}}`,
			} {
				_, _ = fmt.Fprintf(w, "data: %s\n\n", frame)
			}
		case 2, 3:
			if body.Stream {
				t.Error("one-shot Responses request asked for SSE")
			}
			var types []string
			for _, raw := range body.Input[2:] {
				var item struct{ Type, Output string }
				if json.Unmarshal(raw, &item) != nil || item.Type == "function_call_output" && item.Output != "go-tool-result" {
					t.Error("a replayed item lost its JSON shape or result text")
				}
				types = append(types, item.Type)
			}
			want := []string{"web_search_call", "reasoning", "function_call", "function_call_output"}
			if call == 3 {
				want = []string{"web_search_call", "function_call", "function_call_output"}
			}
			if !slices.Equal(types, want) {
				t.Error("reasoning replay did not preserve call order or model boundaries")
			}
			_, _ = fmt.Fprint(w, `{"id":"go-complete","status":"completed","model":"go-model","output":[{"type":"message","content":[{"type":"output_text","text":"go-complete-text"}]}],"usage":{"input_tokens":3,"output_tokens":2}}`)
		default:
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "data: {\"type\":\"response.output_text.delta\",\"request_id\":\"go-foreign\",\"delta\":\"go-untrusted\"}\n\n")
		}
	}))
	defer server.Close()
	provider, err := opencompat.New(opencompat.Config{Name: "openai", API: opencompat.Responses, Endpoint: server.URL + "/v1/responses",
		APIKey: "go-fixture", DefaultModel: "go-model"})
	if err != nil {
		t.Fatal("could not configure the Responses protocol fixture")
	}
	question, temperature := "go-question", 0.4
	input := ai.Chat{System: "go-instructions", RequestID: "go-responses", EndUserID: user, Temperature: &temperature,
		Messages:    []ai.Message{{Role: ai.User, Text: &question}},
		Tools:       []ai.Tool{{Name: "go_tool", Schema: json.RawMessage(`{"type":"object"}`)}},
		ToolChoice:  &ai.ToolChoice{Mode: ai.ToolNamed, Name: "go_tool"},
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-native"}},
		ExtraBody:   map[string]json.RawMessage{"store": json.RawMessage(`true`), "previous_response_id": json.RawMessage(`"go-other"`)}}
	var signature string
	var text strings.Builder
	var done, progress, search, usage bool
	err = provider.Chat(t.Context(), input, func(event ai.Event) error {
		switch event.Type {
		case "text":
			text.WriteString(event.Content)
		case "tool_input_delta":
			progress = event.ID == "go-call" && event.InputDelta == `{"name":"🍀"}` && event.Chars == 13
		case "usage":
			search = search || event.Usage.WebSearchRequests == 1
		case "tool_use":
			if event.ID == "go-call" && event.Name == "go_tool" && json.Valid(event.Input) {
				signature = event.Signature
			}
		case "done":
			done = event.Provider.ResponseID == "go-response" && event.Provider.TraceID == "go-trace"
			usage = event.Usage.InputTokens == 5 && event.Usage.OutputTokens == 4 && event.Usage.CachedTokens == 2 &&
				event.Usage.CacheCreationTokens == 3 && event.Usage.ReasoningTokens == 1 && event.Usage.WebSearchRequests == 1
		}
		return nil
	})
	if err != nil || text.String() != "go-text" || !done || !progress || !search || !usage || signature == "" {
		t.Fatal("Responses SSE did not preserve tool progress, metering, reasoning, or identity")
	}
	input.Messages = append(input.Messages,
		ai.Message{Role: ai.Assistant, Blocks: []ai.Block{{Type: "tool_use", ID: "go-call", Name: "go_tool", Signature: signature}}},
		ai.Message{Role: ai.User, Blocks: []ai.Block{{Type: "tool_result", ToolUseID: "go-call", Result: json.RawMessage(`"go-tool-result"`)}}})
	input.NonStreaming = true
	for _, model := range []string{"go-model", "go-other-model"} {
		input.Model = model
		text.Reset()
		if err := provider.Chat(t.Context(), input, func(event ai.Event) error {
			text.WriteString(event.Content)
			return nil
		}); err != nil || text.String() != "go-complete-text" {
			t.Fatal("one-shot Responses completion did not replay and read the tool result")
		}
	}
	input.NonStreaming = false
	text.Reset()
	if err := provider.Chat(t.Context(), input, func(event ai.Event) error {
		text.WriteString(event.Content)
		return nil
	}); !errors.Is(err, ai.ErrProvider) || text.Len() != 0 {
		t.Fatal("foreign request identity allowed text to reach the consumer")
	}
}

func TestOpenAIResponsesLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("enable live AI and configure OPENAI_API_KEY")
	}
	provider, err := opencompat.New(opencompat.Config{Name: "openai", API: opencompat.Responses,
		Endpoint: "https://api.openai.com/v1/responses", APIKey: os.Getenv("OPENAI_API_KEY"),
		DefaultModel: "gpt-6-luna", Timeout: 25 * time.Second})
	if err != nil {
		t.Fatal("could not configure the official Responses API")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 55*time.Second)
	defer cancel()
	prompt := "go-sandbox fixture. Reply with OK."
	for _, nonStreaming := range []bool{false, true} {
		var text, done bool
		input := ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, MaxTokens: 64, NonStreaming: nonStreaming}
		err := provider.Chat(ctx, input, func(event ai.Event) error {
			text = text || event.Type == "text" && event.Content != ""
			done = done || event.Type == "done" && event.Provider != nil && event.Provider.ResponseID != "" && event.Usage.OutputTokens > 0
			return nil
		})
		if err != nil || !text || !done {
			t.Fatalf("official Responses completion failed in non-streaming=%t mode: %v", nonStreaming, err)
		}
	}
}
