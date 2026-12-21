package anthropic

import (
	"encoding/json"
	"testing"

	"github.com/molecule-dev/molecule/go/core/ai"
)

func TestAnthropicPromptCacheAndThinkingWire(t *testing.T) {
	const fixture = "go-anthropic-fixture"
	p, err := New(Config{APIKey: fixture, BaseURL: "http://127.0.0.1:6080"})
	if err != nil {
		t.Fatal(err)
	}
	system, prompt, temperature := "go-system", "go-prompt", 0.4
	config := ai.Chat{
		Messages: []ai.Message{{Role: ai.System, Text: &system}, {Role: ai.User, Text: &prompt}},
		Tools:    []ai.Tool{{Name: "go-first", Schema: json.RawMessage(`{}`)}, {Name: "go-last", Schema: json.RawMessage(`{}`)}},
		Thinking: &ai.Thinking{Effort: "high"}, CachePrompt: true, Temperature: &temperature,
	}
	req, err := p.request(config)
	if err != nil {
		t.Fatal(err)
	}
	body := req.Body.(map[string]any)
	tools := body["tools"].([]map[string]any)
	systemBlocks := body["system"].([]map[string]any)
	if body["cache_control"] == nil || tools[0]["cache_control"] != nil || tools[1]["cache_control"] == nil ||
		systemBlocks[0]["cache_control"] == nil || body["temperature"] != nil || req.Header.Get("Anthropic-Beta") != "" ||
		body["thinking"].(map[string]string)["type"] != "adaptive" || body["output_config"].(map[string]string)["effort"] != "high" {
		t.Fatal("adaptive effort and cache breakpoints did not match the Anthropic wire contract")
	}
	config.Thinking = &ai.Thinking{BudgetTokens: 1500}
	req, err = p.request(config)
	if err != nil {
		t.Fatal(err)
	}
	body = req.Body.(map[string]any)
	if body["thinking"].(map[string]any)["budget_tokens"] != 1500 || body["output_config"] != nil ||
		req.Header.Get("Anthropic-Beta") != "interleaved-thinking-2025-05-14" || body["temperature"] != nil {
		t.Fatal("legacy reasoning settings did not match the Anthropic wire contract")
	}
	config.Thinking, config.CachePrompt = nil, false
	req, err = p.request(config)
	if err != nil {
		t.Fatal(err)
	}
	body = req.Body.(map[string]any)
	if body["cache_control"] != nil || body["thinking"] != nil || body["temperature"] != temperature {
		t.Fatal("default requests silently enabled optional prompt features")
	}
}

func TestAnthropicDefaultModel(t *testing.T) {
	// No model is named, so this is the port's default: the current Opus, the
	// same id the TypeScript bond defaults to. The workspace gate
	// (verify-model-defaults.mjs) refuses a default the catalog has superseded,
	// so the two literals move together (opus-5-5 → opus-5-6 on 2026-12-21).
	p, err := New(Config{APIKey: "go-anthropic-fixture", BaseURL: "http://127.0.0.1:6080"})
	if err != nil {
		t.Fatal(err)
	}
	prompt := "Go default-model fixture"
	req, err := p.request(ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, Thinking: &ai.Thinking{Effort: "medium"}})
	if err != nil {
		t.Fatal(err)
	}
	body := req.Body.(map[string]any)
	if body["model"] != "claude-opus-5-6" || req.Header.Get("X-Api-Key") != "go-anthropic-fixture" {
		t.Fatalf("Anthropic default model changed: %v", body["model"])
	}
	// The current Opus takes adaptive thinking and effort only — never a budget.
	if body["thinking"].(map[string]string)["type"] != "adaptive" || body["output_config"].(map[string]string)["effort"] != "medium" {
		t.Fatal("the default model's effort did not reach the Anthropic wire contract")
	}
	// A model the caller names is sent in place of the default.
	named, err := New(Config{APIKey: "go-anthropic-fixture", BaseURL: "http://127.0.0.1:6080", Model: "claude-go-fixture"})
	if err != nil {
		t.Fatal(err)
	}
	req, err = named.request(ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &prompt}}})
	if err != nil {
		t.Fatal(err)
	}
	if req.Body.(map[string]any)["model"] != "claude-go-fixture" {
		t.Fatal("Anthropic replaced the model the caller named with its default")
	}
}
