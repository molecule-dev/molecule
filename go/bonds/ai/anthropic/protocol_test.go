package anthropic

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/ai"
)

const messageFixture = `{"id":"msg_go_fixture","model":"claude-go-fixture","request_id":"go-correlation","stop_reason":"end_turn","content":[{"type":"thinking","thinking":"Go reasoning"},{"type":"text","text":"Go answer"}],"usage":{"input_tokens":12,"output_tokens":5,"output_tokens_details":{"thinking_tokens":2},"cache_read_input_tokens":4,"cache_creation_input_tokens":3,"speed":"fast","service_tier":"standard","server_tool_use":{"web_search_requests":2}}}`

func TestPublishedAnthropicMessages(t *testing.T) {
	t.Setenv("ANTHROPIC_API_KEY", "")
	var requests atomic.Int32
	body := make(chan json.RawMessage, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" || r.Header.Get("X-Mol-Request-Id") != "go-correlation" || r.Header.Get("X-Api-Key") != "" {
			t.Error("Anthropic changed the keyless endpoint or request identity")
		}
		if requests.Add(1) == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(529)
			return
		}
		var payload json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error("Anthropic did not send JSON")
		}
		body <- payload
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Request-Id", "go-trace")
		_, _ = io.WriteString(w, messageFixture)
	}))
	defer server.Close()

	var limits, waits []ai.RateLimitEvent
	p, err := New(Config{BaseURL: server.URL, Model: "claude-go-fixture", MaxTokens: 240,
		OnRateLimit: func(event ai.RateLimitEvent) { limits = append(limits, event) }})
	if err != nil {
		t.Fatal(err)
	}
	history, prompt := "Go history", "Go prompt"
	input := ai.Chat{RequestID: "go-correlation", NonStreaming: true, System: "Go instruction", CachePrompt: true,
		Messages: []ai.Message{
			{Role: ai.System, Text: &history},
			{Role: ai.User, Text: &prompt},
			{Role: ai.Assistant, Blocks: []ai.Block{{Type: "tool_use", ID: "go:lookup🗺", Name: "go_lookup", Input: json.RawMessage(`{"sample":1}`)}}},
			{Role: ai.User, Blocks: []ai.Block{
				{Type: "tool_result", ToolUseID: "go:lookup🗺", Result: json.RawMessage(`[{"type":"text","text":"Go result"}]`)},
				{Type: "audio", MediaType: "audio/wav"},
			}},
		},
		Tools:       []ai.Tool{{Name: "go_lookup", Description: "Go fixture", Schema: json.RawMessage(`{"type":"object"}`)}},
		ServerTools: []ai.ServerTool{{Type: "web_search_20250305", Name: "web_search", Options: map[string]json.RawMessage{"max_uses": json.RawMessage("1")}}},
		ToolChoice:  &ai.ToolChoice{Mode: ai.ToolAuto},
		Thinking:    &ai.Thinking{Effort: "high"},
		Speed:       ai.Fast,
		ExtraBody:   map[string]json.RawMessage{"top_p": json.RawMessage("0.8"), "max_tokens": json.RawMessage("2")},
		OnProviderWait: func(event ai.RateLimitEvent) {
			waits = append(waits, event)
		}}
	var done ai.Event
	err = p.Chat(t.Context(), input, func(event ai.Event) error {
		if event.Type == "done" {
			done = event
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 2 || len(limits) != 1 || len(waits) != 1 || !limits[0].WillRetry || limits[0].Status != 529 ||
		limits[0].RetryAfterSeconds == nil || *limits[0].RetryAfterSeconds != 0 {
		t.Fatal("Anthropic lost the bounded overload retry or notifications")
	}
	if done.Usage == nil || *done.Usage != (ai.Usage{InputTokens: 12, OutputTokens: 5, ReasoningTokens: 2,
		CachedTokens: 4, CacheCreationTokens: 3, WebSearchRequests: 2, Speed: "fast"}) ||
		done.Provider == nil || done.Provider.TraceID != "go-trace" || done.Provider.ResponseID != "msg_go_fixture" {
		t.Fatal("Anthropic lost usage or response identity")
	}
	wire := <-body
	t.Run("published_provider", func(t *testing.T) {
		directory := os.Getenv("MOLECULE_TEST_ANTHROPIC_NODE_DIR")
		if directory == "" {
			t.Skip("requires the published TypeScript Anthropic provider")
		}
		if !filepath.IsAbs(directory) {
			t.Fatal("configure an absolute path for the Anthropic reference")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedAnthropicFixture)
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_ANTHROPIC_REQUEST=" + string(wire), "GO_ANTHROPIC_RESPONSE=" + messageFixture}
		if err := command.Run(); err != nil {
			t.Fatal("the published Anthropic provider disagreed with the Go request or metering")
		}
	})
}

const publishedAnthropicFixture = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-anthropic';
globalThis.fetch=async(url,options)=>{
  assert.equal(String(url),'http://127.0.0.1:8000/v1/messages');
  assert.equal(new Headers(options.headers).get('X-Mol-Request-Id'),'go-correlation');
  assert.equal(new Headers(options.headers).get('Anthropic-Beta'),'fast-mode-2026-02-01');
  assert.equal(new Headers(options.headers).has('X-Api-Key'),false);
  assert.deepEqual(JSON.parse(options.body),JSON.parse(process.env.GO_ANTHROPIC_REQUEST));
  return Response.json(JSON.parse(process.env.GO_ANTHROPIC_RESPONSE));
};
const provider=createProvider({baseUrl:'http://127.0.0.1:8000',defaultModel:'claude-go-fixture',maxTokens:240});
const events=[];
for await(const event of provider.chat({requestId:'go-correlation',stream:false,system:'Go instruction',cacheControl:{type:'ephemeral'},
  messages:[{role:'system',content:'Go history'},{role:'user',content:'Go prompt'},
    {role:'assistant',content:[{type:'tool_use',id:'go:lookup🗺',name:'go_lookup',input:{sample:1}}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'go:lookup🗺',content:[{type:'text',text:'Go result'}]},
      {type:'audio',mediaType:'audio/wav'}]}],
  tools:[{name:'go_lookup',description:'Go fixture',parameters:{type:'object'}}],
  serverTools:[{type:'web_search_20250305',name:'web_search',max_uses:1}],
  toolChoice:'auto',thinking:{effort:'high'},speed:'fast',extraBody:{top_p:.8,max_tokens:2}})) events.push(event);
assert.deepEqual(events.map(event=>event.type),['thinking','text','done']);
assert.deepEqual(events.at(-1).usage,{inputTokens:12,outputTokens:5,reasoningOutputTokens:2,
  cacheReadInputTokens:4,cacheCreationInputTokens:3,speed:'fast',webSearchRequests:2});
`

func TestAnthropicRejectsForeignStreamIdentity(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: "+`{"type":"message_start","requestId":"go-other","message":{"id":"msg_do_not_forward","usage":{"input_tokens":3}}}`+"\n\n")
	}))
	defer server.Close()
	p, err := New(Config{BaseURL: server.URL, APIKey: "go-fixture-key"})
	if err != nil {
		t.Fatal(err)
	}
	prompt := "Go identity fixture"
	err = p.Chat(t.Context(), ai.Chat{RequestID: "go-expected", Messages: []ai.Message{{Role: ai.User, Text: &prompt}}}, func(ai.Event) error {
		t.Error("Anthropic emitted data owned by another request")
		return nil
	})
	if !errors.Is(err, errIdentity) {
		t.Fatal("Anthropic did not reject a foreign response")
	}
}

func TestAnthropicWebSearchLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" || os.Getenv("ANTHROPIC_API_KEY") == "" {
		t.Skip("requires opt-in and an Anthropic credential")
	}
	p, err := New(Config{Timeout: 90 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	prompt := "Use the web search tool once to verify the title of the IANA example domains page. Reply in one short sentence."
	input := ai.Chat{RequestID: "go-anthropic-public-search", MaxTokens: 600,
		Messages:    []ai.Message{{Role: ai.User, Text: &prompt}},
		ServerTools: []ai.ServerTool{{Type: "web_search_20250305", Name: "web_search", Options: map[string]json.RawMessage{"max_uses": json.RawMessage("1")}}}}
	var done ai.Event
	hasText := false
	err = p.Chat(t.Context(), input, func(event ai.Event) error {
		if event.Type == "done" {
			done = event
		}
		hasText = hasText || event.Type == "text" && event.Content != ""
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if done.Usage == nil || done.Usage.WebSearchRequests < 1 || done.Usage.InputTokens < 1 || done.Usage.OutputTokens < 1 ||
		done.Provider == nil || done.Provider.TraceID == "" || !hasText {
		t.Fatal("Anthropic did not produce a live, metered search result")
	}
}
