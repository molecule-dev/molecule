package opencompat_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
)

const openAIResponsesFixture = `{"id":"resp_go_reference","model":"go-model","status":"completed","output":[{"type":"web_search_call","id":"go-search","status":"completed"},{"type":"reasoning","id":"go-reasoning","encrypted_content":"go-opaque"},{"type":"function_call","id":"go-function","call_id":"go-call","name":"go_lookup","arguments":"{\"reference\":true}"},{"type":"message","content":[{"type":"output_text","text":"Go answer"}]}],"usage":{"input_tokens":21,"input_tokens_details":{"cached_tokens":6,"cache_write_tokens":2},"output_tokens":8,"output_tokens_details":{"reasoning_tokens":3}}}`

func TestOpenAIPublishedResponsesWire(t *testing.T) {
	body := make(chan json.RawMessage, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/responses" || r.Header.Get("Authorization") != "Bearer go-openai-fixture" ||
			r.Header.Get("X-Mol-Request-Id") != "go-openai-correlation" ||
			r.Header.Get("X-Client-Request-Id") != "go-openai-correlation" {
			t.Error("OpenAI Responses changed the endpoint or identity headers")
		}
		var request json.RawMessage
		if json.NewDecoder(r.Body).Decode(&request) != nil {
			t.Error("OpenAI Responses did not send JSON")
		}
		body <- request
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, openAIResponsesFixture)
	}))
	defer server.Close()
	provider, err := opencompat.New(opencompat.Config{Name: "openai", API: opencompat.Responses,
		Endpoint: server.URL + "/v1/responses", APIKey: "go-openai-fixture", DefaultModel: "go-model"})
	if err != nil {
		t.Fatal(err)
	}
	prompt := "Go prompt for the public reference."
	input := ai.Chat{RequestID: "go-openai-correlation", System: "Go system instruction", NonStreaming: true,
		Messages:    []ai.Message{{Role: ai.User, Text: &prompt}},
		Thinking:    &ai.Thinking{Effort: "low"},
		Tools:       []ai.Tool{{Name: "go_lookup", Description: "Go lookup", Schema: json.RawMessage(`{"type":"object"}`)}},
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-web-search", Options: map[string]json.RawMessage{"search_context_size": json.RawMessage(`"low"`)}}},
		ToolChoice:  &ai.ToolChoice{Mode: ai.ToolNamed, Name: "go_lookup"},
		ExtraBody:   map[string]json.RawMessage{"truncation": json.RawMessage(`"auto"`)}}
	var done, tool ai.Event
	err = provider.Chat(t.Context(), input, func(event ai.Event) error {
		switch event.Type {
		case "done":
			done = event
		case "tool_use":
			tool = event
		}
		return nil
	})
	if err != nil || done.Usage == nil || *done.Usage != (ai.Usage{InputTokens: 13, OutputTokens: 8, ReasoningTokens: 3,
		CachedTokens: 6, CacheCreationTokens: 2, WebSearchRequests: 1}) ||
		tool.ID != "go-call" || !strings.HasPrefix(tool.Signature, "openai-responses-items:v1:") ||
		!strings.Contains(tool.Signature, "go-opaque") || !strings.Contains(tool.Signature, "go-search") {
		t.Fatal("OpenAI Responses lost the usage or stateless reasoning replay contract")
	}
	request := <-body
	t.Run("published_provider", func(t *testing.T) {
		dir := os.Getenv("MOLECULE_TEST_OPENAI_CHAT_NODE_DIR")
		if dir == "" {
			t.Skip("requires the published OpenAI chat provider")
		}
		if !filepath.IsAbs(dir) {
			t.Fatal("configure an absolute path for the OpenAI chat reference")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedOpenAIResponses)
		command.Dir = dir
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_OPENAI_REQUEST=" + string(request), "GO_OPENAI_RESPONSE=" + openAIResponsesFixture}
		if err := command.Run(); err != nil {
			t.Fatal("the published OpenAI provider disagreed with the Go request or metering")
		}
	})
}

const publishedOpenAIResponses = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-openai';
globalThis.fetch=async (url,options)=>{
  assert.equal(String(url),'https://api.openai.com/v1/responses');
  assert.equal(new Headers(options.headers).get('X-Mol-Request-Id'),'go-openai-correlation');
  assert.deepEqual(JSON.parse(options.body),JSON.parse(process.env.GO_OPENAI_REQUEST));
  return Response.json(JSON.parse(process.env.GO_OPENAI_RESPONSE));
};
const provider=createProvider({apiKey:'go-openai-fixture',defaultModel:'go-model'});
const events=[];
for await(const event of provider.chat({requestId:'go-openai-correlation',system:'Go system instruction',stream:false,
  messages:[{role:'user',content:'Go prompt for the public reference.'}],thinking:{effort:'low'},
  tools:[{name:'go_lookup',description:'Go lookup',parameters:{type:'object'}}],
  serverTools:[{type:'web_search',name:'go-web-search',search_context_size:'low'}],
  toolChoice:{type:'tool',name:'go_lookup'},extraBody:{truncation:'auto'}})) events.push(event);
assert.deepEqual(events.map(event=>event.type),['tool_use','text','done']);
assert.deepEqual(events[0].input,{reference:true});
assert.ok(events[0].signature.includes('go-opaque') && events[0].signature.includes('go-search'));
assert.deepEqual(events[2].usage,{inputTokens:13,outputTokens:8,reasoningOutputTokens:3,
  cacheReadInputTokens:6,cacheCreationInputTokens:2,webSearchRequests:1});
`

func TestOpenAIResponsesWebSearchLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires opt-in and an OpenAI credential")
	}
	p, err := opencompat.New(opencompat.Config{Name: "openai", API: opencompat.Responses,
		Endpoint: "https://api.openai.com/v1/responses", APIKey: os.Getenv("OPENAI_API_KEY"),
		DefaultModel: "gpt-6-luna", Timeout: 70 * time.Second})
	if err != nil {
		t.Fatal("could not configure official OpenAI Responses")
	}
	prompt := "Use web search to verify the title of the IANA example domains page. Reply with the title and a link."
	input := ai.Chat{RequestID: "go-openai-live-search", MaxTokens: 800,
		Messages:    []ai.Message{{Role: ai.User, Text: &prompt}},
		ToolChoice:  &ai.ToolChoice{Mode: ai.ToolRequired},
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-openai-web-search"}}}
	var done ai.Event
	var text bool
	err = p.Chat(t.Context(), input, func(event ai.Event) error {
		text = text || event.Type == "text" && event.Content != ""
		if event.Type == "done" {
			done = event
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !text || done.Usage == nil || done.Usage.WebSearchRequests < 1 ||
		done.Usage.InputTokens < 1 || done.Usage.OutputTokens < 1 || done.Provider == nil || done.Provider.ResponseID == "" {
		t.Fatal("OpenAI Responses did not confirm actual metered search")
	}
}
