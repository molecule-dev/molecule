package opencompat_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

type moonshotResponsesFixture struct {
	open func(httpclient.Request) (httpclient.StreamResponse, error)
	do   func(httpclient.Request) (httpclient.Response, error)
}

func TestMoonshotNativeResponsesLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" {
		t.Skip("live Moonshot Responses verification is opt-in")
	}
	config, err := opencompat.Configuration("moonshot")
	if err != nil {
		t.Fatal("could not configure the Moonshot provider")
	}
	if config.APIKey == "" {
		t.Skip("the Moonshot credential is absent")
	}
	endpoint, err := url.Parse(config.Endpoint)
	if err != nil || endpoint.Scheme != "https" || (endpoint.Hostname() != "api.moonshot.ai" && endpoint.Hostname() != "api.moonshot.cn") {
		t.Skip("native Moonshot web search requires a deployment credential on an official HTTPS endpoint")
	}
	config.Timeout = 45 * time.Second
	provider, err := opencompat.New(config)
	if err != nil {
		t.Fatal("could not initialize the native Moonshot provider")
	}
	question := "Use the web search tool to look up today's weather forecast in Tokyo. Report the observed temperature and cite a public source."
	request := ai.Chat{RequestID: "go-moonshot-native-search", Model: "kimi-k3.1-pro", NonStreaming: true,
		Messages: []ai.Message{{Role: ai.User, Text: &question}}, Thinking: &ai.Thinking{Effort: "low"}, MaxTokens: 600,
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-public-search"}}}
	var done *ai.Usage
	var answer strings.Builder
	err = provider.Chat(t.Context(), request, func(event ai.Event) error {
		if event.Type == "text" {
			answer.WriteString(event.Content)
		}
		if event.Type == "done" {
			done = event.Usage
		}
		return nil
	})
	if err != nil {
		var upstream *httpclient.Error
		if errors.As(err, &upstream) {
			t.Fatalf("native Moonshot search failed with %s (HTTP %d)", upstream.Code, upstream.Status)
		}
		t.Fatalf("native Moonshot search failed (%T, incomplete: %t, provider error: %t)", err,
			errors.Is(err, ai.ErrIncomplete), errors.Is(err, ai.ErrProvider))
	}
	t.Run("authenticated_responses", func(t *testing.T) {
		if done == nil || done.OutputTokens < 1 {
			t.Fatal("native Moonshot Responses did not return a metered completion")
		}
	})
	t.Run("metered_search", func(t *testing.T) {
		if done == nil {
			t.Fatal("native Moonshot Responses did not complete")
		}
		if done.WebSearchRequests == 0 {
			t.Skip("the configured Moonshot deployment completed the request without a web search")
		}
		if answer.Len() == 0 {
			t.Fatal("the metered Moonshot search did not produce an answer")
		}
	})
}

func (f moonshotResponsesFixture) Open(_ context.Context, request httpclient.Request) (httpclient.StreamResponse, error) {
	return f.open(request)
}

func (f moonshotResponsesFixture) Do(_ context.Context, request httpclient.Request) (httpclient.Response, error) {
	return f.do(request)
}

func TestMoonshotNativeResponsesSearchAndReplay(t *testing.T) {
	const target = "https://api.moonshot.ai/v1/responses"
	identity, err := ai.DeriveEndUserID([]byte("go-moonshot-reference-enduser-key"), "go-moonshot-reference-enduser")
	if err != nil {
		t.Fatal("could not initialize the Moonshot privacy fixture")
	}
	verify := func(request httpclient.Request) map[string]any {
		t.Helper()
		body, ok := request.Body.(map[string]any)
		if !ok || request.URL != target || request.Header.Get("X-Mol-Request-Id") != "go-moonshot-responses" ||
			body["store"] != false || body["max_output_tokens"] != 4096 || body["instructions"] != "go-public-web-fixture" ||
			body["safety_identifier"] != identity.Value() || body["include"] != nil || body["tool_choice"] != nil || body["temperature"] != nil {
			t.Fatal("Moonshot Responses request lost its endpoint, model bounds, or privacy controls")
		}
		tools, ok := body["tools"].([]map[string]any)
		if !ok || len(tools) != 2 || tools[0]["type"] != "function" || tools[0]["strict"] != false || tools[1]["type"] != "web_search" || tools[1]["name"] != nil {
			t.Fatal("Moonshot Responses tools did not match the published shapes")
		}
		return body
	}
	transport := moonshotResponsesFixture{
		open: func(request httpclient.Request) (httpclient.StreamResponse, error) {
			if verify(request)["stream"] != true {
				t.Fatal("Moonshot did not request an SSE response")
			}
			frames := []string{
				`{"type":"response.created","response":{"id":"go-moonshot-search","model":"go-model"}}`,
				`{"type":"response.output_item.added","item":{"type":"web_search_call","id":"go-search"}}`,
				`{"type":"response.output_item.done","item":{"type":"web_search_call","id":"go-search","status":"completed"}}`,
				`{"type":"response.output_item.done","item":{"type":"reasoning","id":"go-summary","summary":[{"type":"summary_text","text":"go-summary"}]}}`,
				`{"type":"response.output_item.added","item":{"type":"function_call","id":"go-fn","call_id":"go-call","name":"go_tool"}}`,
				`{"type":"response.output_item.done","item":{"type":"function_call","id":"go-fn","call_id":"go-call","name":"go_tool","arguments":"{}"}}`,
				`{"type":"response.completed","response":{"id":"go-moonshot-search","usage":{"input_tokens":22,"output_tokens":7,"input_tokens_details":{"cached_tokens":5,"cache_write_tokens":4}}}}`,
			}
			return httpclient.StreamResponse{Status: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream"}},
				Body: io.NopCloser(strings.NewReader("data: " + strings.Join(frames, "\n\ndata: ") + "\n\n"))}, nil
		},
		do: func(request httpclient.Request) (httpclient.Response, error) {
			body := verify(request)
			var items []json.RawMessage
			encoded, _ := json.Marshal(body["input"])
			if body["stream"] != nil || json.Unmarshal(encoded, &items) != nil {
				t.Fatal("Moonshot non-streaming replay did not carry the original input")
			}
			var types []string
			for _, raw := range items[1:] {
				var item struct{ Type string }
				if json.Unmarshal(raw, &item) != nil {
					t.Fatal("the Moonshot replay item was invalid JSON")
				}
				types = append(types, item.Type)
			}
			if !slices.Equal(types, []string{"web_search_call", "reasoning", "function_call", "function_call_output"}) {
				t.Fatal("Moonshot replay lost its web search and reasoning history")
			}
			return httpclient.Response{Status: http.StatusOK, Body: []byte(`{"id":"go-done","status":"completed","usage":{"input_tokens":5,"output_tokens":1}}`)}, nil
		},
	}
	provider, err := opencompat.New(opencompat.Config{Name: "moonshot", Endpoint: "https://api.moonshot.ai/v1/chat/completions", DefaultModel: "go-model",
		APIKey: "go-moonshot-reference-key", Client: transport})
	if err != nil {
		t.Fatal("could not configure Moonshot Responses fixture")
	}
	question, temperature := "go-public-web-question", 0.4
	input := ai.Chat{RequestID: "go-moonshot-responses", System: "go-public-web-fixture", Temperature: &temperature, EndUserID: identity,
		Messages: []ai.Message{{Role: ai.User, Text: &question}}, Tools: []ai.Tool{{Name: "go_tool", Schema: json.RawMessage(`{"type":"object"}`)}},
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-web-search"}}, ToolChoice: &ai.ToolChoice{Mode: ai.ToolRequired}}
	var signature string
	var done *ai.Usage
	err = provider.Chat(t.Context(), input, func(event ai.Event) error {
		switch event.Type {
		case "tool_use":
			signature = event.Signature
		case "done":
			done = event.Usage
		}
		return nil
	})
	if err != nil || !strings.HasPrefix(signature, "moonshot-responses-items:v1:") || done == nil || done.WebSearchRequests != 1 ||
		done.InputTokens != 13 || done.CachedTokens != 5 || done.CacheCreationTokens != 4 {
		t.Fatal("Moonshot did not report the complete web search, replay, and usage state")
	}
	input.NonStreaming = true
	input.Messages = append(input.Messages,
		ai.Message{Role: ai.Assistant, Blocks: []ai.Block{{Type: "tool_use", ID: "go-call", Name: "go_tool", Input: json.RawMessage(`{}`), Signature: signature}}},
		ai.Message{Role: ai.User, Blocks: []ai.Block{{Type: "tool_result", ToolUseID: "go-call", Result: json.RawMessage(`"go-result"`)}}})
	if err := provider.Chat(t.Context(), input, func(ai.Event) error { return nil }); err != nil {
		t.Fatal("Moonshot could not replay a prior function call as a one-shot response")
	}
}
