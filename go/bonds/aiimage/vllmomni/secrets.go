package vllmomni

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes configuration without reading its values.
func SecretDefinitions() []secrets.Definition {
	const help = "https://github.com/vllm-project/vllm-omni"
	baseRequired, keyRequired, modelRequired := true, false, false
	return []secrets.Definition{
		{Key: "VLLM_OMNI_BASE_URL", Required: &baseRequired, HelpURL: help, Example: "http://localhost:8091",
			Description: "vLLM-Omni server URL — The base URL of your own vLLM-Omni server (started with `vllm serve <model> --omni --port <port>`), without the /v1 path."},
		{Key: "VLLM_OMNI_API_KEY", Required: &keyRequired, HelpURL: help, Example: "my-server-key",
			Description: "vLLM-Omni API key — Only if your vLLM-Omni server is started with an API key; sent as a Bearer token. Leave unset for a server without auth."},
		{Key: "VLLM_OMNI_MODEL", Required: &modelRequired, HelpURL: help, Example: QwenImage21,
			Description: "vLLM-Omni model id — The model your vLLM-Omni server serves. Defaults to Qwen/Qwen-Image-2.1."},
	}
}
