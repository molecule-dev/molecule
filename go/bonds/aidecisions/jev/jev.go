// Package jev calls TypeSafe's hosted Jev model.
package jev

import "github.com/molecule-dev/molecule/go/internal/systemone"

const (
	DefaultURL   = "https://api.typesafe.ai"
	DefaultModel = "jev-latest"
)

type Config = systemone.Config
type Provider = systemone.Provider

func New(config Config) *Provider {
	return systemone.New(config, systemone.Profile{Name: "jev", BaseURL: DefaultURL, BaseURLEnv: "TYPESAFE_BASE_URL",
		APIKeyEnv: "TYPESAFE_API_KEY", RequiresKey: true, Model: DefaultModel, Path: "/v1/systemone", SecretDefinitions: SecretDefinitions})
}
