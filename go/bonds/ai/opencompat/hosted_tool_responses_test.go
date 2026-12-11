package opencompat_test

import (
	"context"
	"encoding/json"
	"errors"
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
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestAlibabaAndMiniMaxNativeToolResponses(t *testing.T) {
	const id = "go-response-correlation"
	for _, sample := range []struct {
		name, endpoint, response string
		want                     ai.Usage
	}{
		{"alibaba", "https://dashscope-us.aliyuncs.com/compatible-mode", `{"id":"go-qwen-response","status":"completed","output":[{"type":"web_search_call","id":"go-search"}],"usage":{"input_tokens":22,"output_tokens":7,"input_tokens_details":{"cached_tokens":5,"cache_write_tokens":3},"x_tools":{"web_search":{"count":2}}},"tool_usage":{"web_search":{"num_requests":4}}}`,
			ai.Usage{InputTokens: 14, OutputTokens: 7, CachedTokens: 5, CacheCreationTokens: 3, WebSearchRequests: 4}},
		{"minimax", "https://api.minimax.io", `{"id":"go-minimax-response","status":"completed","metadata":{"mol_request_id":"go-response-correlation"},"output":[{"type":"web_search_call","id":"go-search-one"},{"type":"web_search_call","id":"go-search-two"}],"usage":{"input_tokens":17,"output_tokens":6,"input_tokens_details":{"cached_tokens":2}}}`,
			ai.Usage{InputTokens: 15, OutputTokens: 6, CachedTokens: 2, WebSearchRequests: 2}},
	} {
		t.Run(sample.name, func(t *testing.T) {
			endUser, err := ai.DeriveEndUserID([]byte("go-hosted-test-user-attribution-key"), "go-tool-responses-test-user")
			if err != nil {
				t.Fatal(err)
			}
			response := sample.response
			transport := moonshotResponsesFixture{do: func(request httpclient.Request) (httpclient.Response, error) {
				body := request.Body.(map[string]any)
				if request.URL != sample.endpoint+"/v1/responses" || request.Header.Get("X-Mol-Request-Id") != id ||
					body["instructions"] != "Go public answer" || body["max_output_tokens"] != 4096 || body["store"] != false ||
					body["stream"] != nil || body["user"] != endUser.Value() || body["include"] != nil || body["safety_identifier"] != nil {
					t.Fatal("the hosted Responses request lost its native endpoint or fields")
				}
				tools, ok := body["tools"].([]map[string]any)
				if !ok || len(tools) != 1 || len(tools[0]) != 1 || tools[0]["type"] != "web_search" {
					t.Fatal("the hosted Responses request did not use the vendor's search tool")
				}
				if sample.name == "minimax" {
					metadata, ok := body["metadata"].(map[string]json.RawMessage)
					if !ok || string(metadata["mol_request_id"]) != `"`+id+`"` || string(metadata["go_fixture"]) != `"go-public-label"` {
						t.Fatal("MiniMax did not preserve metadata and bind its authoritative request ID")
					}
				}
				return httpclient.Response{Status: http.StatusOK, Body: []byte(response)}, nil
			}}
			provider, err := opencompat.New(opencompat.Config{Name: sample.name, Endpoint: sample.endpoint + "/v1/chat/completions",
				DefaultModel: "go-model-fixture", APIKey: "go-fixture-credential", Client: transport})
			if err != nil {
				t.Fatal(err)
			}
			prompt := "Go vendor search fixture"
			input := ai.Chat{RequestID: id, Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, NonStreaming: true,
				System: "Go public answer", EndUserID: endUser, ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-web-search"}}}
			if sample.name == "minimax" {
				input.ExtraBody = map[string]json.RawMessage{"metadata": json.RawMessage(`{"go_fixture":"go-public-label","mol_request_id":"go-untrusted"}`)}
			}
			var completion *ai.Usage
			err = provider.Chat(t.Context(), input, func(event ai.Event) error {
				if event.Type == "done" {
					completion = event.Usage
				}
				return nil
			})
			if err != nil || completion == nil || *completion != sample.want {
				t.Fatalf("the vendor usage did not preserve cache costs and authoritative search counts: %v", err)
			}
			if sample.name == "minimax" {
				response = strings.Replace(response, id, "go-wrong-correlation", 1)
				if err := provider.Chat(t.Context(), input, func(ai.Event) error { return nil }); !errors.Is(err, ai.ErrProvider) {
					t.Fatal("a mismatched MiniMax response was not rejected")
				}
			}
			t.Run("published_provider", func(t *testing.T) {
				root := os.Getenv("MOLECULE_TEST_HOSTED_TOOL_RESPONSES_NODE_DIR")
				if root == "" {
					t.Skip("requires the published TypeScript chat packages")
				}
				if !filepath.IsAbs(root) {
					t.Fatal("configure an absolute path for the chat reference")
				}
				command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedHostedToolResponses)
				command.Dir = root
				command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_PROVIDER_NAME=" + sample.name, "GO_PROVIDER_ENDPOINT=" + sample.endpoint,
					"GO_PROVIDER_RESPONSE=" + sample.response, "GO_PROVIDER_WANT=" + eventUsage(t, sample.want), "GO_END_USER_ID=" + endUser.Value()}
				if err := command.Run(); err != nil {
					t.Fatal("the published provider disagreed with the native Responses wire or metering")
				}
			})
		})
	}
}

func eventUsage(t *testing.T, usage ai.Usage) string {
	t.Helper()
	data, err := json.Marshal(usage)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

const publishedHostedToolResponses = `
import assert from 'node:assert/strict';
const name=process.env.GO_PROVIDER_NAME;
assert.ok(name==='alibaba'||name==='minimax');
const {createProvider}=await import('@molecule/api-ai-'+name);
const fixture={requestId:'go-response-correlation',messages:[{role:'user',content:'Go vendor search fixture'}],system:'Go public answer',
  endUserId:process.env.GO_END_USER_ID,serverTools:[{type:'web_search',name:'go-web-search'}],stream:false};
if(name==='minimax') fixture.extraBody={metadata:{go_fixture:'go-public-label',mol_request_id:'go-untrusted'}};
globalThis.fetch=async(url,options)=>{
  assert.equal(String(url),process.env.GO_PROVIDER_ENDPOINT+'/v1/responses');
  assert.equal(new Headers(options.headers).get('X-Mol-Request-Id'),fixture.requestId);
  const body=JSON.parse(options.body);
  assert.equal(body.instructions,fixture.system);
  assert.equal(body.max_output_tokens,4096);
  assert.equal(body.store,false);
  assert.equal(body.user,fixture.endUserId);
  assert.deepEqual(body.tools,[{type:'web_search'}]);
  if(name==='minimax') assert.deepEqual(body.metadata,{go_fixture:'go-public-label',mol_request_id:fixture.requestId});
  return Response.json(JSON.parse(process.env.GO_PROVIDER_RESPONSE));
};
const connection=createProvider({apiKey:'go-fixture-credential'});
let observed;
for await(const event of connection.chat(fixture)) {
  assert.notEqual(event.type,'error');
  if(event.type==='done') observed=event.usage;
}
assert.ok(observed);
const expected=JSON.parse(process.env.GO_PROVIDER_WANT);
for(const [field,value] of Object.entries(expected)) assert.equal(observed[field],value);
`

func TestAlibabaAndMiniMaxChatCompletions(t *testing.T) {
	for _, sample := range []struct {
		name, model, thinking, response string
		vision, expectsTemplate         bool
		usage                           ai.Usage
	}{
		{"alibaba", "qwen4-max", "", `{"cached_tokens":3,"cache_creation_input_tokens":4,"cache_write_tokens":99}`,
			true, true, ai.Usage{InputTokens: 13, OutputTokens: 6, CachedTokens: 3, CacheCreationTokens: 4}},
		{"minimax", "minimax-m2.7", "", `{"cached_tokens":3}`, false, false, ai.Usage{InputTokens: 17, OutputTokens: 6, CachedTokens: 3}},
		{"minimax", "minimax-m3", "disabled", `{"cached_tokens":3}`, true, true, ai.Usage{InputTokens: 17, OutputTokens: 6, CachedTokens: 3}},
		{"minimax", "minimax-m4", "adaptive", `{"cached_tokens":3}`, true, false, ai.Usage{InputTokens: 17, OutputTokens: 6, CachedTokens: 3}},
	} {
		t.Run(sample.model, func(t *testing.T) {
			fixture := func(request httpclient.Request) (httpclient.Response, error) {
				body := request.Body.(map[string]any)
				if body["model"] != "go-rehosted-model" || body["max_completion_tokens"] != 4096 || body["tool_choice"] != ai.ToolRequired {
					t.Fatal("the vendor lost the model alias, token limit, or required tool choice")
				}
				messages := body["messages"].([]map[string]any)
				if len(messages) != 3 || messages[1]["role"] != "tool" {
					t.Fatal("the tool result did not precede its attachments")
				}
				system := messages[0]["content"].([]map[string]any)[0]
				parts := messages[2]["content"].([]map[string]any)
				partCount := 1
				if sample.vision {
					partCount++
				}
				if system["cache_control"].(map[string]string)["type"] != "ephemeral" || len(parts) != partCount ||
					parts[len(parts)-1]["text"] != "[Document attachment (application/pdf) — not supported by this provider]" {
					t.Fatal("the cache-control marker or attachment handling changed")
				}
				if sample.vision && parts[0]["image_url"].(map[string]string)["url"] != "data:image/png;base64,Z28=" {
					t.Fatal("the vision-capable model dropped its image")
				}
				thinking, _ := body["thinking"].(map[string]string)
				_, template := body["chat_template_kwargs"]
				if thinking["type"] != sample.thinking || template != sample.expectsTemplate ||
					sample.name == "alibaba" && body["enable_thinking"] != false || sample.name == "minimax" && body["reasoning_split"] != true {
					t.Fatal("the vendor did not preserve the model's supported thinking controls")
				}
				return httpclient.Response{Status: http.StatusOK, Body: []byte(`{"id":"go-chat","choices":[{"index":0,"finish_reason":"stop","message":{"content":"go answer","reasoning_content":"go reason"}}],"usage":{"prompt_tokens":20,"completion_tokens":6,"prompt_tokens_details":` + sample.response + `}}`)}, nil
			}
			provider, err := opencompat.New(opencompat.Config{Name: sample.name, Endpoint: "https://go-fixture.invalid/v1/chat/completions",
				DefaultModel: sample.model, APIKey: "go-fixture-credential", ModelAliases: map[string]string{sample.model: "go-rehosted-model"},
				Client: moonshotResponsesFixture{do: fixture}})
			if err != nil {
				t.Fatal(err)
			}
			input := ai.Chat{System: "Go cache fixture", CachePrompt: true, NonStreaming: true, Messages: []ai.Message{{Role: ai.User, Blocks: []ai.Block{
				{Type: "tool_result", ToolUseID: "go-attachment", Result: json.RawMessage(`"go fixture result"`)},
				{Type: "image", MediaType: "image/png", Data: "Z28="}, {Type: "document", MediaType: "application/pdf"},
			}}}, Tools: []ai.Tool{{Name: "go_fixture", Schema: json.RawMessage(`{"type":"object"}`)}},
				ToolChoice: &ai.ToolChoice{Mode: ai.ToolRequired}}
			var types []string
			var metering *ai.Usage
			err = provider.Chat(t.Context(), input, func(event ai.Event) error {
				types = append(types, event.Type)
				if event.Type == "done" {
					metering = event.Usage
				}
				return nil
			})
			if err != nil || !slices.Equal(types, []string{"thinking", "text", "usage", "done"}) || metering == nil || *metering != sample.usage {
				t.Fatalf("the provider lost reasoning order or cache accounting: %v", err)
			}
		})
	}
}

func TestAlibabaAndMiniMaxNativeToolResponsesLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" {
		t.Skip("live hosted Responses verification is opt-in")
	}
	for _, name := range []string{"alibaba", "minimax"} {
		t.Run(name, func(t *testing.T) {
			config, err := opencompat.Configuration(name)
			if err != nil {
				t.Fatal("could not resolve the selected provider")
			}
			if config.APIKey == "" {
				t.Skip("the provider credential is absent")
			}
			endpoint, err := url.Parse(config.Endpoint)
			if err != nil || endpoint.Scheme != "https" || !strings.HasSuffix(endpoint.Path, "/v1/chat/completions") {
				t.Skip("the live probe requires the configured HTTPS chat endpoint")
			}
			host := endpoint.Hostname()
			alibabaHost := host == "dashscope.aliyuncs.com" || host == "cn-hongkong.dashscope.aliyuncs.com" || host == "dashscope-intl.aliyuncs.com" ||
				host == "dashscope-us.aliyuncs.com" || strings.HasSuffix(host, ".maas.aliyuncs.com")
			if name == "minimax" && host != "api.minimax.io" && host != "api.minimaxi.com" || name == "alibaba" && !alibabaHost {
				t.Skip("the live provider test requires the vendor's own API host")
			}
			config.Timeout = 55 * time.Second
			transport, err := nethttp.New(nethttp.Config{BaseURL: "https://" + endpoint.Host, Timeout: config.Timeout, RejectRedirects: true})
			if err != nil {
				t.Fatal("could not initialize the vendor's bounded HTTPS client")
			}
			traced := &hostedToolTrace{StreamingClient: transport}
			config.Client = traced
			provider, err := opencompat.New(config)
			if err != nil {
				t.Fatal("could not configure the hosted provider")
			}
			prompt := "Use the web search tool once to look up what IANA says about example.com. Return one short sentence and cite IANA."
			input := ai.Chat{RequestID: "go-" + name + "-native-responses", Messages: []ai.Message{{Role: ai.User, Text: &prompt}},
				MaxTokens: 1200, NonStreaming: true, ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-public-search"}}}
			var usage *ai.Usage
			err = provider.Chat(t.Context(), input, func(event ai.Event) error {
				if event.Type == "done" {
					usage = event.Usage
				}
				return nil
			})
			if err != nil {
				var failure *httpclient.Error
				if errors.As(err, &failure) {
					t.Fatalf("native Responses returned HTTP %d (%s)", failure.Status, failure.Code)
				}
				t.Fatalf("the hosted Responses request could not finish (%T)", err)
			}
			if usage == nil || !strings.HasSuffix(traced.url, "/v1/responses") || usage.OutputTokens == 0 {
				t.Fatal("the provider did not return a metered native Responses completion")
			}
			t.Run("metered_search", func(t *testing.T) {
				if usage.WebSearchRequests == 0 {
					t.Skip("the provider did not report an executed web search")
				}
			})
		})
	}
}

type hostedToolTrace struct {
	httpclient.StreamingClient
	url string
}

func (trace *hostedToolTrace) Do(ctx context.Context, req httpclient.Request) (httpclient.Response, error) {
	trace.url = req.URL
	return trace.StreamingClient.Do(ctx, req)
}
