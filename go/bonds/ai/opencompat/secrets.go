package opencompat

import (
	"errors"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

// SecretDefinitions describes the canonical account setting for a provider profile.
func SecretDefinitions(profile string) []secrets.Definition {
	required := true
	switch profile {
	case "alibaba":
		return []secrets.Definition{{
			Key: "DASHSCOPE_API_KEY", Required: &required, Example: "sk-...",
			Description: "Alibaba DashScope API key — Create an API key in Alibaba Cloud Model Studio (DashScope).",
			HelpURL:     "https://www.alibabacloud.com/help/en/model-studio/get-api-key",
		}}
	case "minimax":
		return []secrets.Definition{{
			Key: "MINIMAX_API_KEY", Required: &required,
			Description: "MiniMax API key — Create an interface key in the MiniMax platform user center.",
			HelpURL:     "https://platform.minimax.io/",
		}}
	case "moonshot":
		return []secrets.Definition{{
			Key: "MOONSHOT_API_KEY", Required: &required, Example: "sk-...",
			Description: "Moonshot API key — Create an API key in the Moonshot AI console.",
			HelpURL:     "https://platform.moonshot.ai/console/api-keys",
		}}
	default:
		return nil
	}
}

func missingProfileKey(profile string) error {
	definitions := SecretDefinitions(profile)
	if len(definitions) == 0 {
		return ai.ErrProviderConfig
	}
	service := secrets.New(nil)
	if err := service.Register(definitions...); err != nil {
		return errors.Join(ai.ErrProviderConfig, err)
	}
	return errors.Join(service.NotConfigured(definitions[0].Key, "AI chat"), ai.ErrProviderConfig)
}
