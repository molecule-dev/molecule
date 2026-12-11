// Package jeff implements Jeff's self-hosted vision decisions service.
package jeff

import "github.com/molecule-dev/molecule/go/internal/systemone"

const (
	DefaultURL        = "http://localhost:8000"
	DefaultModel      = "jeff-latest"
	DefaultMaxOptions = 26
)

type Connection = systemone.Config

type Config struct {
	Connection
	MaxOptions int
}

type Provider = systemone.Provider

func New(config Config) *Provider {
	limit := config.MaxOptions
	if limit == 0 {
		limit = DefaultMaxOptions
	}
	return systemone.New(config.Connection, systemone.Profile{Name: "jeff", BaseURL: DefaultURL, BaseURLEnv: "JEFF_URL", APIKeyEnv: "JEFF_API_KEY",
		Model: DefaultModel, Path: "/v1/systemone", MaxChoices: limit, MinLevels: 2, MaxLevels: 10, ImageFormat: systemone.DataURL,
		MaxImages: 4, MaxImageBytes: 12 << 20, MaxTotalImageBytes: 32 << 20, SecretDefinitions: SecretDefinitions})
}
