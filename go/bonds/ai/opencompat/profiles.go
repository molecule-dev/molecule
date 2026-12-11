package opencompat

import (
	"errors"
	"net/url"
	"os"
	"strings"
	"time"
)

// Profile documents the default endpoint and environment bindings of an
// OpenAI-compatible provider. It does not configure a provider implicitly.
type Profile struct {
	Name                 string
	BaseURL              string
	Path                 string
	DefaultModel         string
	KeyBindings          []string
	URLBinding           string
	PathBinding          string
	IncludeUsage         bool
	CompletionTokenLimit bool
	Anonymous            bool
}

// Profiles returns the default endpoint configurations ported by this bond.
func Profiles() []Profile {
	return []Profile{
		{Name: "openai", BaseURL: "https://api.openai.com", Path: "/v1/chat/completions", DefaultModel: "gpt-6-luna",
			KeyBindings: []string{"OPENAI_API_KEY"}, URLBinding: "OPENAI_BASE_URL", IncludeUsage: true, CompletionTokenLimit: true},
		{Name: "deepseek", BaseURL: "https://api.deepseek.com", Path: "/v1/chat/completions", DefaultModel: "deepseek-flash",
			KeyBindings: []string{"DEEPSEEK_API_KEY"}, URLBinding: "DEEPSEEK_BASE_URL", PathBinding: "DEEPSEEK_COMPLETIONS_PATH", IncludeUsage: true},
		{Name: "moonshot", BaseURL: "https://api.moonshot.ai", Path: "/v1/chat/completions", DefaultModel: "kimi-k3.1-pro-highspeed",
			KeyBindings: []string{"MOONSHOT_API_KEY"}, URLBinding: "MOONSHOT_BASE_URL", PathBinding: "MOONSHOT_COMPLETIONS_PATH", IncludeUsage: true},
		{Name: "alibaba", BaseURL: "https://dashscope-us.aliyuncs.com/compatible-mode", Path: "/v1/chat/completions", DefaultModel: "qwen4-max",
			KeyBindings: []string{"DASHSCOPE_API_KEY", "ALIBABA_API_KEY"}, URLBinding: "DASHSCOPE_BASE_URL", PathBinding: "DASHSCOPE_COMPLETIONS_PATH", IncludeUsage: true},
		{Name: "xai", BaseURL: "https://api.x.ai", Path: "/v1/chat/completions", DefaultModel: "grok-4.7",
			KeyBindings: []string{"XAI_API_KEY"}, URLBinding: "XAI_BASE_URL", IncludeUsage: true},
		{Name: "zhipu", BaseURL: "https://api.z.ai/api/paas", Path: "/v4/chat/completions", DefaultModel: "glm-5.4",
			KeyBindings: []string{"ZHIPU_API_KEY"}, URLBinding: "ZHIPU_BASE_URL", PathBinding: "ZHIPU_COMPLETIONS_PATH", IncludeUsage: true},
		{Name: "minimax", BaseURL: "https://api.minimax.io", Path: "/v1/chat/completions", DefaultModel: "minimax-m4",
			KeyBindings: []string{"MINIMAX_API_KEY"}, URLBinding: "MINIMAX_BASE_URL", PathBinding: "MINIMAX_COMPLETIONS_PATH", IncludeUsage: true},
		{Name: "local", BaseURL: defaultLocalBaseURL, Path: "/chat/completions", DefaultModel: "llama3.1",
			KeyBindings: []string{"LOCAL_AI_API_KEY"}, URLBinding: "LOCAL_AI_BASE_URL", Anonymous: true, IncludeUsage: true},
	}
}

// Configuration resolves one named profile and its configured environment bindings.
func Configuration(name string) (Config, error) {
	return ConfigurationWithLookup(name, os.Getenv)
}

// ConfigurationWithLookup resolves a profile through application-owned settings.
func ConfigurationWithLookup(name string, lookup func(string) string) (Config, error) {
	if lookup == nil {
		lookup = os.Getenv
	}
	for _, profile := range Profiles() {
		if profile.Name != name {
			continue
		}
		var key string
		for _, binding := range profile.KeyBindings {
			if key = lookup(binding); key != "" {
				break
			}
		}
		base := profile.BaseURL
		if configured := lookup(profile.URLBinding); configured != "" {
			base = configured
		} else if name == "local" {
			if configured = lookup("OLLAMA_BASE_URL"); configured != "" {
				base = configured
			}
		}
		path := profile.Path
		api := ChatCompletions
		if name == "openai" {
			base = strings.TrimSuffix(strings.TrimRight(base, "/"), "/v1")
			address, err := url.Parse(base)
			if err != nil || address.Hostname() == "" {
				return Config{}, errors.New("ai: invalid OpenAI endpoint")
			}
			if address.Scheme == "https" && openAIHost(address.Hostname()) {
				api, path = Responses, "/v1/responses"
			}
		}
		if profile.PathBinding != "" {
			if configured := lookup(profile.PathBinding); configured != "" {
				path = configured
			}
		}
		if !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") || strings.ContainsAny(path, "?#") {
			return Config{}, errors.New("ai: invalid completion path")
		}
		model := profile.DefaultModel
		if name == "local" {
			if configured := lookup("LOCAL_AI_MODEL"); configured != "" {
				model = configured
			}
		}
		configured := Config{Name: name, Endpoint: strings.TrimRight(base, "/") + path, APIKey: key, DefaultModel: model, API: api,
			AllowAnonymous: profile.Anonymous, IncludeUsage: profile.IncludeUsage, UseCompletionTokenLimit: profile.CompletionTokenLimit}
		if name == "minimax" || name == "alibaba" || name == "moonshot" {
			completions, err := url.Parse(path)
			if err != nil {
				return Config{}, errors.New("ai: invalid completion path")
			}
			configured.chatPath = completions.EscapedPath()
		}
		if name == "openai" {
			configured.Retry.MaxRetries = 3
		}
		if name == "deepseek" {
			configured.StreamTimeouts = StreamTimeouts{FirstContent: 45 * time.Second, BetweenChunks: 60 * time.Second}
		}
		if vendorChatConventions(name) && name != "moonshot" {
			configured.Timeout = 5 * time.Minute
			configured.Retry = RetryPolicy{MaxRetries: 3, BaseDelay: time.Second, MaxDelay: 30 * time.Second}
		}
		if name == "moonshot" {
			configured.MaxTokens = 4096
			configured.Timeout = 15 * time.Minute
			configured.Retry = RetryPolicy{MaxRetries: 3, BaseDelay: time.Second, MaxDelay: 30 * time.Second}
		}
		if name == "local" {
			configured.localContract = true
			configured.MaxTokens = 4096
			configured.Timeout = 5 * time.Minute
			configured.Retry = RetryPolicy{MaxRetries: 3, BaseDelay: time.Second, MaxDelay: time.Minute}
		}
		return configured, nil
	}
	return Config{}, errors.New("ai: unknown chat provider profile")
}
