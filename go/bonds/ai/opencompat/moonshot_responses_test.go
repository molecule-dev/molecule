package opencompat_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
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
	provider := newLiveMoonshot(t)
	question := "Run one web_search for the latest published European Central Bank EUR-to-USD reference rate. Use the live source to report the publication date, rate, and ECB URL. If the live source is unavailable, say so."
	request := ai.Chat{RequestID: "go-moonshot-native-stream-search", Model: "kimi-k3.1-pro",
		Messages: []ai.Message{{Role: ai.User, Text: &question}}, Thinking: &ai.Thinking{Effort: "low"}, MaxTokens: 1200,
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-public-search"}}}
	var done *ai.Usage
	var answer strings.Builder
	err := provider.Chat(t.Context(), request, func(event ai.Event) error {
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

func newLiveMoonshot(t *testing.T) *opencompat.Provider {
	t.Helper()
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" {
		t.Skip("live Moonshot verification is opt-in")
	}
	config, err := opencompat.Configuration("moonshot")
	if err != nil {
		t.Fatal("could not configure the Moonshot provider")
	}
	if config.APIKey == "" {
		t.Skip("the Moonshot credential is absent")
	}
	endpoint, err := url.Parse(config.Endpoint)
	if err != nil || endpoint.Scheme != "https" || endpoint.Port() != "" && endpoint.Port() != "443" ||
		endpoint.Hostname() != "api.moonshot.ai" && endpoint.Hostname() != "api.moonshot.cn" {
		t.Skip("live Moonshot verification requires an official HTTPS endpoint")
	}
	config.Timeout = 80 * time.Second
	provider, err := opencompat.New(config)
	if err != nil {
		t.Fatal("could not initialize the native Moonshot provider")
	}
	return provider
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
	frames := []string{
		`{"type":"response.created","response":{"id":"go-moonshot-search","model":"go-model"}}`,
		`{"type":"response.output_item.added","item":{"type":"web_search_call","id":"go-search"}}`,
		`{"type":"response.output_item.done","item":{"type":"web_search_call","id":"go-search","status":"completed"}}`,
		`{"type":"response.output_item.done","item":{"type":"reasoning","id":"go-summary","summary":[{"type":"summary_text","text":"go-summary"}]}}`,
		`{"type":"response.output_item.added","item":{"type":"function_call","id":"go-fn","call_id":"go-call","name":"go_tool"}}`,
		`{"type":"response.output_item.done","item":{"type":"function_call","id":"go-fn","call_id":"go-call","name":"go_tool","arguments":"{}"}}`,
		`{"type":"response.completed","response":{"id":"go-moonshot-search","usage":{"input_tokens":22,"output_tokens":7,"input_tokens_details":{"cached_tokens":5,"cache_write_tokens":4}}}}`,
	}
	stream := "data: " + strings.Join(frames, "\n\ndata: ") + "\n\n"
	const complete = `{"id":"go-done","status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":1}}`
	var streamed, replayed map[string]any
	transport := moonshotResponsesFixture{
		open: func(request httpclient.Request) (httpclient.StreamResponse, error) {
			streamed = verify(request)
			if streamed["stream"] != true {
				t.Fatal("Moonshot did not request an SSE response")
			}
			return httpclient.StreamResponse{Status: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream"}},
				Body: io.NopCloser(strings.NewReader(stream))}, nil
		},
		do: func(request httpclient.Request) (httpclient.Response, error) {
			replayed = verify(request)
			var items []json.RawMessage
			encoded, _ := json.Marshal(replayed["input"])
			if replayed["stream"] != nil || json.Unmarshal(encoded, &items) != nil || len(items) == 0 {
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
			return httpclient.Response{Status: http.StatusOK, Body: []byte(complete)}, nil
		},
	}
	provider, err := opencompat.New(opencompat.Config{Name: "moonshot", Endpoint: "https://api.moonshot.ai/v1/chat/completions", DefaultModel: "go-model",
		APIKey: "go-moonshot-reference-key", Client: transport})
	if err != nil {
		t.Fatal("could not configure Moonshot Responses fixture")
	}
	question, temperature := "go-public-web-question", 0.4
	input := ai.Chat{RequestID: "go-moonshot-responses", System: "go-public-web-fixture", Temperature: &temperature, EndUserID: identity,
		Messages: []ai.Message{{Role: ai.User, Text: &question}}, Tools: []ai.Tool{{Name: "go_tool", Description: "go-tool fixture", Schema: json.RawMessage(`{"type":"object"}`)}},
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
	t.Run("published_provider", func(t *testing.T) {
		directory := os.Getenv("MOLECULE_TEST_MOONSHOT_NODE_DIR")
		if directory == "" {
			t.Skip("requires the pinned TypeScript Moonshot provider")
		}
		if !filepath.IsAbs(directory) {
			t.Fatal("configure an absolute path for the Moonshot reference")
		}
		fixture, err := json.Marshal(map[string]any{
			"target": target, "identity": identity.Value(), "stream": stream, "complete": json.RawMessage(complete),
			"streamed": streamed, "replayed": replayed, "usage": done, "signature": signature,
		})
		if err != nil {
			t.Fatal(err)
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedMoonshotResponses)
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_MOONSHOT_RESPONSES_FIXTURE=" + string(fixture)}
		if err := command.Run(); err != nil {
			t.Fatal("the published Moonshot provider disagreed with its Go Responses wire, replay, or usage")
		}
	})
}

func TestMoonshotK3EffortLevels(t *testing.T) {
	// kimi-k3.2-flash adds medium and xhigh to the three levels of the other K3 ids,
	// on both transports. Only a level the model documents is sent: Moonshot answers
	// an undocumented one with 200 and ignores it, so the turn would run at the
	// upstream default, max. The allow-list is read from the CATALOG id although the
	// wire carries the mapped one.
	cases := []struct {
		model, effort string
		sent          any
	}{
		{"kimi-k3.2-flash", "low", "low"},
		{"kimi-k3.2-flash", "medium", "medium"},
		{"kimi-k3.2-flash", "high", "high"},
		{"kimi-k3.2-flash", "xhigh", "xhigh"},
		{"kimi-k3.2-flash", "max", "max"},
		{"kimi-k3.1-pro", "medium", nil},
		{"kimi-k3.1-pro-highspeed", "xhigh", nil},
		{"kimi-k3", "medium", nil},
	}
	const chatReply = `{"id":"go-chat","choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}`
	const searchReply = `{"id":"go-done","status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":1}}`
	for _, search := range []bool{false, true} {
		for _, test := range cases {
			label := test.model + "/" + test.effort
			if search {
				label += " (responses)"
			} else {
				label += " (chat completions)"
			}
			var captured map[string]any
			transport := moonshotResponsesFixture{
				open: func(request httpclient.Request) (httpclient.StreamResponse, error) {
					captured = request.Body.(map[string]any)
					return httpclient.StreamResponse{Status: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream"}},
						Body: io.NopCloser(strings.NewReader("data: " + searchReply + "\n\n"))}, nil
				},
				do: func(request httpclient.Request) (httpclient.Response, error) {
					captured = request.Body.(map[string]any)
					body := chatReply
					if strings.HasSuffix(request.URL, "/v1/responses") {
						body = searchReply
					}
					return httpclient.Response{Status: http.StatusOK, Body: []byte(body)}, nil
				},
			}
			provider, err := opencompat.New(opencompat.Config{Name: "moonshot", Endpoint: "https://api.moonshot.ai/v1/chat/completions",
				DefaultModel: "go-model", APIKey: "go-test-only", Client: transport,
				ModelAliases: map[string]string{"kimi-k3.2-flash": "go-upstream"}})
			if err != nil {
				t.Fatal("could not configure the Moonshot effort fixture")
			}
			question := "go-effort-question"
			input := ai.Chat{RequestID: "go-moonshot-effort", NonStreaming: true, Model: test.model,
				Messages: []ai.Message{{Role: ai.User, Text: &question}}, Thinking: &ai.Thinking{Effort: test.effort}}
			if search {
				input.ServerTools = []ai.ServerTool{{Type: "web_search", Name: "go-web-search"}}
			}
			if err := provider.Chat(t.Context(), input, func(ai.Event) error { return nil }); err != nil {
				t.Fatalf("%s: %v", label, err)
			}
			wantModel := test.model
			if test.model == "kimi-k3.2-flash" {
				wantModel = "go-upstream"
			}
			if captured["model"] != wantModel {
				t.Fatalf("%s: the outbound model is %v, want %s", label, captured["model"], wantModel)
			}
			if search {
				var got any
				if reasoning, ok := captured["reasoning"].(map[string]string); ok {
					got = reasoning["effort"]
				}
				if got != test.sent {
					t.Fatalf("%s: reasoning.effort is %v, want %v", label, got, test.sent)
				}
			} else if captured["reasoning_effort"] != test.sent {
				t.Fatalf("%s: reasoning_effort is %v, want %v", label, captured["reasoning_effort"], test.sent)
			}
		}
	}
}

const publishedMoonshotResponses = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-moonshot';
const go = JSON.parse(process.env.GO_MOONSHOT_RESPONSES_FIXTURE);
const key = 'go-moonshot-reference-key';
const provider = createProvider({apiKey:key, defaultModel:'go-model'});
const messages = [{role:'user',content:'go-public-web-question'}];
const options = {requestId:'go-moonshot-responses', system:'go-public-web-fixture', temperature:0.4,
  endUserId:go.identity, messages, tools:[{name:'go_tool',description:'go-tool fixture',parameters:{type:'object'}}],
  serverTools:[{type:'web_search',name:'go-web-search'}], toolChoice:'required'};
let requests = 0;
globalThis.fetch = async (address, request) => {
  const headers = new Headers(request.headers);
  assert.equal(String(address), go.target);
  assert.equal(headers.get('authorization'), 'Bearer '+key);
  assert.equal(headers.get('x-mol-request-id'), options.requestId);
  const body = JSON.parse(request.body);
  if (requests++ === 0) {
    assert.deepEqual(body, go.streamed);
    return new Response(go.stream, {headers:{'content-type':'text/event-stream'}});
  }
  assert.deepEqual(body, go.replayed);
  return Response.json(go.complete);
};
let signature;
for await (const event of provider.chat(options)) {
  if (event.type === 'tool_use') signature = event.signature;
  if (event.type === 'done') assert.deepEqual(event.usage, go.usage);
}
assert.match(signature, /^moonshot-responses-items:v1:/);
for (const replay of [signature, go.signature]) {
  const history = [...messages,
    {role:'assistant',content:[{type:'tool_use',id:'go-call',name:'go_tool',input:{},signature:replay}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'go-call',content:'go-result'}]}];
  let complete = false;
  for await (const event of provider.chat({...options,messages:history,stream:false})) {
    if (event.type === 'done') complete = true;
  }
  assert.equal(complete, true);
}
assert.equal(requests, 3);
`
