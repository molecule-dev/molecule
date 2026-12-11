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
