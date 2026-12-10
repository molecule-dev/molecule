package minimaxwire

import "github.com/molecule-dev/molecule/go/core/secrets"

const (
	APIKeyEnv  = "MINIMAX_API_KEY"
	BaseURLEnv = "MINIMAX_BASE_URL"
	BaseURL    = "https://api.minimax.io"
)

// KeyDefinition is shared by the MiniMax chat, image, and video providers.
func KeyDefinition() secrets.Definition {
	required := true
	return secrets.Definition{
		Key:         APIKeyEnv,
		Description: "MiniMax API key — Create an interface key in the MiniMax platform user center.",
		HelpURL:     "https://platform.minimax.io/",
		Required:    &required,
	}
}

// BaseURLDefinition describes the common deployment endpoint override.
func BaseURLDefinition() secrets.Definition {
	optional := false
	return secrets.Definition{
		Key:         BaseURLEnv,
		Description: "MiniMax API base URL — Override only for a broker or compatible endpoint. Defaults to https://api.minimax.io.",
		HelpURL:     "https://platform.minimax.io/docs",
		Required:    &optional,
		Example:     BaseURL,
	}
}

// MissingKey provides the same setup guidance wherever the key is required.
func MissingKey(capability string) error {
	service := secrets.New(nil)
	if err := service.Register(KeyDefinition()); err != nil {
		return err
	}
	return service.NotConfigured(APIKeyEnv, capability)
}
