// Package laya implements the self-hosted Laya decisions service.
package laya

import "github.com/molecule-dev/molecule/go/internal/systemone"

const DefaultURL = "http://localhost:8000"

type Config = systemone.Config
type Provider = systemone.Provider

func New(config Config) *Provider {
	return systemone.New(config, systemone.Profile{Name: "laya", BaseURL: DefaultURL, BaseURLEnv: "LAYA_URL",
		APIKeyEnv: "LAYA_API_KEY", Path: "/v1/systemone", SecretDefinitions: SecretDefinitions})
}
