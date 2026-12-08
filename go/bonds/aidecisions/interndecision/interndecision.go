// Package interndecision calls a self-hosted Intern-Decision model.
package interndecision

import "github.com/molecule-dev/molecule/go/internal/systemone"

const DefaultURL = "http://127.0.0.1:7860"

type Config = systemone.Config
type Provider = systemone.Provider

func New(config Config) *Provider {
	return systemone.New(config, systemone.Profile{Name: "intern-decision", BaseURL: DefaultURL, BaseURLEnv: "INTERN_DECISION_URL",
		APIKeyEnv: "INTERN_DECISION_API_KEY", Path: "/v1/decisions", OmitModel: true, MaxQuestions: 16, MaxChoices: 62, MaxLevels: 62,
		ImageFormat: systemone.InternImage, MaxImages: 8, MaxImageBytes: 12 << 20, MaxTotalImageBytes: 32 << 20, AllowGIF: true,
		SecretDefinitions: SecretDefinitions})
}
