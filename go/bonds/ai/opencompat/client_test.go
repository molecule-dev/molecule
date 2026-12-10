package opencompat_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestDeepSeekImageEstimateUsesResolvedVendorEndpoint(t *testing.T) {
	for _, item := range []struct {
		name, endpoint, model, mime string
		known                       bool
	}{
		{"deepseek", "https://api.deepseek.com/v1/chat/completions", "deepseek-flash", "image/jpeg", true},
		{"deepseek", "https://api.deepseek.com:443/chat/completions", "go-vision-alias", "IMAGE/GIF", true},
		{"deepseek", "https://api.deepseek.com/v1/chat/completions", "go-vision-alias", "image/svg+xml", false},
		{"deepseek", "https://api.deepseek.com/v1/chat/completions", "go-unknown-model", "image/jpeg", false},
		{"deepseek", "https://api.deepseek.com/v1/chat/completions/", "deepseek-flash", "image/jpeg", false},
		{"deepseek", "https://api.deepseek.com:8080/chat/completions", "deepseek-flash", "image/jpeg", false},
		{"deepseek", "https://api.deepseek.com.example.test/chat/completions", "deepseek-flash", "image/jpeg", false},
		{"deepseek", "http://api.deepseek.com/chat/completions", "deepseek-flash", "image/webp", false},
		{"openai", "https://api.deepseek.com/chat/completions", "deepseek-flash", "image/png", false},
	} {
		aliases := map[string]string{"go-vision-alias": "deepseek-v4-flash-vision-exp"}
		cfg := opencompat.Config{Name: item.name, Endpoint: item.endpoint, DefaultModel: "go-unknown-model",
			APIKey: "go-private-provider-fixture", ModelAliases: aliases}
		provider, err := opencompat.New(cfg)
		if err != nil {
			t.Fatal(err)
		}
		aliases["go-vision-alias"] = "go-unknown-model"
		bound, ok := ai.EstimateImageInputTokens(provider, ai.ImageInputSize{Model: item.model, MediaType: item.mime})
		if ok != item.known || ok && bound != 1024 {
			t.Fatalf("documented image estimate did not match for endpoint %s and model %s", item.endpoint, item.model)
		}
		if strings.Contains(fmt.Sprintf("%#v %+v", cfg, provider), "go-private-") {
			t.Fatal("OpenAI-compatible provider diagnostics exposed credentials")
		}
	}
}

func TestCompatibleRequestControls(t *testing.T) {
	const localIdentity = "go-private-user@example.test"
	userID, err := ai.DeriveEndUserID([]byte(strings.Repeat("g", 32)), localIdentity)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if request.URL.Path == "/rejected" {
			w.WriteHeader(429)
			_, _ = io.WriteString(w, `{"error":{"message":"go-private-upstream-detail"}}`)
			return
		}
		var body struct {
			Model, User string
			Messages    []map[string]string
			Max         int `json:"max_tokens"`
			BothLimits  int `json:"max_completion_tokens"`
			Stop        []string
			TopP        float64        `json:"top_p"`
			ToolChoice  map[string]any `json:"tool_choice"`
			Thinking    string         `json:"reasoning_effort"`
		}
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
			t.Error("could not decode the provider request")
		}
		if body.Model != "go-native-model" || body.User != userID.Value() || body.Max != 90 || body.BothLimits != 0 || body.TopP != 0.8 ||
			body.Thinking != "low" || len(body.Messages) != 2 || body.Messages[0]["role"] != "system" || body.Messages[0]["content"] != "go-system" ||
			len(body.Stop) != 4 || body.Stop[0] != "go-first" || body.ToolChoice["type"] != "function" || request.Header.Get("X-Client-Request-Id") == "" {
			t.Error("provider controls or trusted structural fields were lost")
		}
		name, ok := body.ToolChoice["function"].(map[string]any)
		if !ok || name["name"] != "go-tool" {
			t.Error("request did not select the declared tool")
		}
		_, _ = io.WriteString(w, `{"id":"go-response","model":"go-native-model","choices":[{"message":{"content":"go-result"},"finish_reason":"stop"}],"usage":{"prompt_tokens":6,"completion_tokens":2}}`)
	}))
	defer server.Close()
	config := opencompat.Config{Name: "openai", Endpoint: server.URL, DefaultModel: "go-catalog-model", APIKey: "go-private-provider-fixture",
		ModelAliases: map[string]string{"go-catalog-model": "go-native-model"}}
	provider, err := opencompat.New(config)
	if err != nil {
		t.Fatal(err)
	}
	message := "go-user"
	call := ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &message}}, System: "go-system", MaxTokens: 90, NonStreaming: true,
		EndUserID: userID, ToolChoice: &ai.ToolChoice{Mode: ai.ToolNamed, Name: "go-tool"}, Thinking: &ai.Thinking{Effort: "low"},
		Stop:  []string{"go-first", "go-second", "go-third", "go-fourth", "go-discarded"},
		Tools: []ai.Tool{{Name: "go-tool", Schema: json.RawMessage(`{"type":"object"}`)}},
		ExtraBody: map[string]json.RawMessage{"top_p": json.RawMessage(`0.8`), "user": json.RawMessage(`"go-unsafe"`),
			"model": json.RawMessage(`"go-forged"`), "max_completion_tokens": json.RawMessage(`9`), "messages": json.RawMessage(`[]`)}}
	var last ai.Event
	if err := provider.Chat(t.Context(), call, func(event ai.Event) error { last = event; return nil }); err != nil ||
		last.Type != "done" || last.Provider == nil || last.Provider.RequestID == "" || last.Provider.ResponseID != "go-response" {
		t.Fatalf("the provider did not correlate and complete the request: %v", err)
	}
	config.Endpoint = server.URL + "/rejected"
	rejected, err := opencompat.New(config)
	if err != nil {
		t.Fatal(err)
	}
	reports := 0
	call.OnProviderHTTPError = func(status int, detail string) {
		reports++
		if status != 429 || detail != "Too Many Requests" {
			t.Error("provider did not report the safe rejection diagnostic")
		}
		panic("fixture callbacks must be isolated")
	}
	if err := rejected.Chat(t.Context(), call, func(ai.Event) error { return nil }); !errors.Is(err, ai.ErrProvider) || reports != 1 {
		t.Fatal("provider rejection and callback behavior diverged")
	}
}

func TestDeepSeekServerSearchAndUsage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		var payload struct {
			Tools []map[string]any
		}
		if err := json.NewDecoder(request.Body).Decode(&payload); err != nil || len(payload.Tools) != 1 ||
			payload.Tools[0]["type"] != "deepseek_web_search" || payload.Tools[0]["name"] != nil || payload.Tools[0]["max_uses"] != float64(2) {
			t.Error("DeepSeek did not receive the native server-side tool form")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"go-search-response","choices":[{"message":{"content":"go-result"},"finish_reason":"stop"}],
			"usage":{"prompt_tokens":12,"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":9,
			"prompt_tokens_details":{"cached_tokens":7},"completion_tokens":6,"tool_search":5,"server_tool_use":{"tool_search":2}}}`)
	}))
	defer server.Close()
	provider, err := opencompat.New(opencompat.Config{Name: "deepseek", Endpoint: server.URL, DefaultModel: "deepseek-flash", APIKey: "go-fixture"})
	if err != nil {
		t.Fatal(err)
	}
	message := "go search fixture"
	input := ai.Chat{NonStreaming: true, Messages: []ai.Message{{Role: ai.User, Text: &message}},
		ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-search", Options: map[string]json.RawMessage{"max_uses": json.RawMessage(`2`)}}}}
	var last ai.Event
	if err = provider.Chat(t.Context(), input, func(event ai.Event) error { last = event; return nil }); err != nil || last.Type != "done" ||
		last.Usage == nil || last.Usage.InputTokens != 9 || last.Usage.CachedTokens != 0 || last.Usage.OutputTokens != 6 || last.Usage.WebSearchRequests != 2 {
		t.Fatalf("native metering lost the vendor's authoritative cache and search counts: %v", err)
	}
}

func TestCompatibleChatProtocols(t *testing.T) {
	const prompt = "go chat protocol fixture"
	for _, profile := range opencompat.Profiles() {
		t.Run(profile.Name, func(t *testing.T) {
			correlationHeader := "X-Client-Request-Id"
			if profile.Name == "moonshot" || profile.Name == "xai" || profile.Name == "alibaba" || profile.Name == "minimax" || profile.Name == "zhipu" || profile.Name == "deepseek" {
				correlationHeader = "X-Mol-Request-Id"
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != profile.Path || r.Header.Get("Authorization") != "Bearer go-fixture-key" ||
					r.Header.Get(correlationHeader) != "go-fixture-request" {
					t.Error("chat transport used the wrong endpoint, credentials, or request correlation")
				}
				var body struct {
					Model    string
					Stream   bool
					Messages []struct{ Role, Content string }
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !body.Stream || body.Model != profile.DefaultModel ||
					len(body.Messages) != 1 || body.Messages[0].Role != "user" || body.Messages[0].Content != prompt {
					t.Error("chat input did not match the provider wire shape")
				}
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				w.Header().Set("X-Request-Id", "go-trace")
				_, _ = io.WriteString(w, ": go-heartbeat\n\n"+
					"data: {\"id\":\"go-completion\",\"model\":\"go-model\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"brief\",\"content\":\"OK\"}}]}\n\n"+
					"data: {\"id\":\"go-completion\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"go-tool\",\"function\":{\"name\":\"read\",\"arguments\":\"{\"}}]}}]}\n\n"+
					"data: {\"id\":\"go-completion\",\"choices\":[{\"index\":0,\"finish_reason\":\"tool_calls\",\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"x\\\":1}\"}}]}}]}\n\n"+
					"data: {\"id\":\"go-completion\",\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":3,\"prompt_tokens_details\":{\"cached_tokens\":2},\"completion_tokens_details\":{\"reasoning_tokens\":1}}}\n\n"+
					"data: [DONE]\n\n")
			}))
			defer server.Close()
			p, err := opencompat.New(opencompat.Config{
				Name: profile.Name, Endpoint: server.URL + profile.Path, APIKey: "go-fixture-key", DefaultModel: profile.DefaultModel,
				IncludeUsage: profile.IncludeUsage, UseCompletionTokenLimit: profile.CompletionTokenLimit,
			})
			if err != nil {
				t.Fatal(err)
			}
			events := make([]ai.Event, 0)
			text := prompt
			err = p.Chat(t.Context(), ai.Chat{RequestID: "go-fixture-request", Messages: []ai.Message{{Role: ai.User, Text: &text}}}, func(event ai.Event) error {
				events = append(events, event)
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			types := make([]string, len(events))
			for i, event := range events {
				types[i] = event.Type
			}
			expected := []string{"keep_alive", "text", "thinking", "tool_use_start", "tool_input_delta", "tool_input_delta", "usage", "tool_use", "done"}
			if profile.Name == "moonshot" || profile.Name == "xai" || profile.Name == "alibaba" || profile.Name == "minimax" || profile.Name == "zhipu" || profile.Name == "deepseek" {
				expected[1], expected[2] = expected[2], expected[1]
			}
			if !slices.Equal(types, expected) {
				t.Fatalf("unexpected normalized event sequence: %v", types)
			}
			last := events[len(events)-1]
			wantOutput := 3
			if profile.Name == "xai" {
				wantOutput = 4
				if last.Usage == nil || last.Usage.MeteredOutputTokens == nil || *last.Usage.MeteredOutputTokens != 3 {
					t.Fatal("XAI did not preserve the vendor's completion token count for metering")
				}
			}
			if last.Provider == nil || last.Provider.RequestID != "go-fixture-request" || last.Provider.TraceID != "go-trace" ||
				last.Provider.ResponseID != "go-completion" || last.Provider.Model != "go-model" ||
				last.Usage == nil || last.Usage.InputTokens != 3 || last.Usage.CachedTokens != 2 || last.Usage.OutputTokens != wantOutput || last.Usage.ReasoningTokens != 1 ||
				string(events[len(events)-2].Input) != `{"x":1}` {
				t.Fatal("terminal completion or tool input metadata was lost")
			}
		})
	}
}

func TestInterruptedChatRetainsUsage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"id\":\"go-completion\",\"choices\":[{\"delta\":{\"content\":\"partial\"}}],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":1}}\n\n")
	}))
	defer server.Close()
	client, err := opencompat.New(opencompat.Config{Name: "local", Endpoint: server.URL + "/v1/chat/completions", DefaultModel: "local", AllowAnonymous: true})
	if err != nil {
		t.Fatal(err)
	}
	var usage, done bool
	text := "go interruption fixture"
	err = client.Chat(t.Context(), ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &text}}}, func(event ai.Event) error {
		usage = usage || event.Type == "usage" && event.Usage != nil && event.Usage.InputTokens == 5
		done = done || event.Type == "done"
		return nil
	})
	if !errors.Is(err, ai.ErrIncomplete) || !usage || done {
		t.Fatal("interrupted stream lost usage or emitted success")
	}
}

func TestProfileConfigurationUsesApplicationSettings(t *testing.T) {
	t.Setenv("MOONSHOT_API_KEY", "go-process-key")
	t.Setenv("MOONSHOT_BASE_URL", "http://127.0.0.1:12345")
	t.Setenv("MOONSHOT_COMPLETIONS_PATH", "")
	settings := map[string]string{
		"MOONSHOT_API_KEY":          "go-application-key",
		"MOONSHOT_BASE_URL":         "http://127.0.0.1:12345/v1/",
		"MOONSHOT_COMPLETIONS_PATH": "/go-chat",
	}
	config, err := opencompat.ConfigurationWithLookup("moonshot", func(name string) string { return settings[name] })
	if err != nil || config.APIKey != "go-application-key" || config.Endpoint != "http://127.0.0.1:12345/v1/go-chat" {
		t.Fatal("the profile missed the application's credential or endpoint")
	}
	processConfig, err := opencompat.Configuration("moonshot")
	if err != nil || processConfig.APIKey != "go-process-key" {
		t.Fatal("reading application settings changed process-wide configuration")
	}
}

func TestChatProfilesReportCanonicalMissingCredentials(t *testing.T) {
	for _, fixture := range []struct{ profile, key, help string }{
		{"alibaba", "DASHSCOPE_API_KEY", "https://www.alibabacloud.com/help/en/model-studio/get-api-key"},
		{"minimax", "MINIMAX_API_KEY", "https://platform.minimax.io/"},
		{"moonshot", "MOONSHOT_API_KEY", "https://platform.moonshot.ai/console/api-keys"},
	} {
		t.Run(fixture.profile, func(t *testing.T) {
			config, err := opencompat.ConfigurationWithLookup(fixture.profile, func(string) string { return "" })
			if err != nil {
				t.Fatal("the provider profile did not load its defaults")
			}
			provider, err := opencompat.New(config)
			var setup *secrets.ConfigError
			if provider != nil || !errors.Is(err, ai.ErrProviderConfig) || !errors.As(err, &setup) || setup.StatusCode() != http.StatusServiceUnavailable ||
				setup.ErrorKey() != "config.notConfigured" || !strings.Contains(setup.Error(), fixture.key) || !strings.Contains(setup.Error(), fixture.help) {
				t.Fatal("missing credentials did not preserve the configuration error and published setup details")
			}
		})
	}
}

func TestCompatibleVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_AI=1 for one bounded chat per configured compatible provider")
	}
	for _, profile := range opencompat.Profiles() {
		if profile.Anonymous {
			continue
		}
		t.Run(profile.Name, func(t *testing.T) {
			t.Parallel()
			cfg, err := opencompat.Configuration(profile.Name)
			if err != nil {
				t.Fatal("configured endpoint is invalid")
			}
			if cfg.APIKey == "" {
				t.Skip("credential binding is absent")
			}
			cfg.Timeout = 20 * time.Second
			client, err := opencompat.New(cfg)
			if err != nil {
				t.Fatal("could not initialize configured AI provider")
			}
			ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
			defer cancel()
			text := "Reply with the single word OK."
			var done bool
			err = client.Chat(ctx, ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &text}},
				RequestID: "go-live-parity", MaxTokens: 32, NonStreaming: true}, func(event ai.Event) error {
				done = done || event.Type == "done" && event.Provider != nil && event.Provider.ResponseID != ""
				return nil
			})
			if err != nil {
				var response *httpclient.Error
				if errors.As(err, &response) {
					t.Fatalf("configured provider request failed: %s (%d)", response.Code, response.Status)
				}
				t.Fatalf("configured provider did not produce a verified completion (%T)", err)
			}
			if !done {
				t.Fatal("configured provider omitted its completion identity")
			}
		})
	}
}
