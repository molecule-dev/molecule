package google_test

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/google"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

const geminiFixture = `{"responseId":"go-gemini-completion","modelVersion":"gemini-3.1-pro-fixture","candidates":[{"finishReason":"STOP","groundingMetadata":{"webSearchQueries":["go reference"]},"content":{"parts":[{"toolCall":{"toolType":"GOOGLE_SEARCH_WEB","args":{"queries":["go one","go two"]}}},{"functionCall":{"name":"go_lookup","args":{"public":true}},"thoughtSignature":"Z28="},{"text":"go answer"}]}}],"usageMetadata":{"promptTokenCount":20,"cachedContentTokenCount":5,"candidatesTokenCount":7,"thoughtsTokenCount":2}}`

func TestGeminiPublishedSearchAndFunctionWire(t *testing.T) {
	requestBody := make(chan json.RawMessage, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1beta/models/gemini-3.1-pro-fixture:generateContent" || r.URL.RawQuery != "" ||
			r.Header.Get("X-Mol-Request-Id") != "go-gemini-request" || r.Header.Get("X-Goog-Api-Key") != "go-fixture-key" {
			t.Error("Gemini changed the configured endpoint or request headers")
		}
		var body json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error("Gemini did not receive a JSON request")
		}
		requestBody <- body
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, geminiFixture)
	}))
	defer server.Close()
	provider, err := google.New(google.Config{APIKey: "go-fixture-key", BaseURL: server.URL + "/v1beta", Model: "gemini-3.1-pro-fixture"})
	if err != nil {
		t.Fatal(err)
	}
	system, prompt := "Go history instruction", "Go public search fixture"
	input := ai.Chat{RequestID: "go-gemini-request", NonStreaming: true, System: "Go configured instruction", Temperature: new(0.1), MaxTokens: 100,
		Messages: []ai.Message{{Role: ai.System, Text: &system}, {Role: ai.User, Text: &prompt},
			{Role: ai.Assistant, Blocks: []ai.Block{{Type: "tool_use", ID: "go-previous", Name: "go_lookup", Input: json.RawMessage(`{}`), Signature: "foreign:go"}}},
			{Role: ai.User, Blocks: []ai.Block{{Type: "tool_result", ToolUseID: "go-previous", Result: json.RawMessage(`"{\"count\":1}"`)}}}},
		Tools:       []ai.Tool{{Name: "go_lookup", Description: "Go public fixture", Schema: json.RawMessage(`{"type":"object"}`)}},
		ServerTools: []ai.ServerTool{{Type: "google_search", Name: "go-search"}, {Type: "unsupported", Name: "go-stub"}},
		ToolChoice:  &ai.ToolChoice{Mode: ai.ToolNamed, Name: "go_lookup"}, Thinking: &ai.Thinking{Effort: "low", BudgetTokens: 8000},
		ExtraBody: map[string]json.RawMessage{"generationConfig": json.RawMessage(`{"topP":0.8,"maxOutputTokens":12}`), "contents": json.RawMessage(`[]`)}}
	var done ai.Event
	err = provider.Chat(t.Context(), input, func(event ai.Event) error {
		if event.Type == "done" {
			done = event
		}
		return nil
	})
	if err != nil || done.Usage == nil || done.Usage.InputTokens != 15 || done.Usage.CachedTokens != 5 || done.Usage.OutputTokens != 9 ||
		done.Usage.MeteredOutputTokens == nil || *done.Usage.MeteredOutputTokens != 7 || done.Usage.ReasoningTokens != 2 || done.Usage.WebSearchRequests != 2 {
		t.Fatalf("Gemini lost authoritative cache, reasoning, or search metering: %v", err)
	}
	body := <-requestBody
	var data struct {
		Contents   []struct{ Parts []map[string]any }
		Tools      []map[string]any
		Generation struct {
			MaxOutputTokens int
			ThinkingConfig  struct {
				Budget *int   `json:"thinkingBudget"`
				Level  string `json:"thinkingLevel"`
			}
		} `json:"generationConfig"`
		ToolConfig struct{ IncludeServerSideToolInvocations bool }
	}
	if json.Unmarshal(body, &data) != nil || len(data.Contents) != 3 || len(data.Tools) != 2 || !data.ToolConfig.IncludeServerSideToolInvocations ||
		data.Generation.MaxOutputTokens != 100 || data.Generation.ThinkingConfig.Level != "low" || data.Generation.ThinkingConfig.Budget != nil ||
		len(data.Contents[1].Parts) != 1 || data.Contents[1].Parts[0]["thoughtSignature"] != "skip_thought_signature_validator" {
		t.Fatal("Gemini did not preserve its native tool and thinking wire")
	}
	t.Run("published_provider", func(t *testing.T) {
		directory := os.Getenv("MOLECULE_TEST_GEMINI_NODE_DIR")
		if directory == "" {
			t.Skip("requires the published TypeScript Gemini provider")
		}
		if !filepath.IsAbs(directory) {
			t.Fatal("configure an absolute path for the Gemini reference")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedGeminiFixture)
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_GEMINI_REQUEST=" + string(body), "GO_GEMINI_RESPONSE=" + geminiFixture}
		if err := command.Run(); err != nil {
			t.Fatal("the published Gemini provider disagreed with the Go request or metering")
		}
	})
}

const publishedGeminiFixture = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-google';
globalThis.fetch=async(url,options)=>{
  assert.equal(String(url),'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-fixture:generateContent');
  assert.equal(new Headers(options.headers).get('X-Mol-Request-Id'),'go-gemini-request');
  assert.deepEqual(JSON.parse(options.body),JSON.parse(process.env.GO_GEMINI_REQUEST));
  return Response.json(JSON.parse(process.env.GO_GEMINI_RESPONSE));
};
const provider=createProvider({apiKey:'go-fixture-key',model:'gemini-3.1-pro-fixture'});
const events=[];
for await(const event of provider.chat({requestId:'go-gemini-request',stream:false,system:'Go configured instruction',temperature:.1,maxTokens:100,
  messages:[{role:'system',content:'Go history instruction'},{role:'user',content:'Go public search fixture'},
    {role:'assistant',content:[{type:'tool_use',id:'go-previous',name:'go_lookup',input:{},signature:'foreign:go'}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'go-previous',content:'{"count":1}'}]}],
  tools:[{name:'go_lookup',description:'Go public fixture',parameters:{type:'object'}}],
  serverTools:[{type:'google_search',name:'go-search'},{type:'unsupported',name:'go-stub'}],
  toolChoice:{type:'tool',name:'go_lookup'},thinking:{effort:'low',budgetTokens:8000},
  extraBody:{generationConfig:{topP:.8,maxOutputTokens:12},contents:[]}})) events.push(event);
assert.deepEqual(events.map(event=>event.type),['tool_use_start','tool_use','text','done']);
assert.deepEqual(events.at(-1).usage,{inputTokens:15,outputTokens:9,meteredOutputTokens:7,
  reasoningOutputTokens:2,cacheReadInputTokens:5,webSearchRequests:2});
`

func TestGeminiRetriesAndMergesStreamUsage(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Goog-Api-Key") != "" || r.URL.Query().Get("alt") != "sse" {
			t.Error("a keyless custom Gemini endpoint received provider credentials or lost SSE")
		}
		attempt := requests.Add(1)
		w.Header().Set("Retry-After", "0")
		switch attempt {
		case 1:
			w.WriteHeader(http.StatusInternalServerError)
		case 2:
			w.WriteHeader(http.StatusTooManyRequests)
		default:
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: "+geminiFixture+"\n\ndata: {\"usageMetadata\":{\"candidatesTokenCount\":8}}\n\ndata: [DONE]\n\n")
		}
	}))
	defer server.Close()
	t.Setenv("GOOGLE_AI_API_KEY", "")
	var limits, waits []ai.RateLimitEvent
	provider, err := google.New(google.Config{BaseURL: server.URL, Model: "gemini-3.1-pro-fixture",
		OnRateLimit: func(event ai.RateLimitEvent) { limits = append(limits, event) }})
	if err != nil {
		t.Fatal(err)
	}
	prompt := "Go retry fixture"
	var usage *ai.Usage
	err = provider.Chat(t.Context(), ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &prompt}},
		OnProviderWait: func(event ai.RateLimitEvent) { waits = append(waits, event) }}, func(event ai.Event) error {
		if event.Type == "done" {
			usage = event.Usage
		}
		return nil
	})
	if err != nil || requests.Load() != 3 || len(limits) != 1 || limits[0].Attempt != 2 || !limits[0].WillRetry ||
		len(waits) != 2 || usage == nil || usage.InputTokens != 15 || usage.OutputTokens != 10 || usage.WebSearchRequests != 2 {
		t.Fatalf("Gemini did not retry the transient faults and preserve incremental usage: %v", err)
	}
}

func TestGeminiDefaultModelAndThinkingAllowList(t *testing.T) {
	// gemini-helium carries no version number, so the version-based allow-list
	// does not reach it on its own: without its explicit alternative the effort
	// level was silently never sent (2026-12-18). A pre-thinking id must still
	// send none — the provider refuses the block there.
	type captured struct {
		path string
		body struct {
			Generation struct {
				Thinking *struct {
					Level string `json:"thinkingLevel"`
				} `json:"thinkingConfig"`
			} `json:"generationConfig"`
		}
	}
	sent := make(chan captured, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request captured
		request.path = r.URL.Path
		if err := json.NewDecoder(r.Body).Decode(&request.body); err != nil {
			t.Error("Gemini did not receive a JSON request")
		}
		sent <- request
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, geminiFixture)
	}))
	defer server.Close()
	t.Setenv("GOOGLE_AI_MODEL", "")
	provider, err := google.New(google.Config{APIKey: "go-fixture-key", BaseURL: server.URL + "/v1beta"})
	if err != nil {
		t.Fatal(err)
	}
	prompt := "Go thinking fixture"
	for _, model := range []string{"", "gemini-2.0-flash"} {
		err = provider.Chat(t.Context(), ai.Chat{NonStreaming: true, Model: model, MaxTokens: 100,
			Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, Thinking: &ai.Thinking{Effort: "minimal", BudgetTokens: 8000}},
			func(ai.Event) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
	}
	defaultRequest, oldRequest := <-sent, <-sent
	if defaultRequest.path != "/v1beta/models/gemini-helium:generateContent" || defaultRequest.body.Generation.Thinking == nil ||
		defaultRequest.body.Generation.Thinking.Level != "minimal" || oldRequest.path != "/v1beta/models/gemini-2.0-flash:generateContent" ||
		oldRequest.body.Generation.Thinking != nil {
		t.Fatalf("Gemini default model or thinking allow-list changed: %+v %+v", defaultRequest, oldRequest)
	}
}

func TestGeminiGroundedSearchLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" || os.Getenv("GOOGLE_AI_API_KEY") == "" {
		t.Skip("live Gemini grounding verification requires credentials and explicit opt-in")
	}
	base := os.Getenv("GOOGLE_AI_BASE_URL")
	if base != "" {
		address, err := url.Parse(base)
		if err != nil || address.Scheme != "https" || address.Hostname() != "generativelanguage.googleapis.com" {
			t.Skip("the live check requires the official Gemini HTTPS API")
		}
	}
	provider, err := google.New(google.Config{Timeout: 55 * time.Second})
	if err != nil {
		t.Fatal("could not initialize Gemini grounding")
	}
	prompt := "Use Google Search to find the IANA page describing example.com. Give one short sentence and cite IANA."
	input := ai.Chat{RequestID: "go-gemini-public-search", NonStreaming: true, MaxTokens: 1000,
		Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, ServerTools: []ai.ServerTool{{Type: "google_search", Name: "go-public-search"}}}
	var done *ai.Usage
	var answer strings.Builder
	err = provider.Chat(t.Context(), input, func(event ai.Event) error {
		if event.Type == "done" {
			done = event.Usage
		}
		if event.Type == "text" {
			answer.WriteString(event.Content)
		}
		return nil
	})
	if err != nil {
		var failure *httpclient.Error
		if errors.As(err, &failure) {
			t.Fatalf("Gemini grounding returned HTTP %d (%s)", failure.Status, failure.Code)
		}
		t.Fatalf("Gemini did not complete its grounded response (%T)", err)
	}
	if done == nil || done.WebSearchRequests == 0 || answer.Len() == 0 {
		t.Fatal("Gemini did not return a completed response with metered Google Search")
	}
}
