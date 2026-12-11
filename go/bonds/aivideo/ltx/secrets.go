package ltx

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes configuration without reading its values.
func SecretDefinitions() []secrets.Definition {
	keyRequired, modelRequired, baseRequired := true, false, false
	return []secrets.Definition{
		{Key: apiKeyEnv, Required: &keyRequired, HelpURL: "https://console.ltx.video", Example: "ltx-...",
			Description: "LTX API key — Create one in the LTX developer console (console.ltx.video); sent as a Bearer token on every request. This is the env-var name the LTX docs themselves use."},
		{Key: "LTX_MODEL", Required: &modelRequired, HelpURL: "https://docs.ltx.io/models", Example: DefaultModel,
			Description: "LTX model id — One of ltx-2-5-fast, ltx-2-5-pro, ltx-2-3-fast, ltx-2-3-pro. Defaults to ltx-2-5-fast."},
		{Key: "LTX_BASE_URL", Required: &baseRequired, HelpURL: "https://docs.ltx.io", Example: DefaultBaseURL,
			Description: "LTX API base URL — Override only for a broker or compatible endpoint. Defaults to https://api.ltx.io."},
	}
}
