package kandinsky

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the provider's configuration without reading its values.
func SecretDefinitions() []secrets.Definition {
	baseRequired, keyRequired, modelRequired := true, false, false
	return []secrets.Definition{
		{Key: baseEnv, Required: &baseRequired, HelpURL: "https://github.com/kandinskylab/kandinsky-6", Example: "http://localhost:8091",
			Description: "Kandinsky server URL — The base URL of your own vLLM-Omni server serving Kandinsky 6.0 (started with `vllm serve kandinskylab/Kandinsky-6.0-… --omni --port <port>`), without the /v1 path."},
		{Key: keyEnv, Required: &keyRequired, HelpURL: "https://github.com/vllm-project/vllm-omni", Example: "my-server-key",
			Description: "Kandinsky API key — Only if your vLLM-Omni server is started with an API key; sent as a Bearer token. Leave unset for a server without auth."},
		{Key: "KANDINSKY_MODEL", Required: &modelRequired, HelpURL: "https://huggingface.co/kandinskylab", Example: DefaultModel,
			Description: "Kandinsky model id — The checkpoint your vLLM-Omni server serves. Defaults to kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers."},
	}
}
