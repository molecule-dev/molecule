package opencompat_test

import (
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestXaiNativeResponsesAndCompletionUsage(t *testing.T) {
	id, err := ai.DeriveEndUserID([]byte("go-xai-test-end-user-attribution"), "go-xai-test-user")
	if err != nil {
		t.Fatal(err)
	}
	verify := func(request httpclient.Request) {
		t.Helper()
		body, ok := request.Body.(map[string]any)
		if !ok || request.URL != "https://api.x.ai/v1/responses" || request.Header.Get("X-Mol-Request-Id") != "go-xai-fixture" || body["instructions"] != "go public search fixture" ||
			body["max_output_tokens"] != 4096 || body["store"] != false || body["user"] != id.Value() || body["safety_identifier"] != nil || body["include"] != nil {
			t.Fatal("XAI Responses changed its route, output cap, system prompt or attribution")
		}
		tools, ok := body["tools"].([]map[string]any)
		if !ok || len(tools) != 1 || tools[0]["type"] != "web_search" || tools[0]["name"] != nil {
			t.Fatal("the XAI server search marker is not vendor-native")
		}
	}
	transport := moonshotResponsesFixture{
		open: func(request httpclient.Request) (httpclient.StreamResponse, error) {
			verify(request)
			frames := []string{
				`{"type":"response.created","response":{"id":"go-response"}}`,
				`{"type":"response.output_item.added","item":{"type":"web_search_call","id":"go-search-item"}}`,
				`{"type":"response.output_text.delta","delta":"Go search answer"}`,
				`{"type":"response.completed","response":{"id":"go-response","usage":{"input_tokens":21,"output_tokens":8,"input_tokens_details":{"cached_tokens":5},"output_tokens_details":{"reasoning_tokens":3},"server_side_tool_usage_details":{"web_search_calls":2},"num_server_side_tools_used":7}}}`,
			}
			return httpclient.StreamResponse{Status: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream"}},
				Body: io.NopCloser(strings.NewReader("data: " + strings.Join(frames, "\n\ndata: ") + "\n\n"))}, nil
		},
		do: func(request httpclient.Request) (httpclient.Response, error) {
			if request.URL == "https://api.x.ai/v1/responses" {
				verify(request)
				return httpclient.Response{Status: http.StatusOK, Body: []byte(`{"status":"completed","id":"go-complete","output":[{"type":"web_search_call","id":"go-one"}],"usage":{"output_tokens":5,"server_side_tool_usage_details":{"web_search_calls":0},"num_server_side_tools_used":2}}`)}, nil
			}
			body := request.Body.(map[string]any)
			if !strings.HasSuffix(request.URL, "/v1/chat/completions") || body["reasoning_effort"] != "high" || body["tools"] != nil {
				t.Fatal("ordinary XAI chat did not retain the Chat Completions wire")
			}
			return httpclient.Response{Status: http.StatusOK, Body: []byte(`{"choices":[{"index":0,"finish_reason":"stop","message":{"content":"go output"}}],"usage":{"prompt_tokens":12,"completion_tokens":5,"completion_tokens_details":{"reasoning_tokens":2}}}`)}, nil
		},
	}
	provider, err := opencompat.New(opencompat.Config{Name: "xai", Endpoint: "https://api.x.ai/v1/chat/completions", APIKey: "go-fixture-credential",
		DefaultModel: "grok-4.7", Client: transport})
	if err != nil {
		t.Fatal(err)
	}
	prompt := "go public information"
	request := ai.Chat{RequestID: "go-xai-fixture", Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, System: "go public search fixture", EndUserID: id,
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-public-search"}}}
	result := func(p *opencompat.Provider, input ai.Chat) ai.Usage {
		t.Helper()
		var snapshot *ai.Usage
		err := p.Chat(t.Context(), input, func(event ai.Event) error {
			if event.Type == "done" {
				snapshot = event.Usage
			}
			return nil
		})
		if err != nil || snapshot == nil {
			t.Fatalf("XAI did not finish the selected chat transport: %v", err)
		}
		return *snapshot
	}
	if got := result(provider, request); got.WebSearchRequests != 2 || got.InputTokens != 16 || got.OutputTokens != 8 || got.ReasoningTokens != 3 || got.MeteredOutputTokens != nil {
		t.Fatal("XAI Responses did not meter vendor-reported searches and inclusive reasoning correctly")
	}
	request.NonStreaming = true
	if got := result(provider, request); got.WebSearchRequests != 0 {
		t.Fatal("XAI counted search-shaped items or an aggregate server-tool count as billed searches")
	}
	request.Thinking = &ai.Thinking{BudgetTokens: 8000}
	request.ServerTools = nil
	if got := result(provider, request); got.OutputTokens != 7 || got.ReasoningTokens != 2 || got.MeteredOutputTokens == nil || *got.MeteredOutputTokens != 5 {
		t.Fatal("XAI Chat Completions did not include reasoning while retaining the original meter")
	}
	proxy, err := opencompat.New(opencompat.Config{Name: "xai", Endpoint: "https://go-xai.example.test/v1/chat/completions", APIKey: "go-fixture-credential",
		DefaultModel: "grok-4.7", Client: transport})
	if err != nil {
		t.Fatal(err)
	}
	request.ServerTools = []ai.ServerTool{{Type: "web_search", Name: "go-public-search"}}
	if got := result(proxy, request); got.WebSearchRequests != 0 || got.OutputTokens != 7 {
		t.Fatal("an XAI-compatible proxy received a native server tool")
	}
	t.Run("published_provider", func(t *testing.T) {
		root := os.Getenv("MOLECULE_TEST_XAI_NODE_DIR")
		if root == "" {
			t.Skip("requires the published TypeScript XAI package")
		}
		if !filepath.IsAbs(root) {
			t.Fatal("configure an absolute path for the XAI reference")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedXai)
		command.Dir = root
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_END_USER_ID=" + id.Value()}
		if err := command.Run(); err != nil {
			t.Fatal("the published XAI package disagreed with the provider wire or metering fixture")
		}
	})
}

const publishedXai = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-xai';

const provider=createProvider({apiKey:'go-fixture-credential'});
const fixture={requestId:'go-xai-fixture',messages:[{role:'user',content:'go public information'}],system:'go public search fixture',endUserId:process.env.GO_END_USER_ID,stream:false};
globalThis.fetch=async(url,options)=>{
  const body=JSON.parse(options.body);
  assert.equal(new Headers(options.headers).get('X-Mol-Request-Id'),'go-xai-fixture');
  if (String(url)==='https://api.x.ai/v1/responses') {
    assert.equal(body.instructions,fixture.system);
    assert.equal(body.user,fixture.endUserId);
    assert.equal(body.store,false);
    assert.equal(body.max_output_tokens,4096);
    assert.equal(body.include,undefined);
    assert.deepEqual(body.tools,[{type:'web_search'}]);
    return Response.json({id:'go-complete',status:'completed',output:[],usage:{input_tokens:21,output_tokens:8,
      input_tokens_details:{cached_tokens:5},output_tokens_details:{reasoning_tokens:3},
      server_side_tool_usage_details:{web_search_calls:2},num_server_side_tools_used:7}});
  }
  assert.equal(String(url),'https://api.x.ai/v1/chat/completions');
  assert.equal(body.max_completion_tokens,4096);
  assert.equal(body.reasoning_effort,'high');
  assert.equal(body.temperature,undefined);
  return Response.json({choices:[{index:0,finish_reason:'stop',message:{content:'go output'}}],
    usage:{prompt_tokens:12,completion_tokens:5,completion_tokens_details:{reasoning_tokens:2}}});
};
const usage=async(input)=>{
  for await(const event of provider.chat(input)) {
    if(event.type==='error') assert.fail('unexpected provider error');
    if(event.type==='done') return event.usage;
  }
  assert.fail('the TypeScript provider emitted no completion');
};
const search=await usage({...fixture,serverTools:[{type:'web_search',name:'go-public-search'}]});
assert.deepEqual([search.inputTokens,search.outputTokens,search.reasoningOutputTokens,search.webSearchRequests],[16,8,3,2]);
const ordinary=await usage({...fixture,thinking:{budgetTokens:8000},temperature:0.7});
assert.deepEqual([ordinary.outputTokens,ordinary.reasoningOutputTokens,ordinary.meteredOutputTokens],[7,2,5]);
`

func TestXaiNativeResponsesLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" {
		t.Skip("live XAI Responses verification is opt-in")
	}
	config, err := opencompat.Configuration("xai")
	if err != nil {
		t.Fatal("could not resolve the XAI provider configuration")
	}
	if config.APIKey == "" {
		t.Skip("the XAI credential is absent")
	}
	endpoint, err := url.Parse(config.Endpoint)
	if err != nil || endpoint.Scheme != "https" || endpoint.Hostname() != "api.x.ai" {
		t.Skip("the live XAI probe requires the official HTTPS endpoint")
	}
	config.Timeout = 45 * time.Second
	provider, err := opencompat.New(config)
	if err != nil {
		t.Fatal("could not initialize the official XAI API")
	}
	prompt := "Use the web search tool once to find the current IANA description of example.com. Answer with one short sentence and cite the public source."
	request := ai.Chat{RequestID: "go-xai-native-responses", NonStreaming: true,
		Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, MaxTokens: 900,
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-public-search"}}}
	var usage *ai.Usage
	var text bool
	err = provider.Chat(t.Context(), request, func(event ai.Event) error {
		text = text || event.Type == "text" && event.Content != ""
		if event.Type == "done" {
			usage = event.Usage
		}
		return nil
	})
	if err != nil {
		var response *httpclient.Error
		if errors.As(err, &response) {
			t.Fatalf("the XAI Responses endpoint returned HTTP %d (%s)", response.Status, response.Code)
		}
		t.Fatalf("the XAI Responses request did not finish (%T)", err)
	}
	if usage == nil || usage.OutputTokens == 0 || !text {
		t.Fatal("XAI returned no metered text response")
	}
	t.Run("metered_search", func(t *testing.T) {
		if usage.WebSearchRequests == 0 {
			t.Skip("the XAI response did not report an actual web search")
		}
	})
}
