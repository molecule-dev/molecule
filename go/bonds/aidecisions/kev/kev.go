// Package kev implements the self-hosted Kev decisions service.
package kev

import (
	"time"

	"github.com/molecule-dev/molecule/go/internal/systemone"
)

const (
	DefaultURL        = "http://localhost:8008"
	DefaultModel      = "kev-latest"
	DefaultMaxOptions = 255
	DefaultTimeout    = 120 * time.Second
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
	return systemone.New(config.Connection, systemone.Profile{Name: "kev", BaseURL: DefaultURL, BaseURLEnv: "KEV_URL",
		APIKeyEnv: "KEV_API_KEY", Model: DefaultModel, Path: "/v1/systemone", MaxChoices: limit, MaxLevels: limit,
		Timeout: DefaultTimeout, SecretDefinitions: SecretDefinitions})
}
