// Package liquidd1 implements hosted Liquid d1 and its self-hosted protocol.
package liquidd1

import (
	"context"
	"os"

	"github.com/molecule-dev/molecule/go/core/aidecisions"
	"github.com/molecule-dev/molecule/go/internal/systemone"
)

const (
	DefaultURL     = "https://api.liquid.ai"
	DefaultModel   = "d1"
	HostedPath     = "/decisions/v1/systemone"
	SelfHostedPath = "/v1/systemone"
)

type Connection = systemone.Config

type Config struct {
	Connection
	DecisionsURL string
}

type Provider struct{ config Config }

var _ aidecisions.Provider = (*Provider)(nil)

func New(config Config) *Provider { return &Provider{config: config} }

func (*Provider) Name() string       { return "liquid-d1" }
func (*Provider) String() string     { return "Liquid d1 decisions provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) Decide(ctx context.Context, input aidecisions.Input) (aidecisions.Result, error) {
	config := p.config.Connection
	profile := systemone.Profile{Name: p.Name(), BaseURL: DefaultURL, BaseURLEnv: "LIQUID_BASE_URL", APIKeyEnv: "LIQUID_API_KEY", RequiresKey: true,
		Model: DefaultModel, Path: HostedPath, MinLevels: 2, MaxLevels: 10, ImageFormat: systemone.LiquidImage, MaxImages: 8, MaxImageBytes: 4_500_000,
		MaxTotalImageBytes: 4_500_000, MaxRequestBytes: 4_500_000, AllowGIF: true, TextModel: "d1:free", SecretDefinitions: SecretDefinitions}
	selfHosted := p.config.DecisionsURL
	if selfHosted == "" {
		selfHosted = os.Getenv("LIQUID_DECISIONS_URL")
	}
	if selfHosted != "" {
		config.BaseURL = selfHosted
		profile.Path, profile.RequiresKey, profile.APIKeyEnv = SelfHostedPath, false, ""
	}
	return systemone.New(config, profile).Decide(ctx, input)
}
