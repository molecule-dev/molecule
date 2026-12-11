package liquidd1

import "github.com/molecule-dev/molecule/go/core/secrets"

func (*Provider) SecretDefinitions() []secrets.Definition { return SecretDefinitions() }

// SecretDefinitions lists this provider’s environment settings for configuration reports.
func SecretDefinitions() []secrets.Definition {
	optional := false
	return []secrets.Definition{
		{
			Key:         "LIQUID_API_KEY",
			Description: "Liquid AI API key — Create a key at console.liquid.ai (Dashboard > API Keys; keys start with liquid_); it is sent as a bearer token to the Liquid d1 decisions API. Required for the hosted API; not needed when LIQUID_DECISIONS_URL points at your own llama-server.",
			HelpURL:     "https://console.liquid.ai",
			Required:    &optional,
			Example:     "liquid_...",
		},
		{
			Key:         "LIQUID_BASE_URL",
			Description: "Hosted Liquid API base URL — Override only to put a gateway in front of the hosted API (the route /decisions/v1/systemone is appended; LIQUID_DECISIONS_URL replaces the hosted API entirely). Defaults to https://api.liquid.ai.",
			HelpURL:     "https://docs.liquid.ai/lfm/models/d1",
			Required:    &optional,
			Example:     "https://liquid-gateway.internal",
		},
		{
			Key:         "LIQUID_DECISIONS_URL",
			Description: "Self-hosted d1 server URL — Base URL of a llama-server running the open d1 weights (llama-server -hf LiquidAI/d1-3B-GGUF:Q8_0 binds http://127.0.0.1:8080); the bond calls its /v1/systemone route with no API key. Leave unset to use the hosted Liquid API.",
			HelpURL:     "https://docs.liquid.ai/lfm/models/d1-3b",
			Required:    &optional,
			Example:     "http://127.0.0.1:8080",
		},
	}
}
